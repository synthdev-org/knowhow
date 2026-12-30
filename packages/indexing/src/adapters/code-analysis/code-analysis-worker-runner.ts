// `CodeAnalysisWorkerRunner` port's concrete implementation (architecture
// rule 3 — domain defines the port, this adapter implements it), backed by
// a single, long-lived Node `worker_threads` worker per `parseFiles` call
// (docs/plans/plan-code-ast-analysis.md Phase 4, step 3). Pairs with
// `code-analysis-worker-thread.ts` — this file is the MAIN-THREAD side of
// that message protocol; see that file's own header for the wire shape.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { CodeAnalysisWorkerParseInput, CodeAnalysisWorkerRunner as CodeAnalysisWorkerRunnerPort } from "../../domain/ports.js";

// Two ways this adapter's own module can be running, and therefore two
// possible worker script targets — resolved once at module load by checking
// which sibling actually exists on disk, the same "does the bundled asset
// exist next to me" technique this repo already uses at its composition
// root (apps/server's own Dockerfile/tools/build-bundle.mjs draw the
// managed/self-hosted bundle-variant distinction the same structural way —
// distinct, unambiguous filesystem locations, never an env var guess):
//
//   1. PRODUCTION (bundled): `apps/server`'s Docker image ships a single
//      esbuild-bundled, source-free `dist/bundle/main.js` (Dockerfile;
//      tools/build-bundle.mjs) with no raw `packages/*/src` and no `tsx` (a
//      devDependency, never installed in the runtime image). Every bundled
//      module's `import.meta.url` collapses to that one bundle file's own
//      location (tools/build-bundle.mjs's own "Path-depth note"), so this
//      adapter's compiled code, wherever it started in `src/`, ends up
//      executing from `.../dist/bundle/main.js`. `tools/build-bundle.mjs`'s
//      `knowhow.workerBundles` manifest (declared on `apps/server`'s own
//      package.json) bundles `code-analysis-worker-thread.ts` — first-party
//      `@knowhow/code-analysis`/`@knowhow/lazy-load` dependency closure
//      inlined, third-party deps (tree-sitter, web-tree-sitter, ...) left as
//      real installed `node_modules`, exactly like the main bundle — into
//      its OWN standalone, minified `.js` sibling of that same bundle
//      directory: `code-analysis-worker-thread.js`. Spawned with plain
//      `new Worker(path)` — no loader, no `tsx` — since it's already plain
//      JS.
//   2. SOURCE (dev/test, via `tsx`/vitest): no such bundled sibling exists —
//      this adapter is executing straight from
//      `packages/indexing/src/adapters/code-analysis/`, and the ONLY worker
//      script sibling on disk is the raw `code-analysis-worker-thread.ts`.
//      This package's every `@knowhow/*` cross-package import (including
//      transitive ones, e.g. `@knowhow/lazy-load`) resolves correctly only
//      through a TS-aware loader (every workspace package.json points
//      `"main"`/`"exports"` at its own `src/index.ts`, a dev/test-ergonomics
//      convention this whole monorepo relies on everywhere except the
//      esbuild-bundled production image) — so the worker is spawned pointed
//      at RAW `.ts` source, with `execArgv: ["--import", "tsx"]` (see
//      `spawnWorker` below) giving its own thread the same TS-aware
//      resolution `tsx <script>.ts` CLI invocations already get elsewhere in
//      this repo (confirmed necessary the hard way: a pre-compiled worker
//      script still hit `ERR_MODULE_NOT_FOUND` chasing `@knowhow/code-
//      analysis`'s own `@knowhow/lazy-load` dependency, which has the
//      identical src-pointing package.json, transitively).
//
// Resolved once, at module load, by checking which sibling exists — never
// an env var or `NODE_ENV` check, so it can't drift out of sync with what
// actually shipped in a given process's own directory.
const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_WORKER_SCRIPT_PATH = path.join(ADAPTER_DIR, "code-analysis-worker-thread.js");
const SOURCE_WORKER_SCRIPT_PATH = path.join(ADAPTER_DIR, "code-analysis-worker-thread.ts");
const DEFAULT_WORKER_SCRIPT_PATH = existsSync(BUNDLED_WORKER_SCRIPT_PATH) ? BUNDLED_WORKER_SCRIPT_PATH : SOURCE_WORKER_SCRIPT_PATH;

export class CodeAnalysisWorkerScriptNotFoundError extends Error {
  constructor(scriptPath: string) {
    super(`CodeAnalysisWorkerRunner: worker script not found at "${scriptPath}".`);
    this.name = "CodeAnalysisWorkerScriptNotFoundError";
  }
}

/** Thrown up front (before spawning anything) when the resolved worker script is a raw `.ts`
 *  file — meaning `BUNDLED_WORKER_SCRIPT_PATH` was missing and this adapter fell back to source
 *  mode — but `tsx` (the loader that fallback requires) isn't resolvable. Without this check the
 *  same condition surfaces later as an opaque worker boot crash instead of a clear diagnosis:
 *  the production bundle build is broken (a stale image layer, a manual copy step, or
 *  `build-bundle.mjs`'s `workerBundles` manifest silently not covering this worker). */
export class CodeAnalysisWorkerTsxUnavailableError extends Error {
  constructor(scriptPath: string) {
    super(
      `CodeAnalysisWorkerRunner: resolved to raw source worker script "${scriptPath}" (its bundled ` +
        `.js sibling is missing) but "tsx" is not resolvable — tsx is a devDependency only, never ` +
        `installed in production images. This means the bundle build is broken, not that tsx needs ` +
        `installing: check tools/build-bundle.mjs's knowhow.workerBundles manifest actually covers ` +
        `code-analysis-worker-thread.ts.`,
    );
    this.name = "CodeAnalysisWorkerTsxUnavailableError";
  }
}

const require = createRequire(import.meta.url);

export interface CodeAnalysisWorkerRunnerOptions {
  /** Overridable for tests (a trivial script — this phase's own "worker
   * mechanics" test brief). Defaults to whichever of this adapter's own
   * `code-analysis-worker-thread.{js,ts}` siblings actually exists on disk —
   * see this file's own header comment for the bundled-vs-source resolution
   * this default performs. */
  workerScriptPath?: string;
  /** Fired when `extractManifestName`'s own main-thread wall-clock watchdog fires (docs/plans/
   *  plan-workstream-d.md Phase 3) — never manifest content, only `manifestKind`. Defaults to a
   *  no-op; the composition root wires real logging (`manifest-extraction-watchdog-timeout`). */
  onManifestExtractionWatchdogTimeout?: (context: { manifestKind: string }) => void;
  /** Fired when the worker crashes (an `error` event, or a non-zero `exit`) while servicing an
   *  `extractManifestName` call — the SAME failure shape `onWorkerCrash` reports for `parseFiles`,
   *  distinguished from a watchdog timeout so each gets its own log event name. Defaults to a
   *  no-op; the composition root wires real logging. */
  onManifestExtractionWorkerCrash?: (context: { manifestKind: string }, error: unknown) => void;
}

interface WorkerResultMessage {
  type: "result";
  sourceID: string;
  analysis: CodeFileAnalysis | null;
}

interface WorkerErrorMessage {
  type: "error";
  sourceID: string;
  message: string;
}

type WorkerResponseMessage = WorkerResultMessage | WorkerErrorMessage;

interface WorkerManifestResultMessage {
  type: "manifest-result";
  packageName: string | null;
}

interface WorkerManifestErrorMessage {
  type: "manifest-error";
  message: string;
}

type WorkerManifestResponseMessage = WorkerManifestResultMessage | WorkerManifestErrorMessage;

/**
 * Runs `CodeParser.parseFile` off the main thread via a single, long-lived
 * `worker_threads` worker, reused across every file in one `parseFiles`
 * call (docs/plans/plan-code-ast-analysis.md Phase 4, step 3). Files are
 * dispatched ONE AT A TIME (never in parallel) — a worker crash (`error`
 * event or unexpected `exit`) while parsing file N is caught, reported via
 * `onWorkerCrash`, and a FRESH worker continues from file N+1; file N's own
 * result stays absent from the returned map, never guessed at.
 */
export class CodeAnalysisWorkerRunner implements CodeAnalysisWorkerRunnerPort {
  private readonly workerScriptPath: string;
  private readonly onManifestExtractionWatchdogTimeout: NonNullable<CodeAnalysisWorkerRunnerOptions["onManifestExtractionWatchdogTimeout"]>;
  private readonly onManifestExtractionWorkerCrash: NonNullable<CodeAnalysisWorkerRunnerOptions["onManifestExtractionWorkerCrash"]>;

  constructor(options: CodeAnalysisWorkerRunnerOptions = {}) {
    this.workerScriptPath = options.workerScriptPath ?? DEFAULT_WORKER_SCRIPT_PATH;
    this.onManifestExtractionWatchdogTimeout = options.onManifestExtractionWatchdogTimeout ?? (() => undefined);
    this.onManifestExtractionWorkerCrash = options.onManifestExtractionWorkerCrash ?? (() => {});
  }

  async parseFiles(
    files: readonly CodeAnalysisWorkerParseInput[],
    timeoutMicros: number,
    onWorkerCrash: (context: { sourceID: string; path: string }, error: unknown) => void,
  ): Promise<Map<string, CodeFileAnalysis | null>> {
    const results = new Map<string, CodeFileAnalysis | null>();
    if (files.length === 0) {
      return results; // no worker spawned at all when there is nothing to parse this run.
    }

    this.ensureWorkerScriptAvailable();

    let worker = this.spawnWorker();
    try {
      for (const file of files) {
        try {
          const analysis = await this.parseOneFile(worker, file, timeoutMicros);
          results.set(file.sourceID, analysis);
        } catch (error) {
          // OS-level worker crash (or an unexpected mid-flight exit) — the
          // in-flight file's own result stays absent from `results`; a
          // FRESH worker continues the remaining files (Phase 4, step 3:
          // "one crashed file doesn't silently truncate the rest of the
          // container's run").
          onWorkerCrash({ sourceID: file.sourceID, path: file.path }, error);
          await this.terminateQuietly(worker);
          worker = this.spawnWorker();
        }
      }
    } finally {
      await this.terminateQuietly(worker);
    }

    return results;
  }

  /**
   * `CodeAnalysisWorkerRunner.extractManifestName` (docs/plans/plan-workstream-d.md Phase 3) —
   * see this method's own port doc comment (domain/ports.ts) for the full contract. Mirrors
   * `parseFiles`'s own up-front deployment-misconfiguration checks (thrown, not swallowed) but
   * spawns and terminates a FRESH, single-use worker for this one call rather than reusing one
   * across a batch — there is no batch here, and isolating each call to its own worker keeps one
   * hung/crashed extraction from ever affecting a later, unrelated one.
   */
  async extractManifestName(manifestKind: "setup.py", content: string, timeoutMicros: number): Promise<string | null> {
    this.ensureWorkerScriptAvailable();

    const worker = this.spawnWorker();
    try {
      return await this.extractManifestOnWorker(worker, manifestKind, content, timeoutMicros);
    } finally {
      await this.terminateQuietly(worker);
    }
  }

  /**
   * Shared up-front deployment-misconfiguration checks (thrown, not swallowed) for both
   * `parseFiles` and `extractManifestName` — previously hand-duplicated verbatim in both methods
   * (code-review finding, fixed 2026-09-28).
   */
  private ensureWorkerScriptAvailable(): void {
    if (!existsSync(this.workerScriptPath)) {
      throw new CodeAnalysisWorkerScriptNotFoundError(this.workerScriptPath);
    }
    if (this.workerScriptPath.endsWith(".ts") && !this.isTsxResolvable()) {
      throw new CodeAnalysisWorkerTsxUnavailableError(this.workerScriptPath);
    }
  }

  private isTsxResolvable(): boolean {
    try {
      require.resolve("tsx");
      return true;
    } catch {
      return false;
    }
  }

  private spawnWorker(): Worker {
    // `execArgv: ["--import", "tsx"]` only for a `.ts` script — a trivial
    // `.mjs`/`.js` fixture (this phase's own "worker mechanics" unit tests)
    // needs no TS-aware loader and should not pay for/depend on one.
    const execArgv = this.workerScriptPath.endsWith(".ts") ? ["--import", "tsx"] : undefined;
    return new Worker(this.workerScriptPath, execArgv ? { execArgv } : undefined);
  }

  private async terminateQuietly(worker: Worker): Promise<void> {
    try {
      await worker.terminate();
    } catch {
      // Already dead (e.g. the very crash that triggered this call) — nothing more to do.
    }
  }

  /**
   * Sends one `parse` message and resolves/rejects on the FIRST matching
   * response for this exact `sourceID` (a stale message from a PRIOR file —
   * which should never happen given strictly sequential dispatch, but is
   * ignored defensively rather than trusted) — resolves with the parsed
   * `CodeFileAnalysis | null` on a `result` message (`null` = `CodeParser`'s
   * own "parse failure, not a crash" contract, forwarded verbatim); resolves
   * with `null` on an `error` message (an unexpected exception the worker's
   * OWN try/catch already contained — the worker process itself is still
   * healthy, so this is NOT treated as a crash: no `onWorkerCrash`, no fresh
   * worker); REJECTS on the worker's own `error` event or any `exit` while a
   * response is still pending — both are genuine OS-level worker failures,
   * caught by `parseFiles`'s own per-file try/catch above. Also REJECTS on a
   * main-thread wall-clock watchdog (`timeoutMicros` plus a fixed grace
   * buffer for message-passing overhead): `TreeSitterCodeParser`'s own
   * `timeoutMicros`-derived `progressCallback` only bounds
   * `Parser.parse()` itself — the query-matching/`assembleAnalysis` work
   * that runs after a successful parse has no bound of its own, so without
   * this watchdog a single pathological file (many declarations/calls, cheap
   * to parse but expensive to query-match) can hang this worker — and thus
   * this whole `parseFiles` batch, since dispatch is strictly sequential —
   * indefinitely. Treated exactly like an OS-level crash: terminated and
   * replaced by `parseFiles`'s own per-file catch, so one pathological file
   * degrades to "carried over to next run" instead of stalling the run.
   */
  private parseOneFile(worker: Worker, file: CodeAnalysisWorkerParseInput, timeoutMicros: number): Promise<CodeFileAnalysis | null> {
    return new Promise<CodeFileAnalysis | null>((resolve, reject) => {
      this.attachWorkerWatchdog<WorkerResponseMessage>(worker, timeoutMicros, {
        onMessage: (message) => {
          if (message.sourceID !== file.sourceID) return false;
          resolve(message.type === "result" ? message.analysis : null);
          return true;
        },
        onError: (error) => reject(error),
        onExit: (code) => reject(new Error(`code-analysis worker exited (code ${code}) while parsing "${file.path}"`)),
        onWatchdogTimeout: () =>
          reject(
            new Error(
              `code-analysis worker exceeded its wall-clock budget (${timeoutMicros}µs + grace) parsing "${file.path}" — ` +
                `likely stuck past its parse-time guard in query matching or symbol assembly`,
            ),
          ),
      });

      worker.postMessage({
        type: "parse",
        sourceID: file.sourceID,
        content: file.content,
        language: file.language,
        path: file.path,
        repo: file.repo,
        branch: file.branch,
        timeoutMicros,
      });
    });
  }

  /**
   * CODE-REVIEW FIX (2026-09-28): shared main-thread wall-clock watchdog + one-shot
   * message/error/exit listener lifecycle for a single in-flight worker call, extracted after
   * `parseOneFile` and `extractManifestOnWorker` hand-duplicated this exact mechanism verbatim —
   * `extractManifestOnWorker`'s own doc comment claimed it was "reusing this exact mechanism
   * rather than inventing a second one," but no code was actually shared until now.
   *
   * `handlers.onMessage` returns `true` once it has consumed a message and the wrapper should
   * clean up (resolve this call), or `false` to keep listening (e.g. `parseOneFile` ignoring a
   * stale message for a different `sourceID`). `onError`/`onExit`/`onWatchdogTimeout` always
   * terminate the call — the wrapper cleans up before invoking any of them, so none of the four
   * handlers needs to call cleanup itself.
   */
  private attachWorkerWatchdog<TMessage>(
    worker: Worker,
    timeoutMicros: number,
    handlers: {
      onMessage: (message: TMessage) => boolean;
      onError: (error: unknown) => void;
      onExit: (code: number) => void;
      onWatchdogTimeout: () => void;
    },
  ): void {
    const onMessage = (message: TMessage): void => {
      if (!handlers.onMessage(message)) return;
      cleanup();
    };
    const onError = (error: unknown): void => {
      cleanup();
      handlers.onError(error);
    };
    const onExit = (code: number): void => {
      cleanup();
      handlers.onExit(code);
    };
    const onWatchdogTimeout = (): void => {
      cleanup();
      handlers.onWatchdogTimeout();
    };
    const cleanup = (): void => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      clearTimeout(watchdog);
    };

    // Grace buffer above the caller's own `timeoutMicros` budget, to absorb
    // structured-clone/message-passing overhead without false-positiving on
    // work that finished right at the caller's own deadline.
    const watchdogMs = timeoutMicros / 1000 + 2000;
    const watchdog = setTimeout(onWatchdogTimeout, watchdogMs);

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  }

  /**
   * Sends one `extract-manifest` message and resolves on the FIRST `manifest-result`/
   * `manifest-error` message this fresh, single-use worker sends back (never rejects — mirrors
   * `extractManifestName`'s own "never throws for a content-driven outcome" contract, unlike
   * `parseOneFile`, which DOES reject on a crash/watchdog for `parseFiles`'s own per-file
   * try/catch to handle). A `manifest-error` message (an exception the worker's OWN try/catch
   * already contained — the worker process itself is still healthy) resolves `null` with NO
   * callback fired, mirroring `parseOneFile`'s identical "error message is not a crash" split. A
   * genuine OS-level worker failure (`error` event, or any `exit`) fires
   * `onManifestExtractionWorkerCrash` and resolves `null`. The SAME main-thread wall-clock
   * watchdog mechanism as `parseOneFile` (`timeoutMicros` plus the identical fixed grace buffer)
   * fires `onManifestExtractionWatchdogTimeout` and resolves `null` instead of hanging forever —
   * this is guard (3) of docs/plans/plan-workstream-d.md Phase 3's three required `setup.py`
   * guards, reusing this exact mechanism rather than inventing a second one.
   */
  private extractManifestOnWorker(
    worker: Worker,
    manifestKind: "setup.py",
    content: string,
    timeoutMicros: number,
  ): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      this.attachWorkerWatchdog<WorkerManifestResponseMessage>(worker, timeoutMicros, {
        onMessage: (message) => {
          resolve(message.type === "manifest-result" ? message.packageName : null);
          return true;
        },
        onError: (error) => {
          this.onManifestExtractionWorkerCrash({ manifestKind }, error);
          resolve(null);
        },
        onExit: (code) => {
          this.onManifestExtractionWorkerCrash(
            { manifestKind },
            new Error(`code-analysis worker exited (code ${code}) while extracting a "${manifestKind}" manifest name`),
          );
          resolve(null);
        },
        // Also guards against a pathological manifest defeating `extractSetupPyPackageName`'s own
        // provable boundedness through some unanticipated engine-level anomaly — belt-and-
        // suspenders on top of (not instead of) that function's own non-backtracking-safe
        // construction (see its own header comment); this watchdog is what turns "provably
        // bounded in theory" into "cannot hang this process in practice, even if that proof were
        // somehow wrong".
        onWatchdogTimeout: () => {
          this.onManifestExtractionWatchdogTimeout({ manifestKind });
          resolve(null);
        },
      });

      worker.postMessage({ type: "extract-manifest", manifestKind, content, timeoutMicros });
    });
  }
}

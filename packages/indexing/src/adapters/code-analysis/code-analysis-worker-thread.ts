// The worker_threads WORKER SIDE of `code-analysis-worker-runner.ts`'s pair
// (docs/plans/plan-code-ast-analysis.md Phase 4, step 3 — "the filtered file
// set's re-parse work is dispatched, one file at a time, to a single
// long-lived Node worker_threads worker ... spawned once per resolution run
// and reused across every file in that run"). Runs entirely OFF
// `apps/server`'s main event loop, in its own realm.
//
// Message protocol (deliberately minimal, plain-data-only — both sides only
// ever exchange values `structuredClone`-safe over `postMessage`):
//   main -> worker: { type: "parse", sourceID, content, language, path, repo,
//                      branch, timeoutMicros }
//   worker -> main: { type: "result", sourceID, analysis: CodeFileAnalysis | null }
//                 | { type: "error", sourceID, message: string }
//
// A `parseFile` call that returns `null` (a genuine "parse failure, not a
// crash" per `CodeParser`'s own contract — malformed syntax, a size/node
// guard, an internal timeout) is forwarded verbatim as a `result` message
// with `analysis: null` — NOT an `error` message, which is reserved for a
// genuinely unexpected exception (a real bug, since `CodeParser.parseFile`'s
// own port doc comment says it "never throws for a parse-quality reason").
// Only an unanticipated exception ESCAPING that try/catch entirely (e.g. an
// OOM, a WASM runtime fault) crashes this worker thread for real — exactly
// the case `code-analysis-worker-runner.ts`'s `error`/`exit` handling exists
// to catch and recover from.
//
// Grammar loading is lazy, per language, on this worker's own first file of
// that language (`TreeSitterCodeParser.preloadLanguage` is memoized via
// `@knowhow/lazy-load`'s `lazyAsync` — Phase 2's own fix, reused here
// unchanged, just running inside this worker's realm rather than the main
// process's).
//
// Loaded directly from SOURCE (`import "@knowhow/code-analysis"`, the same
// package specifier every other consumer in this repo uses) — deliberately
// NOT pre-compiled: this whole monorepo's every `@knowhow/*` package.json
// points `"main"`/`"exports"` at its own `src/index.ts`, resolved correctly
// only through a TS-aware loader (`tsx`/`vite-node`/`tsc`), never through
// plain Node's own ESM resolver — confirmed the hard way (`ERR_MODULE_NOT_
// FOUND` chasing a raw compiled worker through code-analysis's own
// `@knowhow/lazy-load` dependency, which has the exact same src-pointing
// package.json, and so on transitively for anything ELSE it might import).
// `code-analysis-worker-runner.ts` spawns this worker with `execArgv:
// ["--import", "tsx"]` specifically so its own thread gets the SAME
// TS-aware module resolution every other tool in this repo already relies
// on (`tsx <script>.ts`, e.g. `apps/server/src/tooling/run-migrations-
// cli.ts`) — see that file's own "DEPLOYMENT NOTE" for why this still
// doesn't reach `apps/server`'s bundled production image, a real,
// separately-flagged follow-up.

import { parentPort } from "node:worker_threads";

import { TreeSitterCodeParser } from "@knowhow/code-analysis";

interface ParseMessage {
  type: "parse";
  sourceID: string;
  content: string;
  language: string;
  path: string;
  repo: string;
  branch: string;
  timeoutMicros: number;
}

if (!parentPort) {
  throw new Error("code-analysis-worker-thread.ts must be run inside a worker_threads Worker (parentPort is null)");
}

// Bound to a local, non-null const so every use below is statically known
// non-null (TypeScript can't narrow the module-level `parentPort` import
// across the async message handler otherwise).
const port = parentPort;

// One parser instance for this worker's whole lifetime — grammars stay
// loaded across every file dispatched to this worker (the entire point of
// "spawned once per resolution run and reused", not one parser per file).
// No `onParseFailure` callback: this worker has no logging sink of its own;
// a `null` result already tells the main thread everything the port's
// contract promises (Phase 2's `onParseFailure` is an INGEST-TIME
// composition-root observability hook, not part of this port).
const codeParser = new TreeSitterCodeParser();

port.on("message", (message: ParseMessage) => {
  void handleParseMessage(message);
});

async function handleParseMessage(message: ParseMessage): Promise<void> {
  const { sourceID, content, language, path, repo, branch, timeoutMicros } = message;
  try {
    if (codeParser.supports(language)) {
      await codeParser.preloadLanguage(language);
    }
    const analysis = codeParser.supports(language)
      ? codeParser.parseFile({ content, language, path, repo, branch, timeoutMicros })
      : null;
    port.postMessage({ type: "result", sourceID, analysis });
  } catch (error) {
    port.postMessage({
      type: "error",
      sourceID,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

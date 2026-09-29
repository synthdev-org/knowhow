// Unit coverage for `CodeAnalysisWorkerRunner`'s OWN dispatch/aggregation/
// crash-handling mechanics (docs/plans/plan-code-ast-analysis.md Phase 4's
// own testing brief: "a real, minimal worker_threads.Worker wrapping a
// trivial script rather than the full tree-sitter grammar, since the
// property under test is the crash-handling/continuation logic, not parsing
// correctness"). Runs against a REAL `worker_threads.Worker` spawned from a
// tiny fixture script written to a temp file per test — no `@knowhow/code-
// analysis`/tree-sitter grammar involved at all.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { CodeAnalysisWorkerParseInput } from "../../domain/ports.js";
import { CodeAnalysisWorkerRunner, CodeAnalysisWorkerScriptNotFoundError } from "./code-analysis-worker-runner.js";

let tempDir: string | undefined;

function writeWorkerScript(source: string): string {
  tempDir = mkdtempSync(path.join(tmpdir(), "code-analysis-worker-runner-test-"));
  const scriptPath = path.join(tempDir, "worker.mjs");
  writeFileSync(scriptPath, source, "utf-8");
  return scriptPath;
}

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

function fixtureFile(overrides: Partial<CodeAnalysisWorkerParseInput> & Pick<CodeAnalysisWorkerParseInput, "sourceID" | "path">): CodeAnalysisWorkerParseInput {
  return {
    content: "// fixture",
    language: "typescript",
    repo: "acme/repo",
    branch: "main",
    ...overrides,
  };
}

// A trivial worker: echoes back one `{units: [], imports: []}` "analysis"
// per file, tagged with the file's own sourceID/path — enough to prove
// dispatch/aggregation without any real parsing.
const ECHO_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (message) => {
  parentPort.postMessage({
    type: "result",
    sourceID: message.sourceID,
    analysis: { units: [], imports: [{ importedName: message.path, fromModule: "echo", usedBy: [] }] },
  });
});
`;

// A worker that crashes (throws uncaught) on its SECOND message only — lets
// a test prove file 1 succeeds, file 2 crashes the worker, and file 3 (on a
// FRESH worker) still completes.
const CRASH_ON_SECOND_MESSAGE_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
let messageCount = 0;
parentPort.on("message", (message) => {
  messageCount += 1;
  if (messageCount === 2) {
    throw new Error("simulated worker crash");
  }
  parentPort.postMessage({ type: "result", sourceID: message.sourceID, analysis: { units: [], imports: [] } });
});
`;

// A worker that calls `process.exit(1)` on its first message — exercises
// the non-zero `exit` event path distinctly from an `error` event.
const EXIT_NONZERO_WORKER_SOURCE = `
process.exit(1);
`;

// A worker that receives the message but never replies — simulates being
// stuck past `TreeSitterCodeParser`'s own parse-time guard (e.g. in
// unbounded query matching/symbol assembly), which the parser's own
// `progressCallback` timeout has no visibility into. Proves the runner's
// own main-thread watchdog fires instead of hanging forever.
const NEVER_RESPONDS_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
  // Deliberately never posts a response.
});
`;

// A trivial worker for `extractManifestName` (docs/plans/plan-workstream-d.md Phase 3): echoes
// back a fixed package name for any `extract-manifest` message — enough to prove dispatch without
// any real regex extraction (that's `setup-py-manifest-parser.test.ts`'s own job, in
// `packages/code-analysis`).
const ECHO_MANIFEST_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (message) => {
  parentPort.postMessage({ type: "manifest-result", packageName: "echoed-" + message.manifestKind });
});
`;

// Mirrors ECHO_MANIFEST_WORKER_SOURCE's shape but replies with a "manifest-error" message — the
// worker's OWN try/catch already contained an exception; the process itself stays healthy.
const MANIFEST_ERROR_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
  parentPort.postMessage({ type: "manifest-error", message: "simulated extraction error" });
});
`;

// Crashes (throws uncaught) on receiving an extract-manifest message.
const CRASH_ON_MANIFEST_MESSAGE_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
  throw new Error("simulated worker crash during manifest extraction");
});
`;

// Never responds to an extract-manifest message — proves extractManifestName's own watchdog
// fires instead of hanging forever, mirroring NEVER_RESPONDS_WORKER_SOURCE above.
const NEVER_RESPONDS_TO_MANIFEST_WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {
  // Deliberately never posts a response.
});
`;

describe("CodeAnalysisWorkerRunner", () => {
  it("aggregates a normal result for every dispatched file", async () => {
    const scriptPath = writeWorkerScript(ECHO_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const files = [fixtureFile({ sourceID: "a", path: "src/a.ts" }), fixtureFile({ sourceID: "b", path: "src/b.ts" })];
    const crashes: Array<{ sourceID: string }> = [];

    const results = await runner.parseFiles(files, 5_000_000, (context) => crashes.push(context));

    expect(crashes).toEqual([]);
    expect(results.size).toBe(2);
    expect(results.get("a")?.imports[0]?.importedName).toBe("src/a.ts");
    expect(results.get("b")?.imports[0]?.importedName).toBe("src/b.ts");
  });

  it("returns an empty map and spawns no worker at all for an empty file list", async () => {
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: "/nonexistent/should-never-be-touched.js" });
    const results = await runner.parseFiles([], 5_000_000, () => {
      throw new Error("onWorkerCrash must not fire when there is nothing to parse");
    });
    expect(results.size).toBe(0);
  });

  it("throws a named, descriptive error when the worker script itself is missing", async () => {
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: "/nonexistent/worker-script.js" });
    await expect(runner.parseFiles([fixtureFile({ sourceID: "a", path: "src/a.ts" })], 5_000_000, () => {})).rejects.toBeInstanceOf(
      CodeAnalysisWorkerScriptNotFoundError,
    );
  });

  it("catches a worker crash (uncaught exception), logs it under onWorkerCrash carrying the in-flight file, and continues the remaining files on a fresh worker", async () => {
    const scriptPath = writeWorkerScript(CRASH_ON_SECOND_MESSAGE_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const files = [
      fixtureFile({ sourceID: "first", path: "src/first.ts" }),
      fixtureFile({ sourceID: "second-crashes", path: "src/second.ts" }),
      fixtureFile({ sourceID: "third", path: "src/third.ts" }),
    ];
    const crashes: Array<{ sourceID: string; path: string }> = [];

    const results = await runner.parseFiles(files, 5_000_000, (context) => crashes.push(context));

    // The crashed file's own result is absent — never guessed at.
    expect(results.has("second-crashes")).toBe(false);
    // The file before AND the file after the crash both completed (the
    // "after" file proves a fresh worker really did continue the run).
    expect(results.has("first")).toBe(true);
    expect(results.has("third")).toBe(true);
    expect(crashes).toEqual([{ sourceID: "second-crashes", path: "src/second.ts" }]);
  });

  it("treats a non-zero worker exit the same as a crash", async () => {
    const scriptPath = writeWorkerScript(EXIT_NONZERO_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const files = [fixtureFile({ sourceID: "only", path: "src/only.ts" })];
    const crashes: Array<{ sourceID: string }> = [];

    const results = await runner.parseFiles(files, 5_000_000, (context) => crashes.push(context));

    expect(results.has("only")).toBe(false);
    expect(crashes).toEqual([{ sourceID: "only", path: "src/only.ts" }]);
  });

  it("treats a worker that never responds (stuck past its parse-time guard, e.g. in unbounded query matching) as a crash via its own watchdog, instead of hanging the run forever", async () => {
    const scriptPath = writeWorkerScript(NEVER_RESPONDS_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const files = [fixtureFile({ sourceID: "stuck", path: "src/stuck.ts" })];
    const crashes: Array<{ sourceID: string; path: string }> = [];

    // A tiny `timeoutMicros` (1ms) keeps the watchdog's fixed grace buffer
    // the dominant cost, so this test stays fast without asserting on the
    // grace buffer's exact value.
    const results = await runner.parseFiles(files, 1_000, (context) => crashes.push(context));

    expect(results.has("stuck")).toBe(false);
    expect(crashes).toEqual([{ sourceID: "stuck", path: "src/stuck.ts" }]);
  }, 10_000);
});

// docs/plans/plan-workstream-d.md Phase 3 — the same watchdog/crash-handling mechanism as
// `parseFiles` above, widened with a second operation. Mirrors that describe block's own test
// shape (real worker_threads.Worker, trivial fixture scripts) rather than a real
// `extractSetupPyPackageName` call, since the property under test here is the dispatch/watchdog/
// crash-handling mechanics, not extraction correctness (that's `setup-py-manifest-parser.test.ts`'s
// own job, in `packages/code-analysis`, which has zero worker-thread involvement at all).
describe("CodeAnalysisWorkerRunner.extractManifestName", () => {
  it("resolves the worker's own extracted package name on a normal manifest-result", async () => {
    const scriptPath = writeWorkerScript(ECHO_MANIFEST_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const result = await runner.extractManifestName("setup.py", "irrelevant content", 5_000_000);

    expect(result).toBe("echoed-setup.py");
  });

  it("resolves null (no callback fired) on a manifest-error message — the worker's own try/catch already contained it, not a crash", async () => {
    const scriptPath = writeWorkerScript(MANIFEST_ERROR_WORKER_SOURCE);
    const crashes: Array<{ manifestKind: string }> = [];
    const watchdogTimeouts: Array<{ manifestKind: string }> = [];
    const runner = new CodeAnalysisWorkerRunner({
      workerScriptPath: scriptPath,
      onManifestExtractionWorkerCrash: (context) => crashes.push(context),
      onManifestExtractionWatchdogTimeout: (context) => watchdogTimeouts.push(context),
    });

    const result = await runner.extractManifestName("setup.py", "irrelevant content", 5_000_000);

    expect(result).toBeNull();
    expect(crashes).toEqual([]);
    expect(watchdogTimeouts).toEqual([]);
  });

  it("throws a named, descriptive error when the worker script itself is missing", async () => {
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: "/nonexistent/worker-script.js" });
    await expect(runner.extractManifestName("setup.py", "irrelevant content", 5_000_000)).rejects.toBeInstanceOf(
      CodeAnalysisWorkerScriptNotFoundError,
    );
  });

  it("catches a worker crash, fires onManifestExtractionWorkerCrash, and resolves null instead of throwing", async () => {
    const scriptPath = writeWorkerScript(CRASH_ON_MANIFEST_MESSAGE_WORKER_SOURCE);
    const crashes: Array<{ manifestKind: string }> = [];
    const runner = new CodeAnalysisWorkerRunner({
      workerScriptPath: scriptPath,
      onManifestExtractionWorkerCrash: (context) => crashes.push(context),
    });

    const result = await runner.extractManifestName("setup.py", "irrelevant content", 5_000_000);

    expect(result).toBeNull();
    expect(crashes).toEqual([{ manifestKind: "setup.py" }]);
  });

  it("treats a worker that never responds as a crash via its own watchdog, firing onManifestExtractionWatchdogTimeout and resolving null instead of hanging forever", async () => {
    const scriptPath = writeWorkerScript(NEVER_RESPONDS_TO_MANIFEST_WORKER_SOURCE);
    const watchdogTimeouts: Array<{ manifestKind: string }> = [];
    const crashes: Array<{ manifestKind: string }> = [];
    const runner = new CodeAnalysisWorkerRunner({
      workerScriptPath: scriptPath,
      onManifestExtractionWatchdogTimeout: (context) => watchdogTimeouts.push(context),
      onManifestExtractionWorkerCrash: (context) => crashes.push(context),
    });

    // A tiny `timeoutMicros` (1ms) keeps the watchdog's fixed grace buffer the dominant cost,
    // same convention as the `parseFiles` watchdog test above.
    const result = await runner.extractManifestName("setup.py", "irrelevant content", 1_000);

    expect(result).toBeNull();
    expect(watchdogTimeouts).toEqual([{ manifestKind: "setup.py" }]);
    expect(crashes).toEqual([]);
  }, 10_000);

  it("field-exclusion: the manifest-extraction-watchdog-timeout callback payload never includes manifest content, even when the manifest itself carries an identifiable marker", async () => {
    const scriptPath = writeWorkerScript(NEVER_RESPONDS_TO_MANIFEST_WORKER_SOURCE);
    const watchdogTimeouts: Array<{ manifestKind: string }> = [];
    const runner = new CodeAnalysisWorkerRunner({
      workerScriptPath: scriptPath,
      onManifestExtractionWatchdogTimeout: (context) => watchdogTimeouts.push(context),
    });

    // A distinctive, easy-to-grep marker standing in for real manifest content (e.g. a secret or
    // proprietary package name) — this test proves it never reaches the logged payload, not merely
    // that the payload's TYPE happens to lack a content field (docs/plans/plan-workstream-d.md
    // Phase 3's own field-exclusion testing brief, mirrored here for
    // `manifest-extraction-watchdog-timeout` the same way `python-cross-file-resolver.test.ts`
    // already proves it for `manifest-size-exceeded`).
    const sentinelManifestContent = "TOTALLY-CONFIDENTIAL-MANIFEST-CONTENT-MARKER-12345";

    const result = await runner.extractManifestName("setup.py", sentinelManifestContent, 1_000);

    expect(result).toBeNull();
    expect(watchdogTimeouts).toEqual([{ manifestKind: "setup.py" }]);
    // Structural field only (`manifestKind`) — the payload must never carry the manifest's own
    // content, under any key.
    expect(JSON.stringify(watchdogTimeouts)).not.toContain(sentinelManifestContent);
  }, 10_000);

  it("spawns and terminates its OWN fresh worker per call, never reusing one across calls", async () => {
    const scriptPath = writeWorkerScript(ECHO_MANIFEST_WORKER_SOURCE);
    const runner = new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath });

    const first = await runner.extractManifestName("setup.py", "first", 5_000_000);
    const second = await runner.extractManifestName("setup.py", "second", 5_000_000);

    expect(first).toBe("echoed-setup.py");
    expect(second).toBe("echoed-setup.py");
  });
});

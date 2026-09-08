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

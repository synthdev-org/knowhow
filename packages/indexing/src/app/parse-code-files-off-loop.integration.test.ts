// Integration: a REAL worker_threads.Worker crash is returned as plain data through
// ParseCodeFilesOffLoop (rule-testing rule 7). Needs no database.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { CodeAnalysisWorkerRunner } from "../adapters/code-analysis/code-analysis-worker-runner.js";
import { ParseCodeFilesOffLoop } from "./parse-code-files-off-loop.js";

const dir = mkdtempSync(path.join(tmpdir(), "off-loop-parser-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Crashes (uncaught throw) on the file named "boom"; echoes an empty analysis for the rest.
const SCRIPT = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (message) => {
  if (message.sourceID === "boom") throw new Error("simulated crash");
  parentPort.postMessage({ type: "result", sourceID: message.sourceID, analysis: { units: [], imports: [] } });
});
`;

describe("ParseCodeFilesOffLoop against a real worker thread", () => {
  it("reports the crashed file as data and still parses the files around it", async () => {
    const scriptPath = path.join(dir, "worker.mjs");
    writeFileSync(scriptPath, SCRIPT, "utf-8");
    const parser = new ParseCodeFilesOffLoop({ workerRunner: new CodeAnalysisWorkerRunner({ workerScriptPath: scriptPath }) });
    const input = (sourceID: string) => ({ sourceID, content: "x", language: "typescript", path: `${sourceID}.ts`, repo: "r", branch: "b" });

    const result = await parser.parseFiles([input("a"), input("boom"), input("c")], 5_000_000);

    expect(result.parsed.map((p) => p.sourceID)).toEqual(["a", "c"]);
    expect(result.failed).toEqual([{ sourceID: "boom", reason: "crashed" }]);
  });
});

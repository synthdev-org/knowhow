// Unit coverage for ParseCodeFilesOffLoop (worker runner faked; the real worker thread is
// covered by parse-code-files-off-loop.integration.test.ts).

import { describe, expect, it, vi } from "vitest";

import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { CodeAnalysisWorkerParseInput, CodeAnalysisWorkerRunner } from "../domain/ports.js";
import { ParseCodeFilesOffLoop } from "./parse-code-files-off-loop.js";

const ANALYSIS: CodeFileAnalysis = { units: [], imports: [] } as unknown as CodeFileAnalysis;

function file(sourceID: string): CodeAnalysisWorkerParseInput {
  return { sourceID, content: "x", language: "typescript", path: `src/${sourceID}.ts`, repo: "r", branch: "b" };
}

function runnerReturning(results: Map<string, CodeFileAnalysis | null>) {
  const parseFiles = vi.fn(async () => results);
  return { runner: { parseFiles, extractManifestName: vi.fn() } as unknown as CodeAnalysisWorkerRunner, parseFiles };
}

describe("ParseCodeFilesOffLoop", () => {
  it("returns parsed files, a crashed (absent) file and an unparsed (null) file as plain data", async () => {
    const { runner } = runnerReturning(
      new Map<string, CodeFileAnalysis | null>([
        ["ok", ANALYSIS],
        ["bad", null],
      ]),
    );
    const result = await new ParseCodeFilesOffLoop({ workerRunner: runner }).parseFiles([file("ok"), file("bad"), file("gone")], 1000);

    expect(result.parsed).toEqual([{ sourceID: "ok", analysis: ANALYSIS }]);
    expect(result.failed).toEqual([
      { sourceID: "bad", reason: "unparsed" },
      { sourceID: "gone", reason: "crashed" },
    ]);
  });

  it("orders the result by sourceID whatever the input order (R4)", async () => {
    const results = new Map<string, CodeFileAnalysis | null>([
      ["b", ANALYSIS],
      ["a", ANALYSIS],
    ]);
    const parser = new ParseCodeFilesOffLoop({ workerRunner: runnerReturning(results).runner });
    const forward = await parser.parseFiles([file("a"), file("b")], 1000);
    const reversed = await parser.parseFiles([file("b"), file("a")], 1000);

    expect(forward).toEqual(reversed);
    expect(forward.parsed.map((p) => p.sourceID)).toEqual(["a", "b"]);
  });

  it("does not touch the runner for an empty list", async () => {
    const { runner, parseFiles } = runnerReturning(new Map());
    expect(await new ParseCodeFilesOffLoop({ workerRunner: runner }).parseFiles([], 1000)).toEqual({ parsed: [], failed: [] });
    expect(parseFiles).not.toHaveBeenCalled();
  });

  it("propagates a rejection that is not a worker crash", async () => {
    const runner = { parseFiles: vi.fn(async () => { throw new Error("script missing"); }) } as unknown as CodeAnalysisWorkerRunner;
    await expect(new ParseCodeFilesOffLoop({ workerRunner: runner }).parseFiles([file("a")], 1000)).rejects.toThrow("script missing");
  });
});

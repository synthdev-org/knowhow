// OffLoopCodeParser (docs/plans/plan-codebase-conventions.md Phase 1, step A): parses on the
// CodeAnalysisWorkerRunner's worker thread so the event loop serving live MCP never runs
// tree-sitter, and returns a crashed or absent file as plain data instead of an `onWorkerCrash`
// callback (rule 10). A worker crash never rejects `parseFiles`; any other rejection propagates.
//
// Why a parse at all and not the persisted edges: `ResolveCrossFileEdges` writes symbol-level
// `calls` links through `GraphStore.upsertEntities`; `GraphStore` has no read of them (only an
// access-filtered per-entity `traverse`), and file-level targets exist only for some edges. So
// there is no narrow port that yields file-to-file edges (plan A3 stands: re-parse).

import type { OffLoopParseFailure, OffLoopParseResult, OffLoopParsedFile } from "../domain/dtos.js";
import type { CodeAnalysisWorkerParseInput, CodeAnalysisWorkerRunner, OffLoopCodeParser } from "../domain/ports.js";

export interface ParseCodeFilesOffLoopDeps {
  workerRunner: CodeAnalysisWorkerRunner;
}

export class ParseCodeFilesOffLoop implements OffLoopCodeParser {
  constructor(private readonly deps: ParseCodeFilesOffLoopDeps) {}

  async parseFiles(files: readonly CodeAnalysisWorkerParseInput[], timeoutMicros: number): Promise<OffLoopParseResult> {
    if (files.length === 0) {
      return { parsed: [], failed: [] };
    }
    // A crash or timeout leaves the file ABSENT from the map (port contract), so the callback adds nothing.
    const results = await this.deps.workerRunner.parseFiles(files, timeoutMicros, () => { /* noop */ });

    const parsed: OffLoopParsedFile[] = [];
    const failed: OffLoopParseFailure[] = [];
    for (const sourceID of new Set(files.map((file) => file.sourceID))) {
      const analysis = results.get(sourceID);
      if (analysis) {
        parsed.push({ sourceID, analysis });
      } else {
        failed.push({ sourceID, reason: results.has(sourceID) ? "unparsed" : "crashed" });
      }
    }
    const bySourceID = (a: { sourceID: string }, b: { sourceID: string }): number => (a.sourceID < b.sourceID ? -1 : a.sourceID > b.sourceID ? 1 : 0);
    return { parsed: parsed.sort(bySourceID), failed: failed.sort(bySourceID) };
  }
}

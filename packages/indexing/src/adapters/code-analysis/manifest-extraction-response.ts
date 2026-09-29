// Pure message-handling logic shared by `code-analysis-worker-thread.ts`'s `extract-manifest`
// handler — split into its OWN file (code-review fix, 2026-09-28) specifically so it can be
// imported and unit-tested directly (rule-testing.md rule 1) without pulling in
// `code-analysis-worker-thread.ts` itself, which throws at MODULE IMPORT TIME outside a real
// `node:worker_threads` Worker (`if (!parentPort) throw new Error(...)`, since `parentPort` is
// `null` on the main thread) — a plain Vitest test importing that file directly would crash
// before a single assertion ran. This file has no `node:worker_threads` dependency at all, so it
// carries none of that risk.

import { extractSetupPyPackageName } from "@knowhow/code-analysis";

export interface ExtractManifestMessage {
  type: "extract-manifest";
  manifestKind: "setup.py";
  content: string;
  timeoutMicros: number;
}

export type ManifestExtractionResponse =
  | { type: "manifest-result"; packageName: string | null }
  | { type: "manifest-error"; message: string };

// Synchronous (no `await` anywhere in this function's own body) — `extractSetupPyPackageName` is
// a pure, synchronous, zero-I/O function; this function's own try/catch exists only to convert an
// unanticipated exception into a `manifest-error` response (mirrors `handleParseMessage`'s
// identical "an exception the worker's own try/catch already contained is NOT a crash" contract
// in `code-analysis-worker-thread.ts`), not because the extraction itself is expected to ever
// throw (its own doc comment: "Never throws for a content-shape reason").
export function buildManifestExtractionResponse(message: ExtractManifestMessage): ManifestExtractionResponse {
  try {
    const packageName = message.manifestKind === "setup.py" ? extractSetupPyPackageName(message.content) : null;
    return { type: "manifest-result", packageName };
  } catch (error) {
    return { type: "manifest-error", message: error instanceof Error ? error.message : String(error) };
  }
}

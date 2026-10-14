// `GetRef`'s success shapes (`DocumentDetail | ChunkDetail | PropositionDetail | SummaryDetail`)
// are owned by `indexing/domain` and are NOT individually re-exported by
// name from search/'s barrel — only `GetRef`'s `execute` method's full
// return type carries them, and `NotFound` is exported separately. Since
// mcp-server has no dependency edge to `indexing/` (tools/module-graph.json:
// `"mcp-server": ["search", "identity"]`), this derives each variant
// type-only from `GetRef`'s already-exported class type via its public
// `execute` method, rather than deep-importing `@knowhow/indexing` or
// re-declaring the same shape a second time (which would drift silently if
// indexing/'s DTO ever changed a field). JUDGMENT CALL — see this stage's
// final report.
import type { GetRef, NotFound } from "@knowhow/search";

export type DetailResult = Awaited<ReturnType<GetRef["execute"]>>;

/** Extract-by-discriminant works because `NotFound` has no `ref` field at all, and each detail variant's `ref.type` literal is distinct. */
export type DocumentDetail = Extract<DetailResult, { ref: { type: "document" } }>;
export type ChunkDetail = Extract<DetailResult, { ref: { type: "chunk" } }>;
export type PropositionDetail = Extract<DetailResult, { ref: { type: "proposition" } }>;

export type SummaryDetail = Extract<DetailResult, { ref: { type: "summary" } }>;

export function isNotFound(result: DetailResult): result is NotFound {
  return "kind" in result && result.kind === "NotFound";
}

export function isDocumentDetail(result: DetailResult): result is DocumentDetail {
  return !isNotFound(result) && result.ref.type === "document";
}

export function isChunkDetail(result: DetailResult): result is ChunkDetail {
  return !isNotFound(result) && result.ref.type === "chunk";
}

export function isPropositionDetail(result: DetailResult): result is PropositionDetail {
  return !isNotFound(result) && result.ref.type === "proposition";
}

export function isSummaryDetail(result: DetailResult): result is SummaryDetail {
  return !isNotFound(result) && result.ref.type === "summary";
}

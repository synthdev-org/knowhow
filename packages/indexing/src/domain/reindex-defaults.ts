// Reserved `documents.metadata` key + shape for the "reindex defaults"
// convention (originally introduced, and previously kept private, inside
// app/document-mapper.ts — see that file's own header comment for the full
// "JUDGMENT CALL — reindex's missing ContextDefaults/assertedAt" writeup).
//
// Promoted to domain/ (docs/plans/plan-code-ast-analysis.md Phase 4,
// DocumentStore-widening prerequisite): `PgDocumentStore.listCodeContainerFiles`
// (adapters/postgres/pg-document-store.ts) needs to parse this SAME
// convention back out of `documents.metadata` to populate its
// `contextDefaults`/`assertedAt` return fields, and an adapter reaching into
// app/document-mapper.ts (or vice versa) would cross layers sideways
// instead of both depending inward on domain only (architecture rule 2).
// This is a metadata *content* convention, indexing-internal only
// (architecture rule 10's carve-out — DocumentStore itself is
// "not a cross-module contract", per its own ports.ts doc comment) — moving
// it does not change what either caller does, only where the shared
// constant/type live.

import type { ContextDefaults } from "./dtos.js";

/** Namespaced (not top-level, unlike `format`) to avoid colliding with
 * arbitrary connector-supplied metadata keys. */
export const REINDEX_DEFAULTS_METADATA_KEY = "__knowhowIndexingReindexDefaults";

export interface ReindexDefaults {
  contextDefaults: ContextDefaults;
  assertedAt: string;
}

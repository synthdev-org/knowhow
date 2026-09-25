// Pure domain function (architecture rule 3 — domain logic, no I/O).
// spec-indexing.md's Amended "Indexing layers" note (plan-improve-code-
// indexing.md Phase 1/2): the source-type default table for the new
// per-tenant, per-source Layer 2/4 override. `code` is the only source that
// defaults to disabled — every other source keeps today's always-on
// behavior unchanged. `EnrichmentLayerConfigResolver`
// (domain/ports.ts) falls back to this when no override row exists in
// `enrichment_layer_config` (migrations/0016).
//
// `language` — added (docs/plans/plan-code-ast-analysis.md Phase 3):
// genuinely OPTIONAL (corrected after `plan-review` — a required parameter
// would have broken this function's own existing callers). `layer2Enabled`
// is unaffected by `language` — it stays `false` for every `code` document
// regardless (no AST-derived proposition path exists). `layer4Enabled` for
// `code` now defaults `true` only when `language` is present AND is one of
// `AST_COVERED_LANGUAGES` — the single source of truth for "does this
// deployment consider `language` AST-covered", consumed identically by
// chunking (index-document.ts's/reindex-document.ts's `codeParser.supports`
// guard) and this default table. Tier 2 languages get added here
// incrementally (docs/plans/plan-code-ast-analysis.md Phase 6) — same
// `layer4Enabled` flip, no other change, since the pipeline dispatches by
// `AST_COVERED_LANGUAGES` membership alone, not by tier. Tier 2's own
// intra-file-only boundary (no cross-file import resolution) is enforced
// entirely by `CrossFileResolver.supports` staying `false` for that
// language — see `packages/code-analysis/src/adapters/__tests__/
// typescript-cross-file-resolver.test.ts`'s tier-boundary test — not by
// anything in this table. AMENDED (docs/plans/plan-extend-graph.md Phase 9,
// 2026-09-25): "java"/"kotlin" no longer fit that boundary — both graduated
// to real CrossFileResolver adapters (`java-cross-file-resolver.ts`/
// `kotlin-cross-file-resolver.ts`, `supports` now returns `true`), the
// first two Tier 2 languages to do so; the rest are unaffected.
export const AST_COVERED_LANGUAGES: ReadonlySet<string> = new Set([
  "typescript",
  "javascript",
  "php",
  "go",
  "python",
  "ruby",
  "java",
  "rust",
  "c",
  "cpp",
  "csharp",
  "kotlin",
  "swift",
]);

export interface EnrichmentLayerDefaults {
  layer2Enabled: boolean;
  layer4Enabled: boolean;
}

/** source-type default table (spec-indexing.md Amended, Phase 1 above).
 * `code` is the only source that defaults to disabled — every other
 * source keeps today's always-on behavior unchanged. */
export function defaultEnrichmentLayerConfig(source: string, language?: string | null): EnrichmentLayerDefaults {
  if (source === "code") {
    return { layer2Enabled: false, layer4Enabled: !!language && AST_COVERED_LANGUAGES.has(language) };
  }
  return { layer2Enabled: true, layer4Enabled: true };
}

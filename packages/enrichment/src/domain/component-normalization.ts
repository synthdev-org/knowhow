// Shared `components` validation contract (Decision D2, 2026-08-09,
// docs/plans/plan-context-intelligence.md; spec-fact-context.md axis 11).
// Single source of truth for the charset/caps this module's three
// extraction call sites must agree on — layer2-propositions.ts,
// layer4-entity-extraction.ts, layer5-hyde.ts — kept here instead of
// hand-copied three ways so a future change to the charset or caps can't
// silently diverge between them.
//
// mcp-server's wire-boundary validator (`packages/mcp-server/src/domain/
// query-context.ts`) enforces the SAME allowlist in the opposite posture
// (reject-on-invalid instead of drop-on-invalid) but does NOT import this
// module — `mcp-server` is not allowed to depend on `enrichment` directly
// (`tools/module-graph.json`'s dependency graph keeps mcp-server a thin
// adapter over `search/app` only; `lint:boundary` enforces it). That copy is
// a deliberate, architecture-mandated duplication — see its own doc comment
// — not an oversight this module can fix unilaterally.
//
// The allowlist is defined "after lowercasing" — callers lowercase each
// entry BEFORE testing it against this pattern, so the pattern itself only
// ever needs to express the lowercase charset.
export const COMPONENT_ALLOWLIST_RE = /^[a-z0-9._ /-]+$/;
export const MAX_COMPONENTS = 8;
export const MAX_COMPONENT_LENGTH = 64;

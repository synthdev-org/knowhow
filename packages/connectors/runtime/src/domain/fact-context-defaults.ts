// Fact-context default resolution (docs/plans/plan-phase-3.md "Fact-context
// default attachment"; spec-fact-context.md axes 1/4/6 — scopes/trust
// tier/sensitivity are configuration, never LLM-assigned, never
// code-inferred). Pure. Given an instance's config-wide defaults and one
// container's (possibly partial) override, produces the effective
// `ContextDefaults` the runtime attaches to every `IndexDocument` call for
// that container — container overrides win per-field where present, falling
// back to the instance default otherwise (docs/plans/plan-phase-3.md's config
// example: the `PRICING` container overrides only `scopes`, inheriting the
// instance's `trust_tier`/`sensitivity` untouched).
//
// Reuses indexing/'s `ContextDefaults` DTO rather than declaring a local
// copy (the same reuse-not-redeclare principle this phase applies to
// `DocumentFormat`) — this IS the exact object the runtime later passes as
// `IndexDocumentInput.contextDefaults`, so there is only ever one shape for
// it across the whole hand-off.

import type { ContextDefaults } from "@knowhow/indexing";

/** A container's config-declared override — every field optional; anything
 *  omitted falls back to the instance default. */
export type ContextDefaultsOverride = Partial<ContextDefaults>;

export function resolveContextDefaults(
  instanceDefaults: ContextDefaults,
  containerOverride: ContextDefaultsOverride,
): ContextDefaults {
  return {
    scopes: containerOverride.scopes ?? instanceDefaults.scopes,
    trustTier: containerOverride.trustTier ?? instanceDefaults.trustTier,
    sensitivity: containerOverride.sensitivity ?? instanceDefaults.sensitivity,
  };
}

// Narrow-only scope validation for the split_scope disposition
// (spec-reconciliation.md decision 4 — "Narrow-only, enforced in code", the
// identical rule spec-fact-context.md axis 6 already applies to sensitivity
// narrowing; acceptance criterion 5 — "A NarrowFactScope call that would
// widen ... is rejected"). Pure, DB-free (rule-testing rule 1/4) — the
// Postgres adapter behind `ReconciliationSource.narrowFactScope` calls this
// before writing anything, and decides how to surface a rejection (it never
// throws itself).

export type NarrowFactScopeResult = { ok: true } | { ok: false; reason: string };

/**
 * Validates that `newScopes` is a legal narrowing of `currentScopes`: every
 * element of `newScopes` must already be present in `currentScopes` (a true
 * subset), and `newScopes` must not be empty. A `newScopes` identical to
 * `currentScopes` is a legal no-op narrowing — not rejected.
 */
export function validateScopeNarrowing(
  currentScopes: readonly string[],
  newScopes: readonly string[],
): NarrowFactScopeResult {
  if (newScopes.length === 0) {
    return { ok: false, reason: "newScopes must not be empty" };
  }

  const current = new Set(currentScopes);
  const widened = newScopes.filter((scope) => !current.has(scope));
  if (widened.length > 0) {
    return {
      ok: false,
      reason: `newScopes must be a subset of the fact's current scopes — not present in current scopes: ${widened.join(", ")}`,
    };
  }

  return { ok: true };
}

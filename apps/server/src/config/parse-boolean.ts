// Shared parsing helper for "default ON unless explicitly disabled" env vars
// across every module's config loader (architecture rule 13 still holds —
// each loader reads only its own module's env var and keeps its own config
// shape; this is just the one correct way to turn a raw boolean-ish env-var
// string into a definite boolean under that convention). Mirrors
// parse-number.ts's own "one shared helper, many independent call sites"
// shape.
//
// Previously defined identically in both reconciliation.config.ts and
// search.config.ts — a future change to the parsing rule (e.g. also treating
// "0"/"no" as false) applied to one copy but not the other would silently
// reintroduce the exact harness-vs-production default drift
// tools/eval-support.ts's own `enabledUnlessLiterallyFalse` mirror (kept
// separate for a documented cross-app-boundary reason — apps/server isn't an
// importable package) already had to guard against once.

/** Default ON, disabled only by the literal string `"false"` — every other
 * value (unset, blank, a typo) stays enabled. */
export function enabledUnlessLiterallyFalse(raw: string | undefined): boolean {
  return raw !== "false";
}

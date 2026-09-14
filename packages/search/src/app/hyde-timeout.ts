// HyDE's 2 s draft timeout budget (spec-search.md "Non-functional
// requirements": "HyDE adds one ChatModel round-trip, budgeted at 2 s before
// fallback") plus the one bounded backoff delay search.ts needs (its single
// capacity-exceeded rerank retry). The generic race-against-timeout helper
// these used to share a file with (`withTimeout`/`TimeoutError`) was
// promoted to `@knowhow/timeouts` (plan-knowhow-phase-3.md Phase 2) once
// accounts/ became a second real consumer — neither of the two below is a
// general-purpose primitive, so they stayed behind here.

/** Draft v1 default (spec-search.md). Configurable via `SearchDeps.hydeTimeoutMs`. */
export const HYDE_TIMEOUT_MS = 2000;

/** Resolves after `ms` — the one bounded backoff delay this module needs
 * (search.ts's single capacity-exceeded rerank retry). Not a general-purpose
 * export elsewhere in this codebase's app layers; kept here alongside
 * `HYDE_TIMEOUT_MS` since both are the same "setTimeout is a language runtime
 * primitive, not infrastructure" judgment call (architecture rule 2) cursor.ts's
 * `node:crypto` use already established. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

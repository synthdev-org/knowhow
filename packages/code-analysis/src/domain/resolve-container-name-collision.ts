// Cross-container manifest-name collision tie-break (Decision 16,
// docs/plans/plan-workstream-d.md Phase 2; spec-code-ast-analysis.md "Ports"/"Scale"). Pure
// domain logic, no I/O — the tenant-wide candidate index can legitimately contain more than one
// same-tenant container whose manifest declares an identical package/module name (two forks of
// the same repo, a copy-pasted starter template, etc.); a bare/external specifier match against
// that name must resolve to exactly one container deterministically, never silently pick
// whichever candidate happened to be first in an unordered list.
//
// Tie-break rule: lexicographically-smallest `containerId` wins. `containerId` is the same
// `${repo}#${branch}` derived, stable identifier `CrossContainerCandidate.containerId` already
// documents (domain/ports.ts) — comparing it directly (rather than `repo` then `branch`
// separately) keeps this a single, total, deterministic ordering with no secondary-key ambiguity.
//
// LOGGING CONTRACT (rule-testing.md rule 4 — fakes/mocks only at ports, so this pure function
// stays unit-testable in isolation): this function itself never logs. Every caller that invokes
// it with more than one candidate is responsible for emitting its own `cross-container-name-
// collision` event (structural fields only — e.g. the matched package name, the candidate
// containerIds, and the winning containerId — never manifest content) through whatever
// logging/event mechanism that caller already uses. A single-candidate (or zero-candidate) call
// is not a collision and must not be logged as one.

export interface ContainerNameCollisionCandidate {
  containerId: string;
  repo: string;
  branch: string;
}

/** Zero candidates -> `null` (nothing to resolve). One or more candidates -> the one whose
 *  `containerId` sorts lexicographically smallest, deterministically, regardless of input order —
 *  same result for `[a, b]` and `[b, a]`. Never mutates `candidates` — so the parameter is
 *  `readonly`, letting callers hand it a `readonly` slice of the tenant-wide index directly (e.g.
 *  `resolveCrossContainerWinner` in adapters/cross-file-resolver-shared.ts receives
 *  `readonly CrossContainerCandidate[]` from the per-packageName `Map` lookup) without a
 *  defensive copy the no-mutation contract already makes unnecessary. */
export function resolveContainerNameCollision(candidates: readonly ContainerNameCollisionCandidate[]): { containerId: string } | null {
  if (candidates.length === 0) return null;
  const winner = candidates.reduce((smallest, candidate) => (candidate.containerId < smallest.containerId ? candidate : smallest));
  return { containerId: winner.containerId };
}

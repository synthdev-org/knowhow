// Informativeness ranking for the default (no model) selection (PRD R41). Discoverable facts (the tree or file names
// already show them) come after EVERY non-discoverable fact; inside each group:
//   score = strength + mass
//   strength: all 2, most 2, direction 2, pattern 2, none 1, some 0, exact (share under 20%) -1
//   mass:     min(3, log2(M + 1) / 3), the amount of evidence behind the share (M = 7 -> 1, M = 63 -> 2, M >= 511 -> 3); M is the claim's `mass` when it has one (a pattern line: the median M of its met signals), else its denominator
// ties broken by claim id. Diagnostic kinds (config-dynamic-reads) are never ranked. The default selection takes the
// ranked list in order, at most MAX_PER_KIND_DEFAULT per kind, so one family (five test-file patterns) cannot crowd out the rest.
import type { ClaimQuantifier, RenderedClaim } from "./render-claim.js";

export const MAX_PER_KIND_DEFAULT = 2;
const STRENGTH: Record<ClaimQuantifier, number> = { all: 2, most: 2, direction: 2, pattern: 2, none: 1, some: 0, exact: -1 };

export function informativenessScore(claim: RenderedClaim): number {
  return STRENGTH[claim.quantifier] + Math.min(3, Math.log2((claim.mass ?? claim.denominator) + 1) / 3);
}

export function rankClaims(claims: readonly RenderedClaim[]): RenderedClaim[] {
  return claims
    .filter((c) => c.kind !== "config-dynamic-reads")
    .sort((a, b) => Number(b.nonDiscoverable) - Number(a.nonDiscoverable) || informativenessScore(b) - informativenessScore(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function defaultSelection(claims: readonly RenderedClaim[], max: number): RenderedClaim[] {
  const perKind = new Map<string, number>();
  const out: RenderedClaim[] = [];
  for (const c of rankClaims(claims)) {
    if (out.length >= max) break;
    const n = perKind.get(c.kind) ?? 0;
    if (n >= MAX_PER_KIND_DEFAULT) continue;
    perKind.set(c.kind, n + 1);
    out.push(c);
  }
  return out;
}

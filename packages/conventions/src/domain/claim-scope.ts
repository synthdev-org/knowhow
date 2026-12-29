// Claim-scope checker (pure). A claim says that a quantifier of the units of one measured evidence item satisfy a
// predicate; the item says how many actually do (`numerator` of `denominator`). `checkClaimScope` decides whether the
// measurement supports the quantifier and, if not, returns a downgrade reason and the strongest quantifier it does
// support. `VerifyClaims` (Phase 3) will call it; nothing else is wired yet.
import type { LayeringPair, MeasuredItem } from "./dtos.js";

export type Quantifier = "all" | "most" | "some" | "none";

/** Thresholds, named so a re-gate can cite them. */
export const MOST_MIN_SHARE = 0.7;
export const SOME_MIN_SHARE = 0.2;

export interface ScopedClaim {
  evidenceItemId: string;
  quantifier: Quantifier;
  /**
   * What the claim says about the item's units: `holds` = the units the item counts (its numerator) satisfy the
   * claim's predicate; `lacks` = the claim says they do NOT, so the supporting units are the complement
   * (e.g. an item counting "domain dirs with errors.ts" and a claim "no domain has errors.ts" is `holds` + `none`;
   * "domain dirs without errors.ts" is `lacks` + `all` over the same item).
   */
  predicate: "holds" | "lacks";
}

export type ScopeVerdict =
  | { supported: true; share: number }
  | {
      supported: false;
      reason: "unknown_evidence" | "no_measurement" | "scope_exceeded";
      message: string;
      /** Strongest quantifier the measurement supports; absent when none is (or there is no measurement). */
      downgradeTo?: Quantifier;
      share?: number;
    };

const pct = (x: number): string => `${Math.round(x * 100)}%`;

function supports(q: Quantifier, share: number): boolean {
  switch (q) {
    case "all":
      return share === 1;
    case "most":
      return share >= MOST_MIN_SHARE;
    case "some":
      return share >= SOME_MIN_SHARE;
    case "none":
      return share === 0;
  }
}

/** Strongest quantifier a share supports (`all`, then `most`, `some`, `none`); undefined for a non-zero share under 20%. */
export function strongestQuantifier(share: number): Quantifier | undefined {
  return (["all", "most", "some", "none"] as const).find((q) => supports(q, share));
}

export function checkClaimScope(claim: ScopedClaim, item: MeasuredItem | undefined): ScopeVerdict {
  if (!item || item.id !== claim.evidenceItemId) {
    return { supported: false, reason: "unknown_evidence", message: `claim cites evidence item '${claim.evidenceItemId}', which was not measured` };
  }
  if (!(item.denominator > 0) || item.numerator < 0 || item.numerator > item.denominator) {
    return { supported: false, reason: "no_measurement", message: `evidence item '${item.id}' has no usable measurement (${item.numerator} of ${item.denominator})` };
  }
  const satisfying = claim.predicate === "holds" ? item.numerator : item.denominator - item.numerator;
  const share = satisfying / item.denominator;
  if (supports(claim.quantifier, share)) return { supported: true, share };
  const downgradeTo = strongestQuantifier(share);
  return {
    supported: false,
    reason: "scope_exceeded",
    message: `'${claim.quantifier}' is not supported: ${satisfying} of ${item.denominator} (${pct(share)}) units satisfy it [${item.id}]`,
    ...(downgradeTo ? { downgradeTo } : {}),
    share,
  };
}

function pairMatches(pair: LayeringPair, claim: { from: string; to: string }): boolean {
  const forward = pair.a === claim.from && pair.b === claim.to;
  return forward || (pair.a === claim.to && pair.b === claim.from);
}

/**
 * Direction check for a layering pair. A claim "`from` depends on `to`" is supported only when the measured edges
 * go that way and are not outweighed (`one-way`, or `dominant` toward `to`); an inverted claim, a `mutual` pair
 * and a pair with no edges are rejected.
 */
export function checkDirectionClaim(claim: { from: string; to: string }, pair: LayeringPair | undefined): { supported: true } | { supported: false; reason: "inverted" | "mutual" | "no_edges" | "unknown_pair"; message: string } {
  if (!pair || !pairMatches(pair, claim)) {
    return { supported: false, reason: "unknown_pair", message: `no measured layering pair for '${claim.from}' and '${claim.to}'` };
  }
  const forward = pair.a === claim.from ? pair.aToB : pair.bToA;
  const backward = pair.a === claim.from ? pair.bToA : pair.aToB;
  if (forward === 0 && backward === 0) return { supported: false, reason: "no_edges", message: `no edges between '${claim.from}' and '${claim.to}'` };
  if (forward === backward) return { supported: false, reason: "mutual", message: `'${claim.from}' and '${claim.to}' import each other equally (${forward} each way)` };
  if (forward < backward) return { supported: false, reason: "inverted", message: `direction is inverted: '${claim.to}' -> '${claim.from}' has ${backward} edges, '${claim.from}' -> '${claim.to}' has ${forward}` };
  return { supported: true };
}

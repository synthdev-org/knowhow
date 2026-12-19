// ARM-1 publish set (decision log 2026-12-19, "arm composition", fixed before any result): the validated hypothesis
// claims plus those ARM-0 default claims that are non-discoverable. ARM-0's discoverable items (file-name and
// file-tree facts) are dropped from ARM-1. Gate (a), vacuity, was applied when ARM-0 was assembled; gate (d) already
// removed every hypothesis that restates an ARM-0 item, so no ARM-0 claim is lost to a hypothesis; gate (b), contrast,
// cannot be computed for the fixed ARM-0 extractors (they have no rest-of-units population) and passes vacuously.
// Pure; the composition and the filters are not tuned after seeing results.
import type { MeasuredHypothesis } from "../domain/hypothesis-claims.js";
import { DEFAULT_NAMES, type ProfileClaim } from "./assemble-profile-claims.js";

export interface Arm1Composition {
  claims: ProfileClaim[];
  /** ARM-0 claim ids left out of ARM-1 because they are discoverable. */
  droppedArm0: string[];
}

export function composeArm1Claims(hypotheses: readonly MeasuredHypothesis[], arm0: readonly ProfileClaim[]): Arm1Composition {
  const fromHypotheses = hypotheses.flatMap((h): ProfileClaim[] => (h.status === "kept" && h.claim ? [{ ...h.claim, name: DEFAULT_NAMES.hypothesis, textSource: "default" }] : []));
  return { claims: [...fromHypotheses, ...arm0.filter((c) => c.nonDiscoverable)], droppedArm0: arm0.filter((c) => !c.nonDiscoverable).map((c) => c.id) };
}

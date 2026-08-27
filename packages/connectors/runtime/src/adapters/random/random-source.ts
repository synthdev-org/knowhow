// The injectable randomness port's production implementation (mirrors
// adapters/scheduler/clock.ts's SYSTEM_CLOCK pattern exactly — the
// composition root's only production `RandomSource`; every test in this
// package supplies a fixed/controllable fake instead, per rule-testing rule
// 6 applied to jitter).

import { randomInt } from "node:crypto";

import type { RandomSource } from "../../app/types.js";

// Resolution of the returned fraction. Node's crypto.randomInt requires
// `max - min <= 2^48 - 1`, so the call below uses `RANDOM_RESOLUTION - 1` as
// its exclusive max (range [0, 2^48 - 1), i.e. integers 0..2^48 - 2) while
// still dividing by the full `RANDOM_RESOLUTION` — that keeps every result
// strictly < 1, preserving `Math.random()`'s `[0, 1)` contract exactly.
const RANDOM_RESOLUTION = 2 ** 48;

/** The composition root's only production `RandomSource` — a
 *  cryptographically strong `[0, 1)` fraction sourced from
 *  `node:crypto.randomInt` instead of `Math.random()` (SonarQube
 *  typescript:S2245). Structurally identical to `app/types.ts`'s
 *  `RandomSource` (`{ next(): number }`), so it satisfies that type
 *  directly with no import cycle back into `app/`. */
export const SYSTEM_RANDOM_SOURCE: RandomSource = {
  next: () => randomInt(0, RANDOM_RESOLUTION - 1) / RANDOM_RESOLUTION,
};

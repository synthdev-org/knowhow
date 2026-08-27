// Production `Clock` (architecture rule 3), mirroring
// connectors/runtime/src/adapters/scheduler/clock.ts's own `SYSTEM_CLOCK`
// export exactly — deliberately a trivial one-liner, no test needed (same
// judgment call that file's own doc-comment makes).

import type { Clock } from "../../domain/clock.js";

/** The composition root's only production `Clock` — real wall-clock time. */
export const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
};

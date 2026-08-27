// Production `Clock` (architecture rule 3), mirroring
// packages/accounts/src/adapters/crypto/system-clock.ts and
// packages/connectors/runtime/src/adapters/scheduler/clock.ts's own
// `SYSTEM_CLOCK` exports exactly — each module owns its own instance rather
// than sharing another module's (architecture rule 5/7), even though the
// shape is identical.

import type { Clock } from "../domain/clock.js";

export const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
};

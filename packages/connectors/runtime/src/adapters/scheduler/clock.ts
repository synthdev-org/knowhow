// The injectable clock port (docs/plans/plan-phase-3.md "Scheduler as a
// swappable adapter" — "Determinism (rule-testing #6): the interval driver
// must accept an injectable clock/ticker so tests advance time
// deterministically — no wall-clock sleeps anywhere in the scheduler's
// tests"). Deliberately tiny — `now()` is the only capability anything needs
// from wall-clock time (e.g. a future `RunDueSyncs`'s own due-ness check
// against `sync_interval`/`sweep_interval`); production wiring supplies
// `SYSTEM_CLOCK`, tests supply a fully controllable fake.

export interface Clock {
  now(): Date;
}

/** The composition root's only production `Clock` — real wall-clock time. */
export const SYSTEM_CLOCK: Clock = {
  now: () => new Date(),
};

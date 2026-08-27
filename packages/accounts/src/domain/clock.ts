// The injectable clock port (mirrors connectors/runtime's
// adapters/scheduler/clock.ts — "Determinism (rule-testing #6): ... must
// accept an injectable clock ... so tests advance time deterministically —
// no wall-clock sleeps anywhere"). Owned in domain/ here, not adapters/, per
// architecture rule 3 ("ports are interfaces owned by the domain") — every
// accounts/app use case that stamps `expiresAt`/`createdAt` or compares
// against "now" (invitation/session/reset-token expiry) takes this port
// rather than calling `new Date()` directly. The production `SYSTEM_CLOCK`
// constant is added later in adapters/crypto/ (a later phase); this file
// only declares the interface.

export interface Clock {
  now(): Date;
}

// Shared app-layer types (docs/plans/plan-phase-3.md "Kernel responsibilities",
// "Cross-module wiring (composition-root additions)"). These are NOT
// cross-module contracts (plan-seams.md's register scope is cross-module
// ports/DTOs only) — they are internal to connectors/runtime/app, shaping
// what the composition-root's config-loading/validation stage (a later,
// separate stage per this task's brief) must hand to `SyncContainer`/
// `RunDueSyncs`/`TriggerFullSync`. Kept here (not domain/) because they
// describe app-layer orchestration input, not the SPI or sync-state model
// the domain stage already froze.

import type { Connector } from "../domain/spi.js";

export type SyncMode = "incremental" | "full";

/**
 * `source name -> Connector` implementation, built once at the composition
 * root and injected here; the runtime never imports a concrete connector
 * (architecture rule 3/5; spec-connectors.md "the runtime never imports a
 * concrete connector — the composition root passes a registry at wiring
 * time").
 */
export type ConnectorRegistry = ReadonlyMap<string, Connector>;

export type { ConnectorInstanceConfig, ContainerScheduleConfig } from "../domain/connector-instance-source.js";

/**
 * Injectable clock (rule-testing rule 6 — no sleep-based waits;
 * deterministic time in tests). Named `RuntimeClock` (not `Clock`) to avoid
 * colliding with the sibling `adapters/scheduler/clock.ts`'s own `Clock`
 * export at this module's barrel — the two are STRUCTURALLY identical
 * (`{ now(): Date }`), so the adapter's `SYSTEM_CLOCK` (and any fake built
 * against that shape) satisfies this type directly with no adapter import
 * needed here (app must not depend on adapters — architecture rule 2's
 * "depend inward only", applied to this module's own layers). Production
 * wiring supplies `SYSTEM_CLOCK`; every test in this slice injects a fixed/
 * controllable fake instead of relying on wall-clock time.
 */
export interface RuntimeClock {
  now(): Date;
}

/**
 * Injectable randomness source (rule-testing rule 6, applied to jitter the
 * same way `RuntimeClock` applies it to time — no non-deterministic waits/
 * values in tests). `next()` returns a value in `[0, 1)`, the same contract
 * as `Math.random()`. Named `RandomSource` (not `Random`) for the same
 * reason `RuntimeClock` isn't named `Clock` — it mirrors
 * `adapters/random/random-source.ts`'s `SYSTEM_RANDOM_SOURCE` structurally
 * (`{ next(): number }`), so that production adapter satisfies this type
 * directly with no adapter import needed here (app must not depend on
 * adapters — architecture rule 2's "depend inward only", applied to this
 * module's own layers). Production wiring supplies `SYSTEM_RANDOM_SOURCE`;
 * every test in this slice injects a fixed/controllable fake instead of
 * relying on `Math.random()` — this is what makes `retry-policy.ts`'s
 * `computeNextAttemptDelayMs` jitter assertions exact rather than
 * range-only-and-hope.
 */
export interface RandomSource {
  next(): number;
}

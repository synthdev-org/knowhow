// Shared app-layer types (docs/plans/plan-phase-3.md "Kernel responsibilities",
// "Cross-module wiring (composition-root additions)"). These are NOT
// cross-module contracts (plan-seams.md's register scope is cross-module
// ports/DTOs only) — they are internal to connectors/runtime/app, shaping
// what the composition-root's config-loading/validation stage (a later,
// separate stage per this task's brief) must hand to `SyncContainer`/
// `RunDueSyncs`/`TriggerFullSync`. Kept here (not domain/) because they
// describe app-layer orchestration input, not the SPI or sync-state model
// the domain stage already froze.

import type { ContextDefaults } from "@knowhow/indexing";

import type { ContextDefaultsOverride } from "../domain/fact-context-defaults.js";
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

/**
 * One configured container's schedule + fact-context knobs. `contextDefaultsOverride`
 * is kept as a PARTIAL override here (not yet composed against the owning
 * instance's defaults) so `container-config.ts`'s `resolveContainerConfig`
 * is the one place composition happens (`resolveContextDefaults`,
 * domain-owned) — a config reload only ever changes the one field that
 * actually changed, per container.
 */
export interface ContainerScheduleConfig {
  readonly containerKey: string;
  readonly syncIntervalMs: number;
  readonly sweepIntervalMs: number;
  /** Proactive backfill throttle (spec-connectors.md "Configuration";
   *  default 60/hr) — pages-per-hour cap for `fetchAll` traffic ONLY
   *  (first-sync + sweep healing), per `(tenant, connectorInstance,
   *  containerKey)`; `fetchChanges` is never throttled by this (bounded by
   *  `syncIntervalMs` instead). Enforced by `SyncContainer` via the injected
   *  `BackfillThrottle` (`domain/backfill-throttle.ts`) — consulted once per
   *  page immediately before every `fetchAll` call. The throttle's counter
   *  is kept in-process memory (not persisted alongside `SyncStateStore`'s
   *  frozen shape, which carries no rolling page-count counter and whose
   *  schema is a domain-owned change out of this concern's scope) — see
   *  `BackfillThrottle`'s own doc comment for why an in-memory sliding
   *  window is sufficient here. */
  readonly backfillMaxPagesPerHour: number;
  readonly contextDefaultsOverride: ContextDefaultsOverride;
}

/**
 * One configured connector instance — binds one connector type to one
 * tenant with one credential set (spec-connectors.md "Configuration"). Only
 * what scheduling/delivery need; credentials themselves are already baked
 * into the `Connector` the registry holds, not this module's concern.
 */
export interface ConnectorInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  readonly source: string;
  readonly defaultContextDefaults: ContextDefaults;
  readonly containers: readonly ContainerScheduleConfig[];
}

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

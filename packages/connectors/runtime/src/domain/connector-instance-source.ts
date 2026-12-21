// ConnectorInstanceSource: the runtime's per-call answer to "what are the
// current connector instances?" (docs/plans/plan-project-onboarding.md
// Phase 1). Owned here (rule 3) so a config source (env today, a database
// later) implements it without the runtime knowing which. Plain DTOs only
// (rule 10). `list()` may reject; callers keep their last good list (rule 12,
// see app/read-instances.ts).

import type { ContextDefaults } from "@knowhow/indexing";

import type { ContextDefaultsOverride } from "./fact-context-defaults.js";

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

export interface ConnectorInstanceSource {
  list(): Promise<readonly ConnectorInstanceConfig[]>;
}

/** The env-derived instances read once at boot; never fails. */
export class StaticConnectorInstanceSource implements ConnectorInstanceSource {
  constructor(private readonly instances: readonly ConnectorInstanceConfig[]) {}

  list(): Promise<readonly ConnectorInstanceConfig[]> {
    return Promise.resolve(this.instances);
  }
}

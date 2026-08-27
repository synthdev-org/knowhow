// ClearConnectorQuarantine — connectors/runtime/app's admin-triggered
// "clear quarantine" remediation action (docs/specs/spec-connector-
// health.md Decision 3; plan-deliver-connector-health.md WP5/Assumption
// A2). SYNCHRONOUS (unlike `RetryConnectorSync`): a single fast, idempotent
// field write with no third-party call, so it completes within the HTTP
// response and the caller can show its final outcome immediately.
//
// Reads current state via `SyncStateStore.get`. If the row isn't
// quarantined — including when NO row exists at all (a container that has
// never synced, or a cross-tenant guess: `SyncStateStore.get` is already
// tenant-scoped, so a guess belonging to another tenant is indistinguishable
// from "doesn't exist," which is the correct, non-leaking behavior here) —
// this is a safe no-op: nothing is read as an error, nothing is written.
// Only when `quarantined` is `true` does it call `SyncStateStore.upsert`
// with the write `sync-state-transition.ts`'s own `resetQuarantine` builds —
// this file constructs no `SyncStateWrite` itself (code-review finding —
// connectors/health WP7: a prior revision hand-assembled the reset write
// here directly, bypassing the domain's "one place that ever constructs a
// SyncStateWrite" invariant; `resetQuarantine` closes that gap by owning
// this reset the same way `nextSyncState` owns every run-driven one).

import { resetQuarantine } from "../domain/sync-state-transition.js";
import type { SyncStateStore } from "../domain/sync-state.js";

export interface ClearConnectorQuarantineDeps {
  syncStateStore: Pick<SyncStateStore, "get" | "upsert">;
}

export interface ClearConnectorQuarantineResult {
  /** `true` only when a quarantined row was actually reset; `false` for the
   *  no-op case (never quarantined, or no row at all) — both idempotency
   *  cases Decision 3 names. */
  readonly cleared: boolean;
}

export class ClearConnectorQuarantine {
  constructor(private readonly deps: ClearConnectorQuarantineDeps) {}

  async execute(tenantId: string, connectorInstance: string, containerKey: string): Promise<ClearConnectorQuarantineResult> {
    const priorState = await this.deps.syncStateStore.get(tenantId, connectorInstance, containerKey);

    if (!priorState?.quarantined) {
      return { cleared: false };
    }

    await this.deps.syncStateStore.upsert(resetQuarantine(priorState));
    return { cleared: true };
  }
}

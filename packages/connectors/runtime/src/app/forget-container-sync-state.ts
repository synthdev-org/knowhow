// ForgetContainerSyncState: drops one container's `connector_sync_state` row when its source is deleted, so it does not
// linger as a stale/failing row in `ListConnectorHealth` (plan-project-onboarding.md Phase 6). Idempotent and scoped to
// exactly the named `(tenant, instance, container)`; a never-synced or foreign container is a no-op.

import type { SyncStateStore } from "../domain/sync-state.js";

export interface ForgetContainerSyncStateDeps {
  syncStateStore: Pick<SyncStateStore, "delete">;
}

export class ForgetContainerSyncState {
  constructor(private readonly deps: ForgetContainerSyncStateDeps) {}

  async execute(tenantId: string, connectorInstance: string, containerKey: string): Promise<void> {
    await this.deps.syncStateStore.delete(tenantId, connectorInstance, containerKey);
  }
}

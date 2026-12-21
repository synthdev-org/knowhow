// TriggerFullSync — the public, ops/scheduler-triggered entry point
// (docs/plans/plan-phase-3.md "App use cases and their entry-point status").
// Forces an immediate `full` sync now instead of waiting for the interval —
// one container when `containerKey` is given, else every configured
// container of `(tenant, source)` — then runs the whole-source sweep for
// that source. Re-upserts through `IndexDocument`; NEVER calls indexing's
// `ReindexDocument` (plan-seams.md seam G — ops/model-swap tooling only, no
// runtime caller). This is the entry point the M1 E2E (a later stage)
// drives: a real instance config plus this call, equivalent to a scheduler
// tick, reaching into no module's internals (rule-testing rule 8).

import { listSourceContainers } from "./container-config.js";
import { readInstances } from "./read-instances.js";
import { SyncContainer } from "./sync-container.js";
import { runWholeSourceSweep, type WholeSourceSweepDeps } from "./whole-source-sweep.js";

export type TriggerFullSyncDeps = WholeSourceSweepDeps;

export class TriggerFullSync {
  private readonly syncContainer: SyncContainer;

  constructor(private readonly deps: TriggerFullSyncDeps) {
    this.syncContainer = new SyncContainer(deps);
  }

  async execute(tenantID: string, source: string, containerKey?: string): Promise<void> {
    const allRefs = listSourceContainers(await readInstances(this.deps), tenantID, source);

    // Defensive guard (this stage's own judgment call, not spelled out in
    // the plan): a `(tenant, source)` with ZERO configured containers is
    // almost certainly a misconfiguration (typo'd source name, wrong
    // tenant) — running the sweep unconditionally in that case would diff
    // an empty live set against whatever IS indexed and delete all of it
    // (`planSweepDeletes`'s empty-outcome-list case is vacuously "may
    // proceed" — correct for "this source truly has no containers
    // anywhere," but here we can distinguish "no containers configured at
    // all" from that). Fail loudly instead of silently mass-deleting.
    if (allRefs.length === 0) {
      throw new Error(`TriggerFullSync: no configured containers for tenant "${tenantID}", source "${source}"`);
    }

    const targetRefs = containerKey ? allRefs.filter((ref) => ref.containerKey === containerKey) : allRefs;
    if (containerKey && targetRefs.length === 0) {
      throw new Error(
        `TriggerFullSync: no configured container "${containerKey}" for tenant "${tenantID}", source "${source}"`,
      );
    }

    for (const ref of targetRefs) {
      await this.syncContainer.execute(tenantID, ref.connectorInstance, ref.containerKey, "full", { cadence: "fetch" });
    }

    await runWholeSourceSweep(tenantID, source, this.deps);
  }
}

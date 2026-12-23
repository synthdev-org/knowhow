/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// PurgeParkedPushEvents — retention sweep for parked push-inbox rows of the
// sources that opt in (spec-agent-notes.md R20c/R22, plan A4: parked rows are
// otherwise never deleted, so a forgotten secret could sit there forever).
// Driven by `DeliverPushEvents`' existing scheduler tick (no new timer), so it
// keeps running when the producing module's flag is off.

import type { PushInboxStore } from "../domain/push-inbox-store.js";
import type { RuntimeClock } from "./types.js";

export const PARKED_PUSH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ParkedPurgePolicy {
  readonly source: string;
  readonly maxAgeMs: number;
}

export interface PurgeParkedPushEventsDeps {
  readonly pushInboxStore: Pick<PushInboxStore, "purgeParked">;
  readonly clock: RuntimeClock;
  readonly policies: readonly ParkedPurgePolicy[];
  /** Feeds `push_inbox_parked_purged_total{source}`. */
  readonly onPurged: (source: string, count: number) => void;
  /** Feeds `push_inbox_parked_purge_failures_total{source}`: a failing purge silently voids the retention guarantee. */
  readonly onPurgeFailed?: (source: string) => void;
}

export class PurgeParkedPushEvents {
  constructor(private readonly deps: PurgeParkedPushEventsDeps) {}

  async execute(): Promise<void> {
    const now = this.deps.clock.now().getTime();
    for (const policy of this.deps.policies) {
      try {
        const count = await this.deps.pushInboxStore.purgeParked(policy.source, new Date(now - policy.maxAgeMs));
        if (count > 0) {
          // eslint-disable-next-line no-console
          console.warn("connectors/runtime: purged parked push events past retention", { source: policy.source, count });
          this.deps.onPurged(policy.source, count);
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error("connectors/runtime: parked push event purge failed", { source: policy.source, error });
        this.deps.onPurgeFailed?.(policy.source);
      }
    }
  }
}

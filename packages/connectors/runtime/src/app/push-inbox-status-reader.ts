/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Implements the `PushInboxStatus` read port for one registered source's
// container over `PushInboxStore`'s read methods (spec-agent-notes.md D7).

import type { PushInboxStatus, PushInboxDocumentStatus } from "../domain/push-inbox-status.js";
import type { PushInboxStore } from "../domain/push-inbox-store.js";
import type { RuntimeClock } from "./types.js";

export interface PushInboxStatusReaderDeps {
  readonly pushInboxStore: Pick<PushInboxStore, "summarizeBySource" | "findNewestForDocument">;
  readonly source: string;
  readonly containerRef: string;
  readonly clock: RuntimeClock;
}

const REASON_CODE = /^[a-z][a-z_]{0,63}$/;

export class PushInboxStatusReader implements PushInboxStatus {
  constructor(private readonly deps: PushInboxStatusReaderDeps) {}

  async pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number> {
    return (await this.deps.pushInboxStore.summarizeBySource(tenantId, this.deps.source, sourceIdPrefix)).pending;
  }

  async oldestPendingAgeSeconds(tenantId: string): Promise<number> {
    const { oldestReceivedAt } = await this.deps.pushInboxStore.summarizeBySource(tenantId, this.deps.source);
    if (oldestReceivedAt === null) return 0;
    return Math.max(0, (this.deps.clock.now().getTime() - new Date(oldestReceivedAt).getTime()) / 1000);
  }

  async statusOf(tenantId: string, sourceId: string): Promise<PushInboxDocumentStatus> {
    const state = await this.deps.pushInboxStore.findNewestForDocument(
      tenantId,
      this.deps.containerRef,
      this.deps.source,
      sourceId,
    );
    if (state === null) return { state: "none" };
    if (!state.parked) return { state: "pending" };
    // Only a short snake_case code is surfaced; raw error text never is.
    return { state: "parked", reason: state.lastError && REASON_CODE.test(state.lastError) ? state.lastError : "delivery_failed" };
  }
}

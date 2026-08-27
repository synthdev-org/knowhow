// IngestPushEvent — the one new door `connectors/webhook/app`'s
// `ReceiveWebhook` (a later phase) is allowed to call through
// (spec-webhook-connector.md "Durable inbox — what `202` means";
// plan-deliver-webhook-connector.md Phase 1b's Handoff — this exact
// signature, `IngestPushEvent(tenantId, containerRef, event): Promise<void>`,
// freezes here). NOT a public entry point itself in the HTTP sense — it is
// the cross-module port `connectors/webhook` reaches through (architecture
// rule 7), the module-boundary "one write in the path" rule 12 refers to.
//
// Deliberately narrow: this use case does exactly one thing — durably
// persist the already-mapped `SyncEvent` — and NOTHING else. No retry/
// backoff logic (that is `DeliverPushEvents`'s job, not intake's), no
// indexing call (synchronous indexing here would defeat the entire point of
// the durable inbox — a crash between "indexed" and "acked" would still lose
// the event), no fact-context resolution (deferred to delivery time, per
// `push-inbox-store.ts`'s doc comment on why `PushInboxRow` carries no
// `ContextDefaults`). Mapping itself already happened synchronously in the
// caller (`connectors/webhook/adapters/http`'s `PayloadMapper`, a later
// phase) — the `422` contract requires that, so by the time this use case is
// reached the event is already a plain domain `SyncEvent`, not raw JSON.
//
// `IngestPushEvent`'s call to `PushInboxStore.enqueue` completing IS what
// "durably accepted" means: the caller returns its `202` only after this
// use case's returned `Promise` resolves, never before.

import type { PushInboxStore } from "../domain/push-inbox-store.js";
import type { SyncEvent } from "../domain/spi.js";

/** Every `connector_push_inbox` row this phase's only caller
 *  (`connectors/webhook`) produces is stamped with this literal source —
 *  the column itself is source-generic (`push-inbox-store.ts`'s doc
 *  comment), but `IngestPushEvent`'s own signature is frozen at exactly
 *  three arguments (`tenantId`, `containerRef`, `event` —
 *  plan-deliver-webhook-connector.md Phase 1b's Handoff), so there is no
 *  room in this use case's public shape for a caller-supplied `source`
 *  today. A genuinely second push producer would need either a considered,
 *  reviewed widening of this frozen signature or its own analogous use
 *  case — not a silent parameter addition. */
const WEBHOOK_PUSH_SOURCE = "webhook";

export interface IngestPushEventDeps {
  /** Only the one method this use case actually calls (rule 10/14's
   *  "narrow, purpose-built" typing convention — mirrors
   *  `SyncContainerDeps.documentIngest`'s `Pick<DocumentIngest, ...>`). */
  readonly pushInboxStore: Pick<PushInboxStore, "enqueue">;
}

export class IngestPushEvent {
  constructor(private readonly deps: IngestPushEventDeps) {}

  /**
   * Durably inserts `event` into the push inbox for `(tenantId,
   * containerRef)` and resolves only once that write has committed — never
   * before. This is the entirety of the use case: no indexing call, no
   * retry/backoff, no fact-context resolution (see this file's module doc).
   */
  async execute(tenantId: string, containerRef: string, event: SyncEvent): Promise<void> {
    await this.deps.pushInboxStore.enqueue({
      tenantId,
      source: WEBHOOK_PUSH_SOURCE,
      containerRef,
      event,
    });
  }
}

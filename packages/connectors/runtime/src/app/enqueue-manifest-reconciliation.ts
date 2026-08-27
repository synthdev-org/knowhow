// EnqueueManifestReconciliation — the one new door `connectors/webhook/app`'s
// `ReceiveWebhook` (Phase 4) is allowed to call through to schedule a
// manifest reconciliation (docs/plans/plan-webhook-completion.md Phase 3;
// spec-webhook-connector.md decision log #5). Mirrors `IngestPushEvent`'s
// exact shape: NOT a public HTTP entry point itself — it is the cross-module
// port `connectors/webhook` reaches through (architecture rule 7), frozen at
// exactly three arguments (`tenantID`, `containerRef`, `liveSourceIds`).
//
// Deliberately narrow: this use case does exactly one thing — durably
// persist (upsert) the manifest's declared live set — and NOTHING else. No
// diff/delete logic (that is `DeliverManifestReconciliations`'s job, off the
// request path), no eligibility check (rechecked at claim time, not enqueue
// time — see `DeliverManifestReconciliations`'s own doc comment).
//
// `EnqueueManifestReconciliation`'s call to
// `ManifestReconciliationStore.enqueue` completing IS what "reconciliation
// scheduled" means in the receiver's `202` response — the caller returns its
// `202` only after this use case's returned `Promise` resolves, never
// before.

import type { ManifestReconciliationStore } from "../domain/manifest-reconciliation-store.js";

/** Every `connector_manifest_reconciliation` row this phase's only caller
 *  (`connectors/webhook`) produces is stamped with this literal source —
 *  mirrors `IngestPushEvent`'s own `WEBHOOK_PUSH_SOURCE` constant/reasoning. */
const WEBHOOK_MANIFEST_SOURCE = "webhook";

export interface EnqueueManifestReconciliationDeps {
  /** Only the one method this use case actually calls (rule 10/14's
   *  "narrow, purpose-built" typing convention — mirrors
   *  `IngestPushEventDeps.pushInboxStore`'s own `Pick<>` typing). */
  readonly manifestReconciliationStore: Pick<ManifestReconciliationStore, "enqueue">;
}

export class EnqueueManifestReconciliation {
  constructor(private readonly deps: EnqueueManifestReconciliationDeps) {}

  /**
   * Durably upserts `liveSourceIds` as the current manifest declaration for
   * `(tenantID, containerRef)` and resolves only once that write has
   * committed. This is the entirety of the use case — see this file's
   * module doc for what is deliberately NOT here.
   */
  async execute(tenantID: string, containerRef: string, liveSourceIds: readonly string[]): Promise<void> {
    await this.deps.manifestReconciliationStore.enqueue({
      tenantId: tenantID,
      source: WEBHOOK_MANIFEST_SOURCE,
      containerRef,
      liveSourceIds,
    });
  }
}

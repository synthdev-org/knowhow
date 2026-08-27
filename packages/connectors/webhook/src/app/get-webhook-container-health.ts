// GetWebhookContainerHealth — composes the container's own health fields
// (WebhookContainerStore.getHealthFields) with a live parked-row count read
// from connectors/runtime's own table (spec-webhook-connector.md "Durable
// inbox": "a sync-state-equivalent health surface ... from the inbox plus
// webhook_container"). Reaches connectors/runtime only through its narrow
// `PushInboxStore.countParked` port (architecture rule 7) — never a raw
// query against connector_push_inbox, which this module does not own
// (rule 11).
//
// Maps `lastError` through `sanitizeLastError` (spec-connector-health.md
// Decision 3's read-boundary redaction — code-review finding — connectors/
// health WP7: this single-container read returned the raw column while the
// newer `ListWebhookContainerHealth` already sanitized it, so the SAME
// last_error text was redacted on the list screen but leaked in full on
// this per-container fetch).
//
// `reconciliationQuarantinedCount` (plan-webhook-completion.md Phase 3) is
// composed the SAME way `parkedCount` is — one more narrow, single-container
// port read (`ManifestReconciliationStore.countQuarantined`), no N+1 concern
// here (unlike `ListWebhookContainerHealth`, this use case is already scoped
// to exactly one container). See that file's own doc comment for why its
// own `reconciliationQuarantinedCount` wiring is deferred instead.

import { sanitizeLastError, type ManifestReconciliationStore, type PushInboxStore } from "@knowhow/connectors-runtime";

import type { WebhookContainerHealth } from "../domain/webhook-container-health.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

export interface GetWebhookContainerHealthInput {
  tenantId: string;
  containerId: string;
}

export interface GetWebhookContainerHealthDeps {
  webhookContainerStore: Pick<WebhookContainerStore, "getHealthFields">;
  pushInboxStore: Pick<PushInboxStore, "countParked">;
  manifestReconciliationStore: Pick<ManifestReconciliationStore, "countQuarantined">;
}

export class GetWebhookContainerHealth {
  constructor(private readonly deps: GetWebhookContainerHealthDeps) {}

  /** `null` on a miss — mirrors `WebhookContainerStore.findById`'s own
   *  contract, so a later transport layer maps that to the same 404 every
   *  other per-container read already uses. */
  async execute(input: GetWebhookContainerHealthInput): Promise<WebhookContainerHealth | null> {
    const fields = await this.deps.webhookContainerStore.getHealthFields(input.tenantId, input.containerId);
    if (fields === null) {
      return null;
    }

    // Independent reads against different tables — run concurrently,
    // neither depends on the other's result (mirrors
    // ListWebhookContainerHealth's own Promise.all reasoning).
    const [parkedCount, reconciliationQuarantinedCount] = await Promise.all([
      this.deps.pushInboxStore.countParked(input.tenantId, input.containerId),
      this.deps.manifestReconciliationStore.countQuarantined(input.tenantId, input.containerId),
    ]);

    return { ...fields, lastError: sanitizeLastError(fields.lastError), parkedCount, reconciliationQuarantinedCount };
  }
}

// WebhookContainerHealth — the plain DTO GetWebhookContainerHealth (app/)
// returns (spec-webhook-connector.md "Durable inbox": "Webhook containers
// get a sync-state-equivalent health surface (last received, last
// delivered, parked-event count, last error) from the inbox plus
// webhook_container"). Plain data only (architecture rule 4/10) — composed
// from WebhookContainerStore's own health fields plus a live read from
// connectors/runtime's PushInboxStore.countParked, never persisted as one
// row anywhere itself.
//
// `reconciliationQuarantinedCount` (plan-webhook-completion.md Phase 3) is
// the manifest-reconciliation quarter of this same health surface — composed
// the same way `parkedCount` is, from connectors/runtime's
// `ManifestReconciliationStore.countQuarantined`, mirroring the established
// one-count precedent rather than adding a second, unprecedented "pending"
// count (Phase 3's own spec). `lastReconciliationAt`/
// `lastReconciliationDeletedCount`/`lastReconciliationError` are Phase 4's
// concern (new nullable `webhook_container` columns that phase's migration
// adds) — deliberately NOT on this DTO yet.

export interface WebhookContainerHealth {
  lastReceivedAt: string | null;
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  parkedCount: number;
  reconciliationQuarantinedCount: number;
}

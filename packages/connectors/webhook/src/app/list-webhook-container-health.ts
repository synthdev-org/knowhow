// ListWebhookContainerHealth — connectors/webhook/app's read use case
// exposing every webhook container's health to the admin surface
// (docs/specs/spec-connector-health.md Decision 1: "connectors/webhook/app
// gains ListWebhookContainerHealth(tenantId): WebhookContainerHealth[]").
// Mirrors connectors/runtime's ListConnectorHealth (plan-deliver-connector-
// health.md WP2) — the module that owns the table owns the use case.
//
// FIXED (code review finding — connectors/health WP7): a prior revision
// followed plan-deliver-connector-health.md Assumption A4's original design
// — one `getHealthFields` + one `countParked` call PER container from
// `listByTenant`'s result, "acceptable at the PRD's own ≤50-container
// performance ceiling." At that ceiling it was 1 + 50*2 = 101 sequential DB
// round trips for this one screen section, directly working against the
// same PRD's Non-Functional Requirements 2s p95 render target. This now
// calls `WebhookContainerStore.listHealthByTenant`/`PushInboxStore
// .countParkedByTenant` — TWO queries total, regardless of container count
// — instead of `listByTenant` + N `getHealthFields` + N `countParked` calls.
// Maps each row through sanitizeLastError (Decision 3's read-boundary
// redaction) into a plain WebhookContainerHealthSummary DTO — architecture
// rule 10: only plain data crosses this port, never a raw ORM-shaped row.
//
// Unlike ListConnectorHealth's ConnectorHealthSummary, this DTO carries
// `containerId`/`name` (WebhookContainer has no equivalent to
// SyncState's own (connectorInstance, containerKey) composite identity —
// see webhook-container.ts) so each row in the admin table's "Webhook
// connectors" section can be told apart. No `status`/"never synced" field
// (unlike pull's ConnectorHealthStatus) — Decision 5's webhook "needs
// attention" predicate (`parkedCount > 0 OR lastError IS NOT NULL`) is a
// simple two-field check with no PRD-named intermediate state, so no
// dedicated status-derivation domain function is warranted here (compare
// connector-health-status.ts) — the admin UI computes the Badge tone
// directly from `parkedCount`/`lastError`, same as it computes `needsAttention`.
//
// DEFERRED (plan-webhook-completion.md Phase 3 — judgment call, documented
// per that phase's own instructions): `reconciliationQuarantinedCount` is
// deliberately NOT added to this DTO yet, unlike the single-container
// `GetWebhookContainerHealth`, which does compose it. connectors/runtime's
// `ManifestReconciliationStore` (Phase 3) only exposes a per-`(tenant,
// containerRef)` `countQuarantined` — there is no batched
// `countQuarantinedByTenant` equivalent to `PushInboxStore
// .countParkedByTenant`, the exact fix this file's own header comment
// documents adopting for `parkedCount` (a prior revision's N+1 pattern,
// "1 + 50*2 = 101 sequential DB round trips" at the PRD's own ≤50-container
// ceiling). Wiring `reconciliationQuarantinedCount` in here today would mean
// either reintroducing that same N+1 shape (one `countQuarantined` call per
// container) or speculatively widening `ManifestReconciliationStore`'s port
// beyond what Phase 3's own frozen method list declares — both out of
// proportion for this phase. A future phase adding a batched
// `countQuarantinedByTenant` method (mirroring `countParkedByTenant`
// exactly) is the clean way to close this gap; until then, the admin list
// screen simply doesn't show this one field.

import { sanitizeLastError, type PushInboxStore } from "@knowhow/connectors-runtime";

import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

/** Plain DTO — one row per webhook container a tenant owns. */
export interface WebhookContainerHealthSummary {
  readonly containerId: string;
  readonly name: string;
  readonly lastReceivedAt: string | null;
  readonly lastDeliveredAt: string | null;
  /** Sanitized (Decision 3) — never the raw value from `webhook_container`. */
  readonly lastError: string | null;
  readonly lastErrorAt: string | null;
  readonly parkedCount: number;
}

export interface ListWebhookContainerHealthDeps {
  webhookContainerStore: Pick<WebhookContainerStore, "listHealthByTenant">;
  pushInboxStore: Pick<PushInboxStore, "countParkedByTenant">;
}

export class ListWebhookContainerHealth {
  constructor(private readonly deps: ListWebhookContainerHealthDeps) {}

  async execute(tenantId: string): Promise<WebhookContainerHealthSummary[]> {
    // TWO queries total, regardless of container count — see this file's
    // own header comment. Run concurrently: independent reads against
    // different tables/columns, neither depends on the other's result.
    const [rows, parkedCounts] = await Promise.all([
      this.deps.webhookContainerStore.listHealthByTenant(tenantId),
      this.deps.pushInboxStore.countParkedByTenant(tenantId),
    ]);

    return rows.map((row) => ({
      containerId: row.id,
      name: row.name,
      lastReceivedAt: row.lastReceivedAt,
      lastDeliveredAt: row.lastDeliveredAt,
      lastError: sanitizeLastError(row.lastError),
      lastErrorAt: row.lastErrorAt,
      // A container absent from the parked-counts map has zero parked
      // rows — the same "no rows" outcome countParked itself returns for
      // an unparked container (countParkedByTenant's own doc comment).
      parkedCount: parkedCounts.get(row.id) ?? 0,
    }));
  }
}

// WebhookContainerStore — driven port (architecture rule 3, owned by domain).
// This module's own `adapters/postgres/pg-webhook-container-store.ts`
// implements it against the real `webhook_container` table (rule 11 — one
// module, one data owner: no other module reads or writes this table).
// `ReceiveWebhook` (app/) calls `findById`; the three container-admin use
// cases call all four methods.

import type { FieldMapping } from "./field-mapping.js";
import type { WebhookContainer, WebhookContainerFormat, WebhookSensitivity, WebhookTrustTier } from "./webhook-container.js";

/**
 * `WebhookContainerStore.insert`'s own input shape — deliberately DIFFERENT
 * from `CreateWebhookContainerInput` (domain/webhook-container-admin.ts),
 * which carries a PLAINTEXT `signingSecret`: this store-level record carries
 * only the already-encrypted `signingSecretCiphertext`, mirroring
 * `accounts/domain/oidc-config-repository.ts`'s own
 * `NewOidcConfigRecord`/`ConfigureOidcInput` split (repository sees
 * ciphertext only; the app layer that owns the cipher — here,
 * `CreateWebhookContainer` — is what calls `SigningSecretCipher.encrypt()`
 * before ever reaching this port; see that file's own header comment).
 *
 * The three signing fields are OPTIONAL here (unlike `WebhookContainer`'s own
 * required fields) purely so lower-level unit/integration tests that
 * exercise this store directly — bypassing `CreateWebhookContainer`'s own
 * encryption/defaulting logic — don't need to restate "no secret configured"
 * boilerplate on every call; `PgWebhookContainerStore` defaults an omitted
 * `signingSecretCiphertext`/`signingHeaderName` to `null` and an omitted
 * `signingToleranceSeconds` to 300, the same default the DB column itself
 * carries. `CreateWebhookContainer` (the real production caller) always
 * supplies all three explicitly.
 */
export interface CreateWebhookContainerRecord {
  readonly tenantId: string;
  readonly name: string;
  readonly fieldMapping: FieldMapping;
  readonly format: WebhookContainerFormat;
  readonly scopes: readonly string[];
  readonly trustTier: WebhookTrustTier;
  readonly sensitivity: WebhookSensitivity;
  readonly signingSecretCiphertext?: Buffer | null;
  readonly signingHeaderName?: string | null;
  readonly signingToleranceSeconds?: number;
  /** plan-webhook-completion.md Phase 4 — optional here for the same reason
   *  the three signing fields are optional (see this interface's own header
   *  comment): `PgWebhookContainerStore` defaults an omitted value to
   *  `false`, the same default the `full_sync_enabled` DB column itself
   *  carries. `CreateWebhookContainer`/`UpdateWebhookContainer` (the real
   *  production callers) always supply it explicitly. */
  readonly fullSyncEnabled?: boolean;
}

/** `WebhookContainerStore.update`'s own input shape — see
 *  {@link CreateWebhookContainerRecord}'s doc comment for why this diverges
 *  from `UpdateWebhookContainerInput`. */
export interface UpdateWebhookContainerRecord extends CreateWebhookContainerRecord {
  readonly id: string;
}

/** `WebhookContainerStore.recordReconciliationCompleted`'s own input shape
 *  (plan-webhook-completion.md Phase 4) — a full replacement of the three
 *  mutable reconciliation-health fields, mirroring `PushInboxRescheduleInput`'s
 *  "always the complete resulting state" convention. */
export interface RecordReconciliationCompletedInput {
  readonly at: string;
  readonly deletedCount: number;
  readonly error: string | null;
}

/** The container's own half of the health surface (spec-webhook-connector.md
 *  "Durable inbox" — "last received, last delivered ... last error"); the
 *  fourth field, parked-event count, lives in `connector_push_inbox`
 *  (connectors/runtime's own table) and is composed in at query time by
 *  `GetWebhookContainerHealth` (app/), never stored here. All four nullable
 *  — a container with no traffic yet, or that has never failed, legitimately
 *  has no value for one or more of these. */
export interface WebhookContainerHealthFields {
  lastReceivedAt: string | null;
  lastDeliveredAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

/** One row from `listHealthByTenant` — a container's id/name plus its own
 *  health fields, batched. */
export interface WebhookContainerHealthListRow extends WebhookContainerHealthFields {
  id: string;
  name: string;
}

export interface WebhookContainerStore {
  /** Inserts a brand-new row; `id`/`createdAt`/`updatedAt`/`status` are all
   *  DB-generated (`gen_random_uuid()`/`now()`/`DEFAULT 'active'`, mirroring
   *  `identity/`'s `PgApiKeyIssuer`'s own `RETURNING id` convention) and
   *  returned here — the caller (`CreateWebhookContainer`) has already
   *  write-time-validated every field (architecture rule 4 — no validation
   *  logic duplicated into the adapter). */
  insert(input: CreateWebhookContainerRecord): Promise<WebhookContainer>;

  /** Full replacement of the mutable fields on an existing row (mirrors
   *  `connectors-runtime`'s `SyncStateStore.upsert`'s "callers always pass
   *  the complete resulting state ... never a partial patch" convention) —
   *  never a partial patch at the port boundary. `null` on a miss (no row
   *  for this `(tenantId, id)`), so `UpdateWebhookContainer` can map that to
   *  `WebhookContainerNotFoundError`. */
  update(input: UpdateWebhookContainerRecord): Promise<WebhookContainer | null>;

  /** Sets `status = 'disabled'` (the pause switch — see `webhook-container.ts`'s
   *  doc comment). Returns `false` on a miss (no row for this `(tenantId,
   *  id)`), `true` otherwise — including when the row was ALREADY disabled
   *  (idempotent, architecture rule 12). */
  disable(tenantId: string, id: string): Promise<boolean>;

  /** `null` on a miss — the receiver's `ReceiveWebhook` (app/) treats a miss
   *  exactly like a disabled container: the uniform `401`-equivalent
   *  outcome, per spec's no-existence-oracle rule. */
  findById(tenantId: string, id: string): Promise<WebhookContainer | null>;

  /** Every container a tenant owns — the (future) management UI's list
   *  view, and this module's own integration test's CRUD coverage. */
  listByTenant(tenantId: string): Promise<WebhookContainer[]>;

  /** Called by `ReceiveWebhook` (app/) after a durably-accepted `202` — a
   *  best-effort telemetry write, never in the same transaction as the
   *  inbox insert (architecture rule 9 — no cross-module DB transactions;
   *  `IngestPushEvent`'s own write is connectors/runtime's, already
   *  committed independently by the time this runs). A miss (unknown
   *  `(tenantId, id)`) silently no-ops — this is observability, not a
   *  correctness-critical write; the request has already been accepted by
   *  the time it's called, so there is nothing to roll back or fail. */
  recordReceived(tenantId: string, id: string, at: string): Promise<void>;

  /** Called via a composition-root-wired callback from connectors/runtime's
   *  `DeliverPushEvents` on a successful delivery (never a direct
   *  cross-module call — see that use case's `onDeliverySucceeded` doc
   *  comment). Same no-op-on-miss contract as `recordReceived`. */
  recordDelivered(tenantId: string, id: string, at: string): Promise<void>;

  /** Called via the same composition-root-wired bridge on EVERY delivery
   *  failure (not just the one that crosses the park ceiling — `last_error`
   *  reflects the most recent attempt, distinct from
   *  `connectors_webhook_inbox_parked_total`, which only fires on park).
   *  Same no-op-on-miss contract as `recordReceived`. */
  recordDeliveryError(tenantId: string, id: string, error: string, at: string): Promise<void>;

  /** The container's own half of the health surface — `null` on a miss (no
   *  row for this `(tenantId, id)`), mirroring `findById`'s own contract, so
   *  `GetWebhookContainerHealth` can map that to the same "not found"
   *  outcome the other container reads already use. */
  getHealthFields(tenantId: string, id: string): Promise<WebhookContainerHealthFields | null>;

  /** Writes the manifest-reconciliation quarter of the health surface
   *  (plan-webhook-completion.md Phase 4) — `last_reconciliation_at`/
   *  `last_reconciliation_deleted_count`/`last_reconciliation_error`, the
   *  three columns migration `0004` adds. Called via the composition-root
   *  `onReconciliationCompleted` bridge from `DeliverManifestReconciliations`
   *  on a TERMINAL outcome only (`done` or `quarantined`) — mirrors
   *  `recordDelivered`/`recordDeliveryError`'s own best-effort,
   *  no-op-on-miss contract (the reconciliation row has already been
   *  resolved by the time this runs; there is nothing to roll back). */
  recordReconciliationCompleted(tenantId: string, id: string, input: RecordReconciliationCompletedInput): Promise<void>;

  /** Batched form of `getHealthFields`, one row per container a tenant owns,
   *  in ONE query — `ListWebhookContainerHealth`'s own fix for what used to
   *  be one `getHealthFields` call per container from `listByTenant`'s
   *  result (an N+1 pattern that, at the PRD's own ≤50-container ceiling,
   *  meant up to 50 sequential round trips for these four fields alone). The
   *  health fields live on the SAME `webhook_container` row `listByTenant`
   *  already reads — this is the same table, same predicate, just a wider
   *  column list, not a second table/join. */
  listHealthByTenant(tenantId: string): Promise<WebhookContainerHealthListRow[]>;
}

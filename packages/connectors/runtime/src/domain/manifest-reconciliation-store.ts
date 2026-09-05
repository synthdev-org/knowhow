// ManifestReconciliationStore — the manifest-reconciliation kernel's durable
// port (docs/plans/plan-webhook-completion.md Phase 3;
// spec-webhook-connector.md decision log #5). A DEDICATED port, not bolted
// onto the existing `PushInboxStore` (architecture rule 14's "one shared
// facade accumulating methods for unrelated consumers" red flag — these two
// tables serve genuinely different consumer relationships even though they
// share a structural shape). Owned by `connectors/runtime/domain` per
// architecture rule 3, exactly like `PushInboxStore` — a later
// `adapters/postgres/` stage (this same slice) implements it against the
// real `connector_manifest_reconciliation` table.
//
// Every method here mirrors `PushInboxStore`'s method of the same shape
// (`push-inbox-store.ts`) EXCEPT where explicitly noted otherwise below —
// see each method's own doc comment for the one deliberate divergence
// (`enqueue` is an upsert, not a plain insert) and the two genuinely new
// methods this table's real `quarantined` boolean column requires
// (`quarantine`/`discard`) that push-inbox has no equivalent for (push-inbox
// parks a row using only its `next_attempt_at` sentinel — see
// `PARKED_NEXT_ATTEMPT_AT`'s doc comment for why — because it has no
// dedicated boolean column; this table has one, so `DeliverManifestReconciliations`
// sets both, belt-and-suspenders, rather than relying on the sentinel alone).

import type { PendingContainerRef } from "./push-inbox-store.js";

/**
 * How long `claimDue` holds a row out of the due-window once claimed, before
 * `DeliverManifestReconciliations` has resolved it (via `delete`/`quarantine`/
 * `discard` on completion, or `reschedule` on a transient failure).
 * Deliberately DIFFERENT from `PushInboxStore`'s own `CLAIM_LEASE_MS` (5
 * minutes) — a reconciliation row can drive up to 5,000 sequential
 * `deleteDocument` calls (the manifest item cap), a much longer worst-case
 * than delivering one push event, so a longer lease avoids a second tick
 * re-claiming a row still legitimately in progress. (A double-claim past the
 * lease is not a correctness hazard either way — `deleteDocument`'s
 * idempotence makes a duplicate diff/delete pass harmless, just wasted work —
 * but the longer lease makes it a rare occurrence rather than an expected
 * one, mirroring `CLAIM_LEASE_MS`'s own "crash-recovery lease, not a
 * normal-path value" framing.)
 */
export const MANIFEST_RECONCILIATION_CLAIM_LEASE_MS = 30 * 60 * 1000;

/**
 * A NOT NULL, sentinel "forever" `next_attempt_at` value used alongside
 * `quarantined = true` when a row is quarantined — mirrors
 * `PARKED_NEXT_ATTEMPT_AT`'s exact value and reasoning (a concrete year-9999
 * date, not SQL's `'infinity'::timestamptz` literal, for the same node-pg
 * type-parser reason documented there). Unlike push-inbox, this table also
 * carries a real `quarantined` boolean column — `claimDue`'s query excludes
 * on BOTH conditions (`next_attempt_at <= asOf` naturally excludes this
 * sentinel; `NOT quarantined` is an explicit second guard), so a future bug
 * that touched one without the other would still fail safe.
 */
export const MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT = "9999-12-31T23:59:59.999Z";

/** The full persisted shape of one manifest-reconciliation row, as read back
 *  from storage. `receivedAt` is DB-stamped (`DEFAULT now()`, and re-stamped
 *  on every upsert) — callers never construct it, so it is absent from
 *  `ManifestReconciliationEnqueueInput` below, mirroring
 *  `PushInboxRow`/`PushInboxEnqueueInput`'s own split. */
export interface ManifestReconciliationRow {
  readonly tenantId: string;
  readonly id: string;
  /** `'webhook'` today; generic for future manifest producers, mirroring
   *  `PushInboxRow.source`'s own doc comment. */
  readonly source: string;
  /** Opaque to the runtime (webhook_container id) — connectors/runtime never
   *  interprets this string itself; it is the instance-qualification key
   *  (`qualifySourceId`/`isQualifiedFor`) `DeliverManifestReconciliations`
   *  uses to scope its diff. */
  readonly containerRef: string;
  /** The manifest's declared complete live set — bare, unqualified source
   *  ids, exactly as the caller supplied them to `enqueue`. Qualified with
   *  `containerRef` (via `qualifySourceId`) only at diff time, never stored
   *  pre-qualified. */
  readonly liveSourceIds: readonly string[];
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly quarantined: boolean;
  readonly receivedAt: string;
  /** Running total of documents deleted for the CURRENT manifest
   *  declaration, accumulated across every claim/retry attempt of this row
   *  (not just the most recent one) — reset to 0 by `enqueue` (a fresh
   *  manifest declaration starts a fresh count, same as `attempts`), and
   *  advanced only by `reschedule`/the row's own terminal deletion, never
   *  read back down. `DeliverManifestReconciliations.processContainer`
   *  seeds its own per-attempt running total from this field instead of
   *  starting over at 0, so a row that fails partway through its delete loop
   *  and reschedules doesn't lose the count of what it already deleted. */
  readonly deletedCount: number;
}

/** The shape callers construct to enqueue (upsert) a row — everything
 *  DB-stamped is left for the adapter's own `DEFAULT`/`ON CONFLICT ... DO
 *  UPDATE` values, mirroring `PushInboxEnqueueInput`. */
export interface ManifestReconciliationEnqueueInput {
  readonly tenantId: string;
  readonly source: string;
  readonly containerRef: string;
  readonly liveSourceIds: readonly string[];
}

/** The shape callers construct to persist a transient-failure outcome — a
 *  FULL replacement of the three mutable fields, mirroring
 *  `PushInboxRescheduleInput`'s own "always the complete resulting state,
 *  never a partial patch" rule. The caller (`DeliverManifestReconciliations`)
 *  has already run `retry-policy.ts`'s `decideOutcomeForError`/
 *  `computeNextAttemptDelayMs` before calling this. */
export interface ManifestReconciliationRescheduleInput {
  readonly tenantId: string;
  readonly id: string;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string;
  /** The row's new CUMULATIVE deleted-document total (this attempt's own
   *  successful deletes ADDED to whatever `ManifestReconciliationRow.deletedCount`
   *  already was when this row was claimed) — a full replacement of the
   *  persisted running total, not a delta, mirroring `attempts`/
   *  `nextAttemptAt`'s own "full replacement, not a patch" convention on
   *  this same input. */
  readonly deletedCount: number;
  /** The `receivedAt` of the row exactly as `claimDue` returned it —
   *  see `delete`'s doc comment below for why every terminal write on a
   *  claimed row is guarded by this field, not just `id`. */
  readonly receivedAt: string;
}

/**
 * Port owned by `connectors/runtime/domain` (rule 3). A later
 * `adapters/postgres/` stage (this same slice) implements this against the
 * real `connector_manifest_reconciliation` table, running the resolve-then-
 * acquire sequence (`TenantResolver` -> pool -> `SET LOCAL app.tenant_id`)
 * the same way `PgPushInboxStore` does — with the SAME one deliberate,
 * documented exception (`listPendingContainerRefs`, below).
 */
export interface ManifestReconciliationStore {
  /**
   * Durably persists (or supersedes) the manifest's declared live set for
   * `(tenantId, containerRef)`. UNLIKE `PushInboxStore.enqueue` (a plain
   * insert — a webhook event is one-shot), this is an UPSERT keyed on
   * `(tenant_id, container_ref)`: `INSERT ... ON CONFLICT (tenant_id,
   * container_ref) DO UPDATE SET live_source_ids = EXCLUDED.live_source_ids,
   * received_at = EXCLUDED.received_at, attempts = 0, next_attempt_at =
   * now(), quarantined = false`. A second manifest for the same container
   * before the first is processed supersedes it entirely — the newest
   * caller-declared live set is what should be reconciled against, not a
   * stale one — and also un-quarantines any prior stuck row for that
   * container (a fresh, presumably-corrected manifest deserves a fresh
   * attempt rather than staying blocked behind an old failure). This bounds
   * the table to at most one row per `(tenant, container)` at any time.
   * `deleted_count` is reset to 0 alongside `attempts` — a fresh manifest
   * declaration starts a fresh cumulative-delete count too.
   */
  enqueue(input: ManifestReconciliationEnqueueInput): Promise<void>;

  /**
   * Every distinct `(tenant, containerRef)` pair with at least one row
   * currently in this table — a direct structural copy of
   * `PushInboxStore.listPendingContainerRefs`: deliberately unscoped (no
   * `tenant_id` predicate, no `SET LOCAL`), reusing that method's
   * already-documented RLS/role caveat for a second table, not a new
   * privilege. `connector_manifest_reconciliation` — like
   * `connector_push_inbox` — carries `FORCE ROW LEVEL SECURITY`, so a
   * per-tenant `withTenantScopedConnection` call cannot answer "which
   * tenants/containers have ANY pending row" by construction (it only ever
   * sees one tenant at a time). `PgManifestReconciliationStore`'s
   * implementation of this one method therefore runs an UNSCOPED query (no
   * `SET LOCAL app.tenant_id`) against the same default pool
   * `PgPushInboxStore`'s own equivalent method already uses elsewhere in
   * this module — only correct if the underlying Postgres role either IS a
   * superuser or carries `BYPASSRLS` (see `push-inbox-store.ts`'s doc
   * comment on its own `listPendingContainerRefs` for the full reasoning;
   * this method does not repeat it, it reuses it).
   */
  listPendingContainerRefs(): Promise<PendingContainerRef[]>;

  /**
   * Every row due for `(tenantId, containerRef)` — `next_attempt_at <= asOf
   * AND NOT quarantined` — scoped to exactly ONE `(tenant, containerRef)`
   * pair, matching `PushInboxStore.claimDue`'s real signature (no `leaseMs`
   * parameter). Since `enqueue` is an upsert, there is at most one row per
   * pair, so this returns at most one row. ATOMIC CLAIM, same discipline as
   * `PushInboxStore.claimDue`'s own doc comment: the returned row is also
   * atomically moved out of the due-window for
   * `MANIFEST_RECONCILIATION_CLAIM_LEASE_MS` (30 minutes — deliberately
   * different from push-inbox's 5-minute lease; see that constant's own doc
   * comment for why). A caller must resolve every claimed row (via
   * `delete`/`reschedule`/`quarantine`/`discard`) — never treat the return
   * value as a side-effect-free peek.
   */
  claimDue(tenantId: string, containerRef: string, asOf: Date): Promise<ManifestReconciliationRow[]>;

  /** Persists a transient-failure outcome — bumps `attempts`/
   *  `next_attempt_at`/`last_error` to the caller-computed FULL next values.
   *  This method applies no ceiling/backoff logic of its own;
   *  `DeliverManifestReconciliations` (app-layer) owns that decision via
   *  `retry-policy.ts`, the same domain/app split `PushInboxStore.reschedule`
   *  already establishes. GUARDED by `input.receivedAt` — see `delete`'s doc
   *  comment for why. */
  reschedule(input: ManifestReconciliationRescheduleInput): Promise<void>;

  /**
   * Removes the row on successful completion — full success (every diffed
   * id deleted) is the only path that calls this, mirroring
   * `PushInboxStore.delete`'s own "the ONLY method that removes a row"
   * framing (`quarantine`/`discard`, below, keep the row so its
   * `last_error`/`quarantined` state stays operator-visible).
   *
   * GUARDED by `receivedAt`: because `enqueue` is an UPSERT that reuses the
   * SAME row id (its own doc comment above — "supersedes it entirely"), a
   * second manifest for this `(tenant, containerRef)` can land — and be
   * durably persisted under this exact `id` — WHILE a previously-claimed
   * drain of the OLD manifest is still mid-flight (the drain loop can run
   * for as long as `MANIFEST_RECONCILIATION_CLAIM_LEASE_MS` covers, up to
   * 5,000 sequential deletes). Without this guard, the old drain's terminal
   * `delete(tenantId, id)` — keyed on `id` alone — would silently remove the
   * row that now represents the NEW, not-yet-diffed manifest, permanently
   * and silently discarding it (no error, no operator-visible signal; the
   * old drain still reports `done`). This method must therefore only delete
   * the row if its CURRENT `received_at` still equals the caller-supplied
   * `receivedAt` (the value `claimDue` returned when this drain claimed it)
   * — i.e., a no-op, not an error, when the row has since been superseded;
   * the superseding row is left exactly as `enqueue` left it (already due,
   * `next_attempt_at = now()`), so it is simply picked up on the next tick
   * instead of being lost.
   */
  delete(tenantId: string, id: string, receivedAt: string): Promise<void>;

  /** Marks a row permanently failed — sets `quarantined = true` AND pushes
   *  `next_attempt_at` to `MANIFEST_RECONCILIATION_QUARANTINE_NEXT_ATTEMPT_AT`
   *  (belt-and-suspenders; see that constant's own doc comment), ALSO writing
   *  `lastError` to `last_error` in the same statement so the row's
   *  operator-visible error reflects the failure that actually triggered
   *  quarantine, not whatever `reschedule` last wrote on the prior attempt —
   *  `reschedule` never gets a final call for a row that quarantines this
   *  tick, so this is the only write that can capture it. Called when
   *  `retry-policy.ts`'s `decideOutcomeForError` returns a `'quarantine'`
   *  outcome after this row's transient failures cross
   *  `TRANSIENT_FAILURE_QUARANTINE_CEILING`. GUARDED by `receivedAt` — same
   *  supersede-race reasoning as `delete`'s doc comment: without it, a stale
   *  drain could permanently quarantine a just-superseded, not-yet-tried
   *  manifest. */
  quarantine(tenantId: string, id: string, lastError: string | null, receivedAt: string): Promise<void>;

  /** Removes a row WITHOUT it ever completing — a distinct call site/log
   *  line from `delete` (same DB effect, different meaning: a cancellation,
   *  not a completion). Called when `isReconciliationEligible` returns
   *  `false` for a just-claimed row (the container was disabled, or its
   *  tokens were all revoked, since the manifest was enqueued). GUARDED by
   *  `receivedAt` — same supersede-race reasoning as `delete`'s doc comment. */
  discard(tenantId: string, id: string, receivedAt: string): Promise<void>;

  /** Count of rows currently quarantined for one `(tenant, containerRef)`
   *  pair — the manifest-reconciliation quarter of the health surface,
   *  mirroring `PushInboxStore.countParked`'s exact shape/purpose (feeds
   *  `GetWebhookContainerHealth`/`ListWebhookContainerHealth`'s
   *  `reconciliationQuarantinedCount` field). Tenant-scoped, like
   *  `claimDue` — a real caller always already knows which tenant it's
   *  asking about. */
  countQuarantined(tenantId: string, containerRef: string): Promise<number>;
}

/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// PushInboxStore — the durable-inbox port (spec-webhook-connector.md "Durable
// inbox — what `202` means"; plan-deliver-webhook-connector.md Phase 1b).
// Owned by `connectors/runtime/domain` per architecture rule 3, exactly like
// `sync-state.ts`'s `SyncStateStore` — a later `adapters/postgres/` stage
// (this same slice) implements it against the real `connector_push_inbox`
// table.
//
// This is the durable half of the kernel's at-least-once promise for PUSH
// ingestion (`IngestPushEvent` writes here before a `202` is returned;
// `DeliverPushEvents` drains it). Unlike `connector_sync_state` (one row per
// configured container, upserted in place), this table is a genuine QUEUE —
// one row per not-yet-delivered `SyncEvent`, inserted by `enqueue` and
// removed by `delete` on successful delivery. Rows are plain data (rule 10)
// — every field here would survive JSON serialization over a network.

import type { SyncEvent } from "./spi.js";

/**
 * A NOT NULL, sentinel "forever" `next_attempt_at` value used to PARK a row
 * once it crosses `TRANSIENT_FAILURE_QUARANTINE_CEILING` (retry-policy.ts) —
 * see `deliver-push-events.ts`'s doc comment for the full reasoning. The
 * fixed schema (spec-webhook-connector.md's SQL block, reproduced verbatim in
 * this module's migration) has no separate boolean "parked" column — only
 * `next_attempt_at TIMESTAMPTZ NOT NULL`. Setting it to a date this far in
 * the future means `claimDue`'s `next_attempt_at <= asOf` filter naturally
 * and PERMANENTLY excludes the row from every future drain tick (spec: "a
 * poisoned event must not starve the container's other events, so a
 * ceilinged row is parked ... not retried forever"), while `last_error`
 * stays populated so a later health surface can still see it — without
 * adding a column the spec's schema doesn't declare. Deliberately a concrete
 * date (year 9999), not SQL's `'infinity'::timestamptz` literal: node-pg's
 * default type parser maps `infinity` to the numeric JS value `Infinity`,
 * not a `Date`, which would silently break every other place this module
 * treats `nextAttemptAt` as an ISO-8601 string (round-tripped through
 * `toIso`/`new Date(...)` throughout this package). Year 9999 is safely
 * below both Postgres's and JavaScript's `Date` range ceilings.
 */
export const PARKED_NEXT_ATTEMPT_AT = "9999-12-31T23:59:59.999Z";

/**
 * How long `claimDue` holds a row out of the due-window once claimed, before
 * `DeliverPushEvents` has resolved it (via `delete` on success or
 * `reschedule` on failure). `claimDue`'s adapter implementation claims
 * atomically — an `UPDATE ... WHERE next_attempt_at <= asOf` that moves
 * `next_attempt_at` forward to `asOf + CLAIM_LEASE_MS` in the SAME statement
 * that selects the due rows — so two concurrent `claimDue` calls for the
 * same `(tenant, containerRef)` (e.g. the scheduler's own tick overlapping
 * an admin-triggered `RedeliverParkedEvents` call) can never both claim the
 * same row: Postgres serializes the two UPDATEs at the row level, and the
 * second one's WHERE clause re-evaluates against the first's already-
 * committed `next_attempt_at`, which is no longer `<= asOf`. This is a
 * crash-recovery lease, not a normal-path value: `deliverOne`/
 * `handleDeliveryFailure` always overwrite it (via `delete`/`reschedule`)
 * well within this window during normal operation; it only matters if the
 * process crashes between claim and resolution, in which case the row
 * becomes claimable again once the lease expires, preserving at-least-once
 * delivery instead of stranding the row forever.
 */
export const CLAIM_LEASE_MS = 5 * 60 * 1000;

/** Mirrors indexing's `DocumentVisibility` (not re-exported by its barrel); structurally assignable to `IndexDocumentInput.visibility`. */
export type PushVisibility = "org" | "private" | "group";

/**
 * The full persisted shape of one push-inbox row, as read back from storage.
 * `receivedAt` is DB-stamped (`DEFAULT now()`) — callers never construct it,
 * so it is absent from `PushInboxEnqueueInput` below, mirroring
 * `SyncState`/`SyncStateWrite`'s own split.
 */
export interface PushInboxRow {
  readonly tenantId: string;
  readonly id: string;
  /** `'webhook'` today; generic for future push producers (this table's own
   *  doc comment in the migration) — `IngestPushEvent` is the only writer
   *  today and hardcodes it, but the column itself is source-generic. */
  readonly source: string;
  /** Opaque to the runtime (webhook_container id, or any future push
   *  producer's own container identifier) — connectors/runtime never
   *  interprets this string itself; it is the instance-qualification key
   *  (`qualifySourceId`) and the lookup key `DeliverPushEvents`'s injected
   *  `resolveContextDefaults` callback resolves against. */
  readonly containerRef: string;
  /** The already-mapped event (mapping happens synchronously in the caller,
   *  before `IngestPushEvent` is ever called — see that use case's doc
   *  comment). Fact-context defaults are deliberately NOT part of this
   *  shape — `DeliverPushEvents` re-resolves them at delivery time from the
   *  CURRENT container config, never a value snapshotted here. */
  readonly event: SyncEvent;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly receivedAt: string;
  /** Per-event scopes override (spec-agent-notes.md D3). `null` for every row
   *  written by `IngestPushEvent` (webhook rows never read this column:
   *  they always use the container's defaults); set only by
   *  `IngestSourcedPushEvent` for a source registered with a scopes
   *  allow-list predicate, and re-checked at delivery. */
  readonly scopes: readonly string[] | null;
  /** spec-shared-memory.md finding 10: the visibility the producer pushed. `null`
   *  for every webhook row and for rows written before migration 0012 (both mean org). */
  readonly visibility: PushVisibility | null;
  /** Owning subject (`user:<uuid>`) the producer pushed; `null` when none. Never copied into event metadata. */
  readonly ownerSubject: string | null;
  /** plan-memory-groups.md: the target group of a `group` row; `null` for every other row. Re-checked against live membership at delivery. */
  readonly groupId: string | null;
  /** Share stamp (`user:<uuid>`, the sharer) the producer pushed; `null` when never shared. */
  readonly sharedBy: string | null;
  /** ISO 8601 time of the share; `null` when never shared. */
  readonly sharedAt: string | null;
  /** ISO 8601 expiry the producer pushed (spec-shared-memory.md note TTL); `null` = never expires (every webhook row). */
  readonly expiresAt: string | null;
}

/** The shape callers construct to enqueue a new row — everything DB-stamped
 *  (`id`, `attempts`, `nextAttemptAt`, `lastError`, `receivedAt`) is left for
 *  the adapter's own `DEFAULT` values, mirroring how pull's `SyncStateWrite`
 *  omits `updatedAt`. */
export interface PushInboxEnqueueInput {
  readonly tenantId: string;
  readonly source: string;
  readonly containerRef: string;
  readonly event: SyncEvent;
  /** Omitted/`null` = no override (the webhook path). */
  readonly scopes?: readonly string[] | null;
  /** Omitted/`null` = none pushed (the webhook path). */
  readonly visibility?: PushVisibility | null;
  readonly ownerSubject?: string | null;
  readonly groupId?: string | null;
  readonly sharedBy?: string | null;
  readonly sharedAt?: string | null;
  readonly expiresAt?: string | null;
}

/** Optional `claimDue` tuning. Omitted (every webhook call) = uncapped, the
 *  original behaviour. */
export interface ClaimDueOptions {
  /** At most this many rows, oldest first (spec-agent-notes.md R22 / plan
   *  A14: one notes burst must not delay other tenants' deliveries). */
  readonly limit?: number;
}

/** Newest inbox row's state for one source document. */
export interface PushInboxDocumentState {
  readonly parked: boolean;
  readonly lastError: string | null;
}

/** Non-parked row count for one tenant+source and the receivedAt of the oldest. */
export interface PushInboxSourceSummary {
  readonly pending: number;
  readonly oldestReceivedAt: string | null;
}

/** The shape callers construct to persist a delivery-failure outcome — a
 *  FULL replacement of the three mutable fields (mirrors `SyncStateStore
 *  .upsert`'s "callers always pass the complete resulting state ... never a
 *  partial patch" rule): the caller (`DeliverPushEvents`) has already run
 *  `retry-policy.ts`'s `decideOutcomeForError`/`computeNextAttemptDelayMs`
 *  and decided the row's next `attempts` count and `nextAttemptAt` (which may
 *  be `PARKED_NEXT_ATTEMPT_AT`) before calling this. */
export interface PushInboxRescheduleInput {
  readonly tenantId: string;
  readonly id: string;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string;
}

/** One `(tenant, containerRef)` pair known to have at least one row
 *  currently sitting in the inbox (parked or not) — plain data, no cursor,
 *  no live reference (rule 10). */
export interface PendingContainerRef {
  readonly tenantId: string;
  readonly containerRef: string;
}

/**
 * Port owned by `connectors/runtime/domain` (rule 3). A later
 * `adapters/postgres/` stage (this same slice) implements this against the
 * real `connector_push_inbox` table, running the resolve-then-acquire
 * sequence (`TenantResolver` -> pool -> `SET LOCAL app.tenant_id`) the same
 * way `PgSyncStateStore` already does — with ONE deliberate, documented
 * exception (`listPendingContainerRefs`, below).
 */
export interface PushInboxStore {
  /** Durably persists one mapped `SyncEvent` — the write `IngestPushEvent`
   *  makes BEFORE its caller's `202` is returned (spec: "`IngestPushEvent`
   *  persists the mapped event to a durable inbox before the `202` is
   *  returned"). */
  enqueue(input: PushInboxEnqueueInput): Promise<void>;

  /** Every row due for delivery for one `(tenant, containerRef)` pair —
   *  `next_attempt_at <= asOf` — ordered by `receivedAt` ASCENDING (oldest
   *  first). This is the literal implementation of "serialized per
   *  `(tenant, container_ref)`, ordered by `received_at`" (spec, "Durable
   *  inbox"): `DeliverPushEvents` processes this method's result
   *  sequentially, one row at a time, for exactly one container at a time —
   *  never two containers' rows interleaved within the same delivery pass. A
   *  parked row (see `PARKED_NEXT_ATTEMPT_AT`) is never returned here again,
   *  which is precisely how "skipped by future drain ticks" is implemented
   *  without a separate boolean column.
   *
   *  ATOMIC CLAIM (see `CLAIM_LEASE_MS`'s doc comment): this is a claim, not
   *  a read — the returned rows are also atomically moved out of the
   *  due-window for `CLAIM_LEASE_MS`, so two concurrent `claimDue` calls for
   *  the same `(tenant, containerRef)` can never both return the same row. A
   *  caller must resolve every claimed row (via `delete`/`reschedule`) —
   *  never treat the return value as a side-effect-free peek. */
  claimDue(tenantId: string, containerRef: string, asOf: Date, options?: ClaimDueOptions): Promise<PushInboxRow[]>;

  /** Persists a delivery-failure outcome — bumps `attempts`/
   *  `next_attempt_at`/`last_error` to the caller-computed FULL next values
   *  (see `PushInboxRescheduleInput`'s doc comment). This method applies no
   *  ceiling/backoff logic of its own; `DeliverPushEvents` (app-layer) owns
   *  that decision, the same domain/app split `retry-policy.ts` already
   *  draws for the poll path — a row is "parked" simply by the caller
   *  passing `PARKED_NEXT_ATTEMPT_AT` as `nextAttemptAt`, never by a
   *  dedicated `park()` method. */
  reschedule(input: PushInboxRescheduleInput): Promise<void>;

  /** Deletes the row on successful delivery — the ONLY method that removes a
   *  row from the inbox (a parked row is rescheduled with a far-future
   *  `nextAttemptAt`, never deleted — spec: "a ceilinged row is parked ...,
   *  not retried forever" — deletion would erase the operator-visible
   *  `last_error`/health signal the spec requires). */
  delete(tenantId: string, id: string): Promise<void>;

  /**
   * Every distinct `(tenant, containerRef)` pair with at least one row
   * currently in the inbox — how `DeliverPushEvents` (a parameterless tick,
   * wired directly onto the scheduler adapter exactly like `RunDueSyncs`)
   * discovers which containers to attempt each tick, since — unlike pull's
   * `connector_sync_state`, whose universe of containers comes from
   * composition-root CONFIG (`RunDueSyncs`'s injected `instances`) — webhook
   * containers are created at runtime through the management plane
   * (`connectors/webhook`'s `WebhookContainerAdmin`, a module this one must
   * never import). `connector_push_inbox` itself is this module's own
   * table, so this query needs no cross-module port at all — it is a plain
   * "list distinct keys in MY OWN table" query, the same shape
   * `tenancy/`'s `TenantLister` already establishes for background-sweep
   * jobs that have no per-request tenant to resolve up front (architecture
   * rule 14 — a different consumer relationship gets its own narrow port).
   *
   * DELIBERATE RLS CAVEAT (surfaced here for Phase 4's composition-root
   * agent, per this phase's own handoff requirement): `connector_push_inbox`
   * — unlike `tenancy.tenant` — DOES carry `FORCE ROW LEVEL SECURITY` (every
   * tenant-owning table in this repo does). A per-tenant
   * `withTenantScopedConnection` call cannot answer "which tenants/
   * containers have ANY pending row" — by construction, it only ever sees
   * one tenant at a time. `PgPushInboxStore`'s implementation of this one
   * method therefore runs an UNSCOPED query (no `SET LOCAL app.tenant_id`)
   * against the same default pool `PgSyncStateStore`-style adapters already
   * use elsewhere in this module. That is only correct — and does not
   * silently violate tenant isolation — if the underlying Postgres role
   * either IS a superuser or carries the `BYPASSRLS` attribute (both
   * unconditionally exempt from `FORCE ROW LEVEL SECURITY`, per Postgres's
   * own docs); a normal, non-exempt application role would instead see this
   * query FAIL CLOSED (an "unrecognized configuration parameter" error from
   * `current_setting('app.tenant_id')`, exactly as
   * `sync-state.integration.test.ts`'s cross-tenant RLS case already proves
   * for this same policy shape), never silently leak cross-tenant rows. This
   * phase deliberately does NOT decide which of those two roles Phase 4's
   * composition root supplies for `connector_push_inbox`'s pool entry — that
   * is an operational/deployment decision outside this module's own scope,
   * flagged explicitly rather than silently assumed.
   */
  listPendingContainerRefs(): Promise<PendingContainerRef[]>;

  /** Count of rows currently PARKED (`next_attempt_at = PARKED_NEXT_ATTEMPT_AT`)
   *  for one `(tenant, containerRef)` pair — the "parked-event count" quarter
   *  of the health surface spec-webhook-connector.md's "Durable inbox"
   *  section requires (the other three — last received, last delivered, last
   *  error — live on `webhook_container` itself; see that table's health
   *  columns). Tenant-scoped like `claimDue` (not the `listPendingContainerRefs`
   *  exception above) — a real caller always already knows which tenant it's
   *  asking about. */
  countParked(tenantId: string, containerRef: string): Promise<number>;

  /** The SAME parked-row count as `countParked`, batched across EVERY
   *  container a tenant owns in ONE query (a `GROUP BY container_ref`) —
   *  `connectors/webhook/app`'s `ListWebhookContainerHealth` use case's own
   *  fix for what used to be one `countParked` call per container from its
   *  own container list (an N+1 pattern that, at the PRD's own ≤50-container
   *  ceiling, meant up to 50 sequential round trips for this one field
   *  alone). A container with zero parked rows is simply absent from the
   *  returned map — callers default a miss to `0`, the same "no rows" outcome
   *  `countParked` itself returns for an unparked container. */
  countParkedByTenant(tenantId: string): Promise<ReadonlyMap<string, number>>;

  /**
   * docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
   * health.md WP6, Assumption A3) — the "Redeliver parked events" admin
   * remediation action's connecting piece. Resets `next_attempt_at`/
   * `attempts` for every row CURRENTLY sitting at the `PARKED_NEXT_ATTEMPT_AT`
   * sentinel for this `(tenant, containerRef)` — the exact inverse of what
   * `handleDeliveryFailure` does when it parks a row in `deliver-push-
   * events.ts` — so `DeliverPushEvents`'s existing, UNMODIFIED `claimDue`
   * query (`next_attempt_at <= asOf`) picks them back up on the very next
   * drain tick. Resets `attempts` to `0` (not merely `next_attempt_at`) —
   * leaving a stale `attempts` count would let the very next delivery
   * failure immediately re-park the row via
   * `TRANSIENT_FAILURE_QUARANTINE_CEILING` without giving it a genuine fresh
   * run, defeating the point of an operator-triggered redelivery. Scoped to
   * exactly the given `(tenantId, containerRef)` — a row belonging to any
   * other container, or a row for this container that is due/backed-off but
   * NOT parked, is never touched (rule 11: this is still `connectors/
   * runtime`'s own table; `connectors/webhook/app`'s `RedeliverParkedEvents`
   * — the only cross-module caller — reaches it only through this narrow
   * port, never a raw query). Returns the count of rows actually reset
   * (`0` for a container with nothing parked — a safe, idempotent no-op,
   * architecture rule 12) so a caller can distinguish "nothing to redeliver"
   * from "redelivery attempted" without a second read.
   *
   * `asOf` is an app-injected timestamp (rule-testing rule 6 - no non-
   * deterministic time reads), the same discipline claimDue's own `asOf`
   * parameter already establishes, not the database's own clock
   * (code-review finding - connectors/health WP7: the original
   * implementation used the DB's now() here while claimDue used an
   * injected Date, so a real, even small, DB/app clock skew could leave a
   * just-unparked row's nextAttemptAt slightly ahead of the immediately-
   * following execute() call's own asOf, missing the "picks them back up
   * on the very next drain tick" promise above by one tick).
   */
  unparkContainer(tenantId: string, containerRef: string, asOf: Date): Promise<number>;

  /**
   * Last-writer-wins compaction (spec-webhook-connector.md, "Drain is
   * serialized ... supersede rule"). Deletes every row for the SAME
   * `(tenant, containerRef, source, source document id)` as `newer` that is
   * OLDER than it — `(received_at, id)` strictly lower — whatever its state
   * (due, backed-off, leased by a crashed drainer, or parked), WITHOUT
   * applying it: each push event is a full upsert/delete of one document,
   * so an older event is wholly superseded. `newer` itself and every other
   * document/container/tenant are never touched. Idempotent (a repeat
   * deletes nothing) and safe to retry. Returns the number of rows removed.
   */
  deleteOlderForSource(newer: PushInboxRow): Promise<number>;

  /** Deletes every pending or parked UPSERT row for one source document
   *  (a `forget` must not leave an unclaimed upsert that would re-create the
   *  note, spec-agent-notes.md R20c). Delete-event rows are never touched.
   *  Returns the number removed; idempotent. */
  deleteUpsertsForDocument(tenantId: string, containerRef: string, source: string, sourceId: string): Promise<number>;

  /** Deletes every pending or parked UPSERT row of `source` whose document id starts with `sourceIdPrefix`
   *  (matched literally, never as a LIKE pattern), scoped to one tenant and container: how forget-all drops the
   *  caller's not-yet-indexed notes (R20c companion). Delete rows are never touched. Optional `visibility` narrows to rows pushed with that
   *  visibility (member removal drops only the private ones). Returns the number removed; idempotent. */
  deleteUpsertsForPrefix(tenantId: string, containerRef: string, source: string, sourceIdPrefix: string, visibility?: string): Promise<number>;

  /** Deletes PARKED rows of `source` received strictly before `receivedBefore`,
   *  across all tenants (a background retention sweep, like
   *  `listPendingContainerRefs` it is deliberately unscoped and has the same
   *  RLS-role caveat). Other sources and younger rows are never touched.
   *  Returns the number removed. */
  purgeParked(source: string, receivedBefore: Date): Promise<number>;

  /** Non-parked row count and oldest receivedAt for one tenant+source, optionally only rows whose document source
   *  id starts with `sourceIdPrefix` (matched literally, never as a LIKE pattern). */
  summarizeBySource(tenantId: string, source: string, sourceIdPrefix?: string): Promise<PushInboxSourceSummary>;

  /** State of the newest row for one source document, or `null` when none. */
  findNewestForDocument(
    tenantId: string,
    containerRef: string,
    source: string,
    sourceId: string,
  ): Promise<PushInboxDocumentState | null>;
}

/** The source-document id an inbox row's event targets (unqualified). */
export function pushRowSourceId(row: Pick<PushInboxRow, "event">): string {
  return row.event.type === "upsert" ? row.event.document.sourceId : row.event.sourceId;
}

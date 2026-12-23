// Per-document sync-outcome domain model + the `DocumentStatusStore` port
// (docs/specs/spec-manage-confluence-index.md Decision 2;
// docs/plans/plan-manage-confluence-index.md WP2 — schema in that plan's
// "connector_document_status" section, reproduced in
// adapters/postgres/migrations/0008_create_connector_document_status.sql).
// Owned by `connectors/runtime/domain` per architecture rule 3 — a later
// adapters/postgres/ stage implements this port against the real table;
// this file declares the port and its plain-data shapes only, no Postgres.
//
// `sourceId` on every shape below is the INSTANCE-QUALIFIED id
// (`qualifySourceId`, instance-identity.ts) — the same identity
// `documents.source_id` (indexing-owned) upserts on, per Decision 2's own
// text ("the same identity `documents` upserts on"). A bare, unqualified
// sourceId here would silently break `GetConfluencePageReport`'s later
// merge-by-sourceId step (docs/plans/plan-manage-confluence-index.md WP3),
// since it would no longer match the row `indexing/` actually wrote for
// the same document.
//
// Written on EVERY delivery attempt `connectors/runtime/app/sync-
// container.ts` makes for a document, success or failure — but gated to
// `source === "confluence"` at that one call site (plan Assumption A2);
// this port itself stays source-agnostic (no Confluence-specific field or
// naming) so a later source adopting the same tracking needs no interface
// change, only a call-site gate change.

/** One row as persisted (or about to be persisted) in
 *  `connector_document_status`. `lastError` here is the RAW, unsanitized
 *  value — sanitization (`sanitizeLastError`) happens only at the
 *  `ListDocumentStatus` read boundary (app/list-document-status.ts), never
 *  in this domain model or the store itself. */
export interface DocumentStatusRow {
  readonly tenantId: string;
  readonly source: string;
  readonly sourceId: string;
  /** Most recent container that attempted this document — display-only,
   *  not identity-bearing (the primary key omits it on purpose; see this
   *  file's header comment / Decision 2). */
  readonly containerKey: string;
  /** The page's own Confluence space key, from the page payload itself —
   *  populated independently of `containerKey`, so it stays correct even
   *  for a page surfaced only by a `page_subtree` container (whose
   *  `containerKey` holds a root page id, not a space key). Nullable
   *  (Assumption A1) — a deliberately generic table shape, not a
   *  Confluence-only guarantee. */
  readonly spaceKey: string | null;
  /** The page's title as of the most recent attempt, refreshed on every
   *  attempt (not just successful ones) — a page whose most recent attempt
   *  failed still shows its last-known title. Nullable (Assumption A1):
   *  `SourceDocument.title` is itself `string | null` (spi.ts). */
  readonly title: string | null;
  /** ISO-8601. Set on every attempt, success or failure. */
  readonly lastAttemptedAt: string;
  /** ISO-8601, or `null` if this document has never succeeded. Left
   *  UNTOUCHED by a subsequent failed attempt — only a success ever moves
   *  this forward (R8's "most recent attempt succeeded" state must never
   *  be inferred from a stale success alongside a newer failure). */
  readonly lastSuccessAt: string | null;
  /** Raw, unsanitized. `null` on a successful attempt (a success always
   *  clears this — R8's own requirement that a successful-latest-attempt
   *  row never surfaces a stale earlier error). */
  readonly lastError: string | null;
}

/** The shape callers construct to record one delivery attempt. `attemptedAt`
 *  is an ISO-8601 string (architecture rule 10 — only plain data crosses a
 *  port) — callers pass `this.deps.clock.now().toISOString()`, never a bare
 *  `Date`, mirroring every other timestamp field that crosses a
 *  connectors/runtime port (`SyncStateWrite`'s `lastIncrementalAt` etc.). */
export interface RecordDocumentStatusAttemptInput {
  readonly tenantId: string;
  readonly source: string;
  readonly sourceId: string;
  readonly containerKey: string;
  readonly spaceKey: string | null;
  readonly title: string | null;
  readonly attemptedAt: string;
  readonly success: boolean;
  /** The caught error's message on a failed attempt; ignored (treated as
   *  `null`) when `success` is `true` — the store itself always clears
   *  `last_error` to `NULL` on a successful attempt, regardless of what a
   *  caller happens to pass here, so a caller cannot accidentally leave a
   *  stale error alongside a success by passing a non-null `error`. */
  readonly error: string | null;
}

/** `filter.search` matches against `title` OR `spaceKey` (both denormalized
 *  onto this table per Decision 2, so this filter resolves entirely within
 *  this one port — no cross-module search). `filter.needsAttentionOnly`
 *  matches a row that has never succeeded OR whose most recent attempt was
 *  a failure (`lastSuccessAt IS NULL OR lastSuccessAt < lastAttemptedAt`) —
 *  deliberately NOT a `lastError IS NOT NULL` check (Decision 3): a
 *  cleared-then-re-failed row must still count as needing attention, and a
 *  predicate resting on `lastError` alone would be fragile against that
 *  case. */
export interface DocumentStatusFilter {
  readonly needsAttentionOnly?: boolean;
  readonly search?: string;
}

export interface ListDocumentStatusOpts {
  readonly cursor?: string;
  readonly limit: number;
  readonly filter?: DocumentStatusFilter;
}

export interface DocumentStatusPage {
  readonly rows: readonly DocumentStatusRow[];
  readonly nextCursor?: string;
}

/**
 * Port owned by `connectors/runtime/domain` (rule 3). A later
 * `adapters/postgres/` stage implements this against the real
 * `connector_document_status` table, running the same resolve-then-acquire
 * sequence (`TenantResolver` -> pool -> `SET LOCAL app.tenant_id`) every
 * other Postgres adapter in this package already uses.
 */
export interface DocumentStatusStore {
  /** Full upsert on `(tenantId, source, sourceId)` — on success,
   *  `lastAttemptedAt`/`lastSuccessAt` are set identically and `lastError`
   *  is cleared to `null`; on failure, only `lastAttemptedAt` advances,
   *  `lastSuccessAt` is left untouched, and `lastError` is set to
   *  `input.error`. Never throws for a not-yet-existing row — this is an
   *  `INSERT ... ON CONFLICT DO UPDATE`, not a patch against an assumed
   *  prior row. */
  recordAttempt(input: RecordDocumentStatusAttemptInput): Promise<void>;

  /** Every row for one `(tenantId, source)`, cursor-paginated via
   *  `@knowhow/cursor-codec`'s composite `(lastAttemptedAt, sourceId)`
   *  keyset, newest-attempt-first — mirrors `pg-conflict-admin.ts`'s
   *  `listConflicts`/`pg-usage-query.ts`'s `listEntries` exact convention.
   *  `opts.filter` is applied server-side against the FULL tenant/source
   *  dataset before pagination, never only the current page. */
  listByTenant(tenantId: string, source: string, opts: ListDocumentStatusOpts): Promise<DocumentStatusPage>;

  /** Clears a prior failure after a later success, WITHOUT inserting: touches only an existing row
   *  whose `lastError` is set (a plain UPDATE, never an upsert), so a source that tracks failures
   *  only (every non-Confluence source) writes nothing per ordinary success. No-op otherwise. */
  // eslint-disable-next-line no-unused-vars -- parameter name in a type signature, not a variable
  recordSuccessIfFailing(input: { tenantId: string; source: string; sourceId: string; attemptedAt: string }): Promise<void>;

  /** Documents of ONE container whose latest attempt failed (the same "needs attention" predicate
   *  as `filter.needsAttentionOnly`), newest attempt first, capped at `limit`; `total` counts them
   *  all. Scoped by the `{connectorInstance}:` source-id prefix plus `containerKey`. */
  /* eslint-disable no-unused-vars -- parameter names in a type signature, not variables */
  listFailingByContainer(
    tenantId: string,
    connectorInstance: string,
    containerKey: string,
    limit: number,
  ): Promise<{ readonly rows: readonly DocumentStatusRow[]; readonly total: number }>;
  /* eslint-enable no-unused-vars */
}

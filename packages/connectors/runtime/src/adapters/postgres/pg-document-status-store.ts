// Postgres-backed `DocumentStatusStore` implementation (architecture rule 3
// — domain defines `DocumentStatusStore`, this adapter package provides
// `PgDocumentStatusStore`). Same (pools, tenantResolver) constructor shape
// and the same `withTenantScopedConnection` resolve-then-acquire helper
// every other Postgres adapter in this package already uses
// (`pg-sync-state-store.ts`'s own header comment names the convention).
//
// `recordAttempt` is a plain `INSERT ... ON CONFLICT (tenant_id, source,
// source_id) DO UPDATE` — the real regression this shape must get right
// (docs/plans/plan-manage-confluence-index.md WP2's Testing section): a
// later FAILED attempt must never null out an earlier `last_success_at`.
// `EXCLUDED.last_success_at` is NULL on a failure (the caller never sets it
// — see `toWriteParams` below), so a naive `SET last_success_at =
// EXCLUDED.last_success_at` would silently erase a real prior success the
// moment the next attempt fails. Instead this uses `COALESCE(EXCLUDED.
// last_success_at, connector_document_status.last_success_at)` — take the
// new value if this attempt supplied one (success), otherwise keep
// whatever was already there.
//
// `listByTenant`'s cursor is `@knowhow/cursor-codec`'s composite
// `(lastAttemptedAt, sourceId)` keyset — `pg-usage-query.ts:100,112-114`'s
// exact usage shape, this module's first use of that shared codec.
// `sourceId` (not a UUID here — Confluence source ids are instance-
// qualified opaque strings, e.g. "acme-confluence:12345") is unique within
// one `(tenant, source)`, which is exactly the scope `listByTenant` queries
// — no extra uniqueness check needed on decode, unlike the UUID-`id`
// cursors elsewhere in this codebase.

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type {
  DocumentStatusPage,
  DocumentStatusRow,
  DocumentStatusStore,
  ListDocumentStatusOpts,
  RecordDocumentStatusAttemptInput,
} from "../../domain/document-status.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

/** Thrown when `ListDocumentStatusOpts.cursor` fails to decode as a
 *  well-formed `(lastAttemptedAt, sourceId)` composite cursor — a
 *  client-input error, mapped to a `400` by the HTTP layer
 *  (accounts/adapters/http), same convention as `MalformedCursorError`
 *  (llm-usage) / `MalformedConflictCursorError` (indexing). */
export class MalformedDocumentStatusCursorError extends Error {
  constructor(readonly cursor: string) {
    super(`malformed DocumentStatusStore.listByTenant cursor: ${JSON.stringify(cursor)}`);
    this.name = "MalformedDocumentStatusCursorError";
  }
}

interface DocumentStatusCursor {
  lastAttemptedAt: string;
  sourceId: string;
}

function encodeDocumentStatusCursor(lastAttemptedAt: string, sourceId: string): string {
  return encodeCompositeCursor("lastAttemptedAt", lastAttemptedAt, sourceId);
}

function decodeDocumentStatusCursor(cursor: string): DocumentStatusCursor {
  try {
    const { sortKey, id } = decodeCompositeCursor("lastAttemptedAt", cursor);
    return { lastAttemptedAt: sortKey, sourceId: id };
  } catch (err) {
    if (err instanceof MalformedCompositeCursorError) {
      throw new MalformedDocumentStatusCursorError(cursor);
    }
    throw err;
  }
}

interface DocumentStatusListRow {
  source_id: string;
  container_key: string;
  space_key: string | null;
  title: string | null;
  // Both timestamps are selected via `to_char(... 'US')`, not the bare
  // column — node-postgres's default timestamptz parser produces a JS
  // `Date` (millisecond resolution), which would truncate the microsecond
  // precision both (a) this keyset cursor's `< (last_attempted_at,
  // source_id)` boundary comparison depends on, and (b) the admin UI's
  // `lastSuccessAt < lastAttemptedAt` string comparison
  // (confluence-page-status.ts) needs — mixing millisecond- and
  // microsecond-precision strings there would make that lexicographic
  // comparison unsound (mirrors `pg-usage-query.ts`'s/`pg-conflict-
  // admin.ts`'s same fix).
  last_attempted_at: string;
  last_success_at: string | null;
  last_error: string | null;
}

function toDocumentStatusRow(tenantId: string, source: string, row: DocumentStatusListRow): DocumentStatusRow {
  return {
    tenantId,
    source,
    sourceId: row.source_id,
    containerKey: row.container_key,
    spaceKey: row.space_key,
    title: row.title,
    lastAttemptedAt: row.last_attempted_at,
    lastSuccessAt: row.last_success_at,
    lastError: row.last_error,
  };
}

const UPSERT_DOCUMENT_STATUS_SQL = `
  INSERT INTO connector_document_status (
    tenant_id, source, source_id, container_key, space_key, title,
    last_attempted_at, last_success_at, last_error
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  ON CONFLICT (tenant_id, source, source_id)
  DO UPDATE SET
    container_key     = EXCLUDED.container_key,
    space_key         = EXCLUDED.space_key,
    title             = EXCLUDED.title,
    last_attempted_at = EXCLUDED.last_attempted_at,
    -- Never regress a real prior success: a failure's write carries
    -- last_success_at = NULL (see toWriteParams below), so take the new
    -- value only when THIS attempt actually supplied one.
    last_success_at   = COALESCE(EXCLUDED.last_success_at, connector_document_status.last_success_at),
    last_error        = EXCLUDED.last_error
`;

const LIST_DOCUMENT_STATUS_SQL = `
  SELECT
    source_id, container_key, space_key, title,
    to_char(last_attempted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_attempted_at,
    CASE WHEN last_success_at IS NULL THEN NULL
      ELSE to_char(last_success_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS last_success_at,
    last_error
  FROM connector_document_status
  WHERE tenant_id = $1 AND source = $2
    AND ($3::text IS NULL OR title ILIKE $3 OR space_key ILIKE $3)
    AND ($4::boolean IS NOT TRUE OR last_success_at IS NULL OR last_success_at < last_attempted_at)
    AND ($5::timestamptz IS NULL OR (last_attempted_at, source_id) < ($5::timestamptz, $6::text))
  ORDER BY last_attempted_at DESC, source_id DESC
  LIMIT $7
`;

const CLEAR_FAILURE_SQL = `
  UPDATE connector_document_status
  SET last_attempted_at = $4, last_success_at = $4, last_error = NULL
  WHERE tenant_id = $1 AND source = $2 AND source_id = $3 AND last_error IS NOT NULL
`;

const FAILING_WHERE_SQL = `
  tenant_id = $1 AND starts_with(source_id, $2) AND container_key = $3
  AND (last_success_at IS NULL OR last_success_at < last_attempted_at)
`;

// `count(*) OVER ()` keeps the total and the page in one snapshot (two statements could disagree
// under a concurrent sync).
const LIST_FAILING_SQL = `
  SELECT
    count(*) OVER ()::int AS total,
    source, source_id, container_key, space_key, title,
    to_char(last_attempted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_attempted_at,
    CASE WHEN last_success_at IS NULL THEN NULL
      ELSE to_char(last_success_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS last_success_at,
    last_error
  FROM connector_document_status
  WHERE ${FAILING_WHERE_SQL}
  ORDER BY last_attempted_at DESC, source_id DESC
  LIMIT $4
`;

function toWriteParams(input: RecordDocumentStatusAttemptInput): unknown[] {
  return [
    input.tenantId,
    input.source,
    input.sourceId,
    input.containerKey,
    input.spaceKey,
    input.title,
    input.attemptedAt,
    // Only a successful attempt ever supplies last_success_at; a failure
    // writes NULL here so the ON CONFLICT clause's COALESCE (above) leaves
    // whatever prior success timestamp already existed untouched.
    input.success ? input.attemptedAt : null,
    // The store itself clears last_error on success regardless of what a
    // caller happens to pass — R8's "most recent attempt succeeded" state
    // must never surface a stale error from an earlier failure.
    input.success ? null : input.error,
  ];
}

export class PgDocumentStatusStore implements DocumentStatusStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async recordAttempt(input: RecordDocumentStatusAttemptInput): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(UPSERT_DOCUMENT_STATUS_SQL, toWriteParams(input));
    });
  }

  async recordSuccessIfFailing(input: { tenantId: string; source: string; sourceId: string; attemptedAt: string }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      await client.query(CLEAR_FAILURE_SQL, [input.tenantId, input.source, input.sourceId, input.attemptedAt]);
    });
  }

  async listFailingByContainer(tenantId: string, connectorInstance: string, containerKey: string, limit: number) {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const prefix = `${connectorInstance}:`;
      const { rows } = await client.query<DocumentStatusListRow & { source: string; total: number }>(LIST_FAILING_SQL, [tenantId, prefix, containerKey, limit]);
      return {
        rows: rows.map((row) => toDocumentStatusRow(tenantId, row.source, row)),
        total: rows[0]?.total ?? 0,
      };
    });
  }

  async listByTenant(tenantId: string, source: string, opts: ListDocumentStatusOpts): Promise<DocumentStatusPage> {
    // Decoded before acquiring a connection (mirrors pg-usage-query.ts's
    // listEntries / pg-conflict-admin.ts's listConflicts) — a malformed
    // cursor is a pure client-input error and should fail without paying
    // for a pool checkout + BEGIN/SET LOCAL + ROLLBACK first.
    const cursor = opts.cursor ? decodeDocumentStatusCursor(opts.cursor) : null;
    // Escape ILIKE's own metacharacters (`%`, `_`, and the escape character
    // itself) in the user-supplied term first, so e.g. a space key literally
    // containing "_" is matched as text, not as a single-character wildcard.
    const searchPattern = opts.filter?.search ? `%${opts.filter.search.replace(/[\\%_]/g, "\\$&")}%` : null;

    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<DocumentStatusListRow>(LIST_DOCUMENT_STATUS_SQL, [
        tenantId,
        source,
        searchPattern,
        opts.filter?.needsAttentionOnly ?? false,
        cursor?.lastAttemptedAt ?? null,
        cursor?.sourceId ?? null,
        opts.limit + 1,
      ]);

      const hasMore = rows.length > opts.limit;
      const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;

      const result: { rows: DocumentStatusRow[]; nextCursor?: string } = {
        rows: pageRows.map((row) => toDocumentStatusRow(tenantId, source, row)),
      };
      if (hasMore) {
        const last = pageRows[pageRows.length - 1]!;
        result.nextCursor = encodeDocumentStatusCursor(last.last_attempted_at, last.source_id);
      }
      return result;
    });
  }
}

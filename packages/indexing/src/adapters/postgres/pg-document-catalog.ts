/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-unnecessary-type-assertion, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `DocumentCatalog` (spec-agent-notes.md D7): count / exists / keyset list over `documents`
// for one (tenant, source). Single-statement queries, backed by migration 0026's two indexes.

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type {
  DocumentCatalog,
  DocumentCatalogContent,
  DocumentCatalogEntry,
  DocumentCatalogExpiredRequest,
  DocumentCatalogListRequest,
  ExpiredDocument,
} from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";
import { viewerFilterSql } from "./viewer-filter.js";

const CURSOR_KEY = "updatedAt";
const EXPIRED_CURSOR_KEY = "expiresAt";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raised for a cursor this adapter did not mint (a client input error, not a server fault). */
export class MalformedDocumentCatalogCursorError extends Error {
  constructor() {
    super("malformed document catalog cursor");
    this.name = "MalformedDocumentCatalogCursorError";
  }
}

// `$3` is a LIKE pattern already escaped by `likePrefix`; NULL means no prefix filter.
// Every member-facing read takes the viewer (spec-shared-memory.md R5); the one writer-side count is COUNT_ALL below.
export const COUNT_DOCUMENTS_SQL = `
  SELECT count(*)::text AS n FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2 AND ($3::text IS NULL OR d.source_id LIKE $3::text)
    AND ${viewerFilterSql("d", "$4")}
`;

// Writer side ONLY (tenant cap, note-count gauge): counts private rows too, so it is never reachable from a member read.
export const COUNT_ALL_DOCUMENTS_SQL = `
  SELECT count(*)::text AS n FROM documents
  WHERE tenant_id = $1 AND source = $2 AND ($3::text IS NULL OR source_id LIKE $3::text)
`;

// Writer side ONLY (expiry sweep): no viewer, private rows included, no body column. expires_at is cast to text to keep
// microsecond precision in the cursor; $3 is the sweep clock, $4/$5 the cursor's (expires_at, id), both NULL on page one.
// The `expires_at IS NOT NULL` term is the partial index's predicate, not a viewer predicate.
export const LIST_EXPIRED_DOCUMENTS_SQL = `
  SELECT d.id, d.source_id, d.visibility, d.expires_at::text AS expires_at
  FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.expires_at IS NOT NULL AND d.expires_at <= $3::timestamptz
    AND ($4::timestamptz IS NULL OR (d.expires_at, d.id) > ($4::timestamptz, $5::uuid))
  ORDER BY d.expires_at ASC, d.id ASC
  LIMIT $6
`;

export const DOCUMENT_EXISTS_SQL = `
  SELECT 1 FROM documents d WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3 AND ${viewerFilterSql("d", "$4")} LIMIT 1
`;

export const FIND_DOCUMENT_SQL = `
  SELECT d.source_id, d.title, d.visibility, d.updated_at::text AS updated_at, d.expires_at::text AS expires_at FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3 AND ${viewerFilterSql("d", "$4")} LIMIT 1
`;

export const FIND_DOCUMENT_CONTENT_SQL = `
  SELECT d.title, d.content, d.visibility, d.expires_at::text AS expires_at FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3 AND ${viewerFilterSql("d", "$4")} LIMIT 1
`;

// updated_at is cast to text so the cursor keeps Postgres' microsecond precision (a JS Date would truncate to ms
// and skip or repeat rows sharing a millisecond). $4/$5 are the cursor's (updated_at, id), both NULL on page one.
const listSql = (order: "newest" | "oldest"): string => {
  const [dir, cmp] = order === "newest" ? ["DESC", "<"] : ["ASC", ">"];
  return `
  SELECT d.id, d.source_id, d.title, d.visibility, d.updated_at::text AS updated_at
  FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2
    AND ($3::text IS NULL OR d.source_id LIKE $3::text)
    AND ($4::timestamptz IS NULL OR (d.updated_at, d.id) ${cmp} ($4::timestamptz, $5::uuid))
    AND ${viewerFilterSql("d", "$7")}
  ORDER BY d.updated_at ${dir}, d.id ${dir}
  LIMIT $6
`;
};
export const LIST_DOCUMENTS_NEWEST_SQL = listSql("newest");
export const LIST_DOCUMENTS_OLDEST_SQL = listSql("oldest");

/** Literal prefix -> anchored LIKE pattern (escapes `\`, `%`, `_`). */
export function likePrefix(prefix: string | undefined): string | null {
  return prefix === undefined ? null : `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
}

interface ListRow {
  id: string;
  source_id: string;
  title: string | null;
  visibility: "private" | "org";
  updated_at: string;
}

export class PgDocumentCatalog implements DocumentCatalog {
  constructor(
    private readonly pools: TenantPoolMap,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly tenantResolver: TenantResolver,
  ) {}

  async count(tenantId: string, source: string, viewer: string | null, authorPrefix?: string): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ n: string }>(COUNT_DOCUMENTS_SQL, [tenantId, source, likePrefix(authorPrefix), viewer]);
      return Number(rows[0]!.n);
    });
  }

  async countAll(tenantId: string, source: string, authorPrefix?: string): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ n: string }>(COUNT_ALL_DOCUMENTS_SQL, [tenantId, source, likePrefix(authorPrefix)]);
      return Number(rows[0]!.n);
    });
  }

  async exists(tenantId: string, source: string, sourceId: string, viewer: string | null): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query(DOCUMENT_EXISTS_SQL, [tenantId, source, sourceId, viewer]);
      return rows.length > 0;
    });
  }

  async find(tenantId: string, source: string, sourceId: string, viewer: string | null): Promise<DocumentCatalogEntry | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<Omit<ListRow, "id"> & { expires_at: string | null }>(FIND_DOCUMENT_SQL, [tenantId, source, sourceId, viewer]);
      const r = rows[0];
      return r
        ? { sourceId: r.source_id, title: r.title, visibility: r.visibility, updatedAt: new Date(r.updated_at).toISOString(), ...(typeof r.expires_at === "string" && { expiresAt: new Date(r.expires_at).toISOString() }) }
        : null;
    });
  }

  async findContent(tenantId: string, source: string, sourceId: string, viewer: string | null): Promise<DocumentCatalogContent | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<Omit<DocumentCatalogContent, "expiresAt"> & { expires_at: string | null }>(FIND_DOCUMENT_CONTENT_SQL, [tenantId, source, sourceId, viewer]);
      const r = rows[0];
      return r ? { title: r.title, content: r.content, visibility: r.visibility, ...(typeof r.expires_at === "string" && { expiresAt: new Date(r.expires_at).toISOString() }) } : null;
    });
  }

  async listExpired(tenantId: string, source: string, req: DocumentCatalogExpiredRequest): Promise<{ items: ExpiredDocument[]; nextCursor?: string }> {
    let cursor: { sortKey: string; id: string } | null = null;
    if (req.cursor !== undefined) {
      try {
        cursor = decodeCompositeCursor(EXPIRED_CURSOR_KEY, req.cursor, (id) => UUID.test(id));
      } catch (e) {
        if (e instanceof MalformedCompositeCursorError) throw new MalformedDocumentCatalogCursorError();
        throw e;
      }
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ id: string; source_id: string; visibility: "private" | "org"; expires_at: string }>(
        LIST_EXPIRED_DOCUMENTS_SQL,
        [tenantId, source, req.now, cursor?.sortKey ?? null, cursor?.id ?? null, req.limit + 1],
      );
      const hasMore = rows.length > req.limit;
      const page = hasMore ? rows.slice(0, req.limit) : rows;
      const items = page.map((r) => ({ sourceId: r.source_id, visibility: r.visibility, expiresAt: new Date(r.expires_at).toISOString() }));
      const last = page[page.length - 1];
      return hasMore && last ? { items, nextCursor: encodeCompositeCursor(EXPIRED_CURSOR_KEY, last.expires_at, last.id) } : { items };
    });
  }

  async list(
    tenantId: string,
    source: string,
    req: DocumentCatalogListRequest,
  ): Promise<{ items: DocumentCatalogEntry[]; nextCursor?: string }> {
    let cursor: { sortKey: string; id: string } | null = null;
    if (req.cursor !== undefined) {
      try {
        cursor = decodeCompositeCursor(CURSOR_KEY, req.cursor, (id) => UUID.test(id));
      } catch (e) {
        if (e instanceof MalformedCompositeCursorError) throw new MalformedDocumentCatalogCursorError();
        throw e;
      }
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ListRow>(req.order === "newest" ? LIST_DOCUMENTS_NEWEST_SQL : LIST_DOCUMENTS_OLDEST_SQL, [
        tenantId,
        source,
        likePrefix(req.authorPrefix),
        cursor?.sortKey ?? null,
        cursor?.id ?? null,
        req.limit + 1,
        req.viewer,
      ]);
      const hasMore = rows.length > req.limit;
      const page = hasMore ? rows.slice(0, req.limit) : rows;
      const items = page.map((r) => ({ sourceId: r.source_id, title: r.title, visibility: r.visibility, updatedAt: new Date(r.updated_at).toISOString() }));
      const last = page[page.length - 1];
      return hasMore && last ? { items, nextCursor: encodeCompositeCursor(CURSOR_KEY, last.updated_at, last.id) } : { items };
    });
  }
}

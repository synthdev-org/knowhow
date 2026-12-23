/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-unnecessary-type-assertion, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `DocumentCatalog` (spec-agent-notes.md D7): count / exists / keyset list over `documents`
// for one (tenant, source). Single-statement queries, backed by migration 0026's two indexes.

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type { DocumentCatalog, DocumentCatalogEntry, DocumentCatalogListRequest } from "../../domain/ports.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const CURSOR_KEY = "updatedAt";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raised for a cursor this adapter did not mint (a client input error, not a server fault). */
export class MalformedDocumentCatalogCursorError extends Error {
  constructor() {
    super("malformed document catalog cursor");
    this.name = "MalformedDocumentCatalogCursorError";
  }
}

// `$3` is a LIKE pattern already escaped by `likePrefix`; NULL means no prefix filter.
export const COUNT_DOCUMENTS_SQL = `
  SELECT count(*)::text AS n FROM documents
  WHERE tenant_id = $1 AND source = $2 AND ($3::text IS NULL OR source_id LIKE $3::text)
`;

export const DOCUMENT_EXISTS_SQL = `
  SELECT 1 FROM documents WHERE tenant_id = $1 AND source = $2 AND source_id = $3 LIMIT 1
`;

export const FIND_DOCUMENT_SQL = `
  SELECT source_id, title, updated_at::text AS updated_at FROM documents
  WHERE tenant_id = $1 AND source = $2 AND source_id = $3 LIMIT 1
`;

// updated_at is cast to text so the cursor keeps Postgres' microsecond precision (a JS Date would truncate to ms
// and skip or repeat rows sharing a millisecond). $4/$5 are the cursor's (updated_at, id), both NULL on page one.
const listSql = (order: "newest" | "oldest"): string => {
  const [dir, cmp] = order === "newest" ? ["DESC", "<"] : ["ASC", ">"];
  return `
  SELECT id, source_id, title, updated_at::text AS updated_at
  FROM documents
  WHERE tenant_id = $1 AND source = $2
    AND ($3::text IS NULL OR source_id LIKE $3::text)
    AND ($4::timestamptz IS NULL OR (updated_at, id) ${cmp} ($4::timestamptz, $5::uuid))
  ORDER BY updated_at ${dir}, id ${dir}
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
  updated_at: string;
}

export class PgDocumentCatalog implements DocumentCatalog {
  constructor(
    private readonly pools: TenantPoolMap,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly tenantResolver: TenantResolver,
  ) {}

  async count(tenantId: string, source: string, authorPrefix?: string): Promise<number> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ n: string }>(COUNT_DOCUMENTS_SQL, [tenantId, source, likePrefix(authorPrefix)]);
      return Number(rows[0]!.n);
    });
  }

  async exists(tenantId: string, source: string, sourceId: string): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query(DOCUMENT_EXISTS_SQL, [tenantId, source, sourceId]);
      return rows.length > 0;
    });
  }

  async find(tenantId: string, source: string, sourceId: string): Promise<DocumentCatalogEntry | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<Omit<ListRow, "id">>(FIND_DOCUMENT_SQL, [tenantId, source, sourceId]);
      const r = rows[0];
      return r ? { sourceId: r.source_id, title: r.title, updatedAt: new Date(r.updated_at).toISOString() } : null;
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
      ]);
      const hasMore = rows.length > req.limit;
      const page = hasMore ? rows.slice(0, req.limit) : rows;
      const items = page.map((r) => ({ sourceId: r.source_id, title: r.title, updatedAt: new Date(r.updated_at).toISOString() }));
      const last = page[page.length - 1];
      return hasMore && last ? { items, nextCursor: encodeCompositeCursor(CURSOR_KEY, last.updated_at, last.id) } : { items };
    });
  }
}

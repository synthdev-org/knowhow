// Postgres writer-side corpus reader for the observations job (plan-agent-memory.md Phase 5, P5-D4/D5; class W).
// No viewer: the job has no principal. Private rows ARE returned (with their stored owner_subject) and so is the body,
// which is why this is never member-facing and is registered W in read-surfaces.ts.

import { decodeCompositeCursor, encodeCompositeCursor, MalformedCompositeCursorError } from "@knowhow/cursor-codec";
import type { TenantResolver } from "@knowhow/tenancy";

import type { BeliefDocumentLookup, NoteCorpusEntry, NoteCorpusReader } from "../../domain/ports.js";
import { MalformedDocumentCatalogCursorError } from "./pg-document-catalog.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

const CURSOR_KEY = "updatedAt";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BELIEF_SOURCE = "agent-beliefs";

// Writer side ONLY (observations job): tenant+source scoped, expired rows INCLUDED (the job drops them as `expired` evidence), no viewer predicate. updated_at is cast
// to text to keep microseconds in the cursor; $3/$4 are the cursor's (updated_at, id), both NULL on page one.
export const LIST_NOTE_CORPUS_SQL = `
  SELECT d.id, d.source_id, d.title, d.content, d.visibility, d.owner_subject, d.expires_at::text AS expires_at, d.updated_at::text AS updated_at
  FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2
    AND ($3::timestamptz IS NULL OR (d.updated_at, d.id) > ($3::timestamptz, $4::uuid))
  ORDER BY d.updated_at ASC, d.id ASC
  LIMIT $5
`;

interface CorpusRow {
  id: string;
  source_id: string;
  title: string | null;
  content: string;
  visibility: "private" | "org";
  owner_subject: string | null;
  expires_at: string | null;
  updated_at: string;
}

export class PgNoteCorpusReader implements NoteCorpusReader, BeliefDocumentLookup {
  constructor(
    private readonly pools: TenantPoolMap,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (TS parameter property); repo typecheck is authoritative
    private readonly tenantResolver: TenantResolver,
  ) {}

  async listCorpus(tenantId: string, source: string, req: { limit: number; cursor?: string }): Promise<{ items: NoteCorpusEntry[]; nextCursor?: string }> {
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
      const { rows } = await client.query<CorpusRow>(LIST_NOTE_CORPUS_SQL, [tenantId, source, cursor?.sortKey ?? null, cursor?.id ?? null, req.limit + 1]);
      const hasMore = rows.length > req.limit;
      const page = hasMore ? rows.slice(0, req.limit) : rows;
      const items = page.map((r) => ({
        sourceId: r.source_id,
        title: r.title,
        content: r.content,
        visibility: r.visibility,
        ownerSubject: r.owner_subject,
        ...(typeof r.expires_at === "string" && { expiresAt: new Date(r.expires_at).toISOString() }),
        updatedAt: new Date(r.updated_at).toISOString(),
      }));
      const last = page[page.length - 1];
      return hasMore && last ? { items, nextCursor: encodeCompositeCursor(CURSOR_KEY, last.updated_at, last.id) } : { items };
    });
  }

  // Beliefs never expire, so the corpus query lists them all.
  listBeliefs(tenantId: string, req: { limit: number; cursor?: string }): Promise<{ items: NoteCorpusEntry[]; nextCursor?: string }> {
    return this.listCorpus(tenantId, BELIEF_SOURCE, req);
  }
}

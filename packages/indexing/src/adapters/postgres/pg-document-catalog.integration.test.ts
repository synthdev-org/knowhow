// Integration suite for PgDocumentCatalog + the agent-notes indexing seams (docs/plans/plan-agent-notes.md Phase 1)
// against real Postgres (rule-testing rule 7; guarded by tools/assert-safe-test-postgres.ts). Proves only what needs a
// database: catalog counts/exists/keyset list, both migration-0026 index plans, R20c (deleted note leaves no chunk or
// embedding rows), A19 (hybrid keyword arm finds an `agent-notes:<uuid>/<key>` ref) and that notes never reach
// ReconciliationSource. Requires: docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocumentWrite } from "../../domain/dtos.js";
import type { GraphStore } from "../../domain/ports.js";
import { COUNT_DOCUMENTS_SQL, LIST_DOCUMENTS_NEWEST_SQL, likePrefix, PgDocumentCatalog } from "./pg-document-catalog.js";
import { PgDocumentStore } from "./pg-document-store.js";
import { PgHitSourceLookup } from "./pg-hit-source-lookup.js";
import { PgIndexQuery } from "./pg-index-query.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgReconciliationSource } from "./pg-reconciliation-source.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = readdirSync(path.join(CURRENT_DIR, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => path.join(CURRENT_DIR, "migrations", f));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SOURCE = "agent-notes";

const poisonedGraphStore = (): GraphStore => ({
  upsertEntities: () => { throw new Error("unused"); },
  detectCommunities: () => { throw new Error("unused"); },
  traverse: () => { throw new Error("unused"); },
});

function doc(sourceID: string, content: string, over: Partial<DocumentWrite> = {}, chunkId = randomUUID()): DocumentWrite {
  return {
    source: SOURCE,
    sourceID,
    sourceUrl: null,
    title: `title ${sourceID}`,
    content,
    metadata: {},
    llmEnrichment: false,
    chunks: [
      {
        id: chunkId,
        content,
        chunkIndex: 0,
        tokenCount: 1,
        metadata: {},
        embedding: Array.from({ length: 384 }, (_, i) => (i % 7) / 1000),
        embeddingModel: "test-model",
        factContext: {
          scopes: ["note:_"],
          scopeSource: "inherited",
          assertedAt: "2026-01-01T00:00:00Z",
          trustTier: 3,
          sensitivity: "public",
          epistemicStatus: "stated",
          components: [],
        },
        propositions: [],
      },
    ],
    ...over,
  };
}

describe("indexing/adapters/postgres - PgDocumentCatalog and agent-notes seams against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const resolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
  const store = new PgDocumentStore(pools, resolver);
  const catalog = new PgDocumentCatalog(pools, resolver);
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const authorA = randomUUID();
  const authorB = randomUUID();

  async function drop(): Promise<void> {
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await drop();
    for (const m of MIGRATIONS) await setupClient.query(readFileSync(m, "utf-8"));
    // 30 notes for author A, 5 for B, 5 for another tenant, plus 400 filler docs of another source so a seq scan is not free.
    for (let i = 0; i < 30; i++) await store.writeDocument(tenant, doc(`${authorA}/k${String(i).padStart(2, "0")}`, `note a ${i}`));
    for (let i = 0; i < 5; i++) await store.writeDocument(tenant, doc(`${authorB}/k${i}`, `note b ${i}`));
    for (let i = 0; i < 5; i++) await store.writeDocument(otherTenant, doc(`${authorA}/o${i}`, `other tenant ${i}`));
    await setupClient.query(
      `INSERT INTO documents (tenant_id, source, source_id, content, metadata)
       SELECT $1, 'confluence', 'filler-' || g, 'x', '{}'::jsonb FROM generate_series(1, 400) g`,
      [tenant],
    );
    await setupClient.query("ANALYZE documents");
  }, 120_000);

  afterAll(async () => {
    await drop();
    await setupClient.end();
    await pool.end();
  });

  it("counts per source and per author prefix, tenant-isolated", async () => {
    await expect(catalog.count(tenant, SOURCE, null, [])).resolves.toBe(35);
    await expect(catalog.count(tenant, SOURCE, null, [], `${authorA}/`)).resolves.toBe(30);
    await expect(catalog.count(tenant, SOURCE, null, [], `${authorB}/`)).resolves.toBe(5);
    await expect(catalog.count(otherTenant, SOURCE, null, [], `${authorB}/`)).resolves.toBe(0);
  });

  it("find is an exact, tenant-scoped point read of title and update time", async () => {
    const found = await catalog.find(tenant, SOURCE, `${authorA}/k00`, null, []);
    expect(found?.sourceId).toBe(`${authorA}/k00`);
    expect(typeof found?.updatedAt).toBe("string");
    await expect(catalog.find(tenant, SOURCE, `${authorA}/k0`, null, [])).resolves.toBeNull();
    await expect(catalog.find(otherTenant, SOURCE, `${authorA}/k00`, null, [])).resolves.toBeNull();
  });

  it("exists is an exact point lookup", async () => {
    await expect(catalog.exists(tenant, SOURCE, `${authorA}/k00`, null, [])).resolves.toBe(true);
    await expect(catalog.exists(tenant, SOURCE, `${authorA}/k0`, null, [])).resolves.toBe(false);
    await expect(catalog.exists(otherTenant, SOURCE, `${authorA}/k00`, null, [])).resolves.toBe(false);
  });

  it("lists newest first across keyset pages with no repeat or gap", async () => {
    // Identical updated_at for every row of one author would hide a missing id tiebreak.
    await setupClient.query("UPDATE documents SET updated_at = '2026-01-01T00:00:00.123456Z' WHERE tenant_id = $1 AND source = $2 AND source_id LIKE $3", [tenant, SOURCE, `${authorA}/%`]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await catalog.list(tenant, SOURCE, { viewer: null, viewerGroups: [], authorPrefix: `${authorA}/`, order: "newest", limit: 7, cursor });
      seen.push(...page.items.map((i) => i.sourceId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    const oldest = await catalog.list(tenant, SOURCE, { viewer: null, viewerGroups: [], order: "oldest", limit: 1 });
    expect(oldest.items[0]!.sourceId.startsWith(authorA)).toBe(true);
    expect(oldest.items[0]!.updatedAt).toBe("2026-01-01T00:00:00.123Z");
  });

  it("uses the migration 0026 indexes for the author-prefix count and the newest-first list", async () => {
    // Planner choices on a small corpus are cost noise; with seq scans off the plan must name our index.
    await setupClient.query("SET enable_seqscan = off");
    try {
      const explain = async (sql: string, params: unknown[]) =>
        (await setupClient.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params)).rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(await explain(COUNT_DOCUMENTS_SQL, [tenant, SOURCE, likePrefix(`${authorA}/`), null, []])).toContain("idx_documents_tenant_source_sourceid_pattern");
      expect(await explain(LIST_DOCUMENTS_NEWEST_SQL, [tenant, SOURCE, null, null, null, 21, null, []])).toContain("idx_documents_tenant_source_updated");
    } finally {
      await setupClient.query("RESET enable_seqscan");
    }
  });

  it("R20c: deleting a note leaves zero chunk and embedding rows", async () => {
    const sourceID = `${authorB}/to-delete`;
    const chunkId = randomUUID();
    await store.writeDocument(tenant, doc(sourceID, "secret-ish body", {}, chunkId));
    await store.deleteDocument(tenant, SOURCE, sourceID);
    const count = async (sql: string) => Number((await setupClient.query<{ n: string }>(sql, [chunkId])).rows[0]!.n);
    expect(await count("SELECT count(*)::text AS n FROM chunks WHERE id = $1")).toBe(0);
    expect(await count("SELECT count(*)::text AS n FROM embeddings WHERE source_id = $1")).toBe(0);
    expect(await count("SELECT count(*)::text AS n FROM fact_context WHERE subject_id = $1")).toBe(0);
    await expect(catalog.exists(tenant, SOURCE, sourceID, null, [])).resolves.toBe(false);
  });

  it("R20c (P3-12): an expired private and an expired org note, once listed by the sweep query and deleted, leave zero chunk, embedding and fact_context rows and no listing", async () => {
    const t = randomUUID();
    const chunks = { p: randomUUID(), o: randomUUID() };
    await store.writeDocument(t, doc(`${authorA}/exp-private`, "expired private", { visibility: "private", ownerSubject: `user:${authorA}`, expiresAt: "2026-01-01T00:00:00Z" }, chunks.p));
    await store.writeDocument(t, doc(`${authorA}/exp-org`, "expired org", { visibility: "org", expiresAt: "2026-01-01T00:00:00Z" }, chunks.o));
    const due = await catalog.listExpired(t, SOURCE, { now: "2026-06-01T00:00:00Z", limit: 10 });
    expect(due.items.map((i) => i.sourceId).sort()).toEqual([`${authorA}/exp-org`, `${authorA}/exp-private`]);
    for (const i of due.items) await store.deleteDocument(t, SOURCE, i.sourceId);
    for (const id of Object.values(chunks)) {
      for (const sql of ["SELECT count(*)::text AS n FROM chunks WHERE id = $1", "SELECT count(*)::text AS n FROM embeddings WHERE source_id = $1", "SELECT count(*)::text AS n FROM fact_context WHERE subject_id = $1"]) {
        expect(Number((await setupClient.query<{ n: string }>(sql, [id])).rows[0]!.n)).toBe(0);
      }
    }
    await expect(catalog.listExpired(t, SOURCE, { now: "2026-06-01T00:00:00Z", limit: 10 })).resolves.toEqual({ items: [] });
    await expect(catalog.count(t, SOURCE, null, [])).resolves.toBe(0);
  });

  it("A19/R26: the hybrid keyword arm finds a chunk containing an agent-notes ref", async () => {
    const ref = `agent-notes:${authorA}/db-pool-size`;
    const chunkId = randomUUID();
    const far = doc(`${authorB}/disputer`, `Agent note\nDisputes: ${ref}\nThe pool size is wrong.`, {}, chunkId);
    far.chunks[0]!.embedding = Array.from({ length: 384 }, (_, i) => (i % 2 ? 1 : -1));
    await store.writeDocument(tenant, far);
    // Query vector equals every other note's vector, so the dense arm fills a small limit with them, never the target.
    const req = {
      tenantId: tenant,
      viewer: null, viewerGroups: [],
      vector: Array.from({ length: 384 }, (_, i) => (i % 7) / 1000),
      queryText: ref,
      sourceTypes: ["chunk" as const],
      accessLevel: "public" as const,
      asOf: "2026-06-01T00:00:00Z",
      includeSuperseded: false,
      includeExpired: false,
      limit: 5,
    };
    const dense = await new PgIndexQuery(pools, resolver, poisonedGraphStore(), true).searchCandidates(req);
    expect(dense.map((h) => h.ref.id)).not.toContain(chunkId);
    const hybrid = await new PgIndexQuery(pools, resolver, poisonedGraphStore(), true, { hybridRetrieval: true }).searchCandidates(req);
    expect(hybrid.map((h) => h.ref.id)).toContain(chunkId);
  });

  it("reconciliation guard: agent-notes facts never reach ReconciliationSource, other sources still do", async () => {
    const control = randomUUID();
    await store.writeDocument(tenant, doc("control", "control body", { source: "confluence", llmEnrichment: true }, control));
    const recon = new PgReconciliationSource(pools, resolver);
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await recon.listFactIds({ tenantId: tenant, limit: 20, cursor });
      ids.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const rows = await setupClient.query<{ id: string; source: string }>(
      "SELECT fc.id, d.source FROM fact_context fc JOIN chunks c ON c.id = fc.subject_id JOIN documents d ON d.id = c.document_id WHERE fc.tenant_id = $1 AND fc.subject_type = 'chunk'",
      [tenant],
    );
    const sourceOf = new Map(rows.rows.map((r) => [r.id, r.source]));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.map((id) => sourceOf.get(id))).not.toContain(SOURCE);
    expect(ids.map((id) => sourceOf.get(id))).toContain("confluence");
  });

  it("R20d: PgHitSourceLookup maps chunk ids to their document source, tenant-bounded, ignoring unknown ids", async () => {
    const noteChunk = randomUUID();
    const confChunk = randomUUID();
    await store.writeDocument(tenant, doc("lookup-note", "lookup note body", {}, noteChunk));
    await store.writeDocument(tenant, doc("lookup-conf", "lookup conf body", { source: "confluence" }, confChunk));
    const lookup = new PgHitSourceLookup(pools, resolver);
    const refs = [
      { type: "chunk" as const, id: noteChunk },
      { type: "chunk" as const, id: confChunk },
      { type: "chunk" as const, id: randomUUID() },
    ];
    const found = await lookup.lookup({ viewer: null, viewerGroups: [], tenantId: tenant, refs });
    expect(found.map((f) => [f.ref.id, f.source]).sort()).toEqual([[noteChunk, SOURCE], [confChunk, "confluence"]].sort());
    await expect(lookup.lookup({ viewer: null, viewerGroups: [], tenantId: otherTenant, refs })).resolves.toEqual([]);
  });

  // spec-shared-memory.md R5/R8: private notes of two owners, the org note, and a null viewer.
  describe("viewer visibility", () => {
    const A = `user:${authorA}`;
    const B = `user:${authorB}`;
    const privA = `${authorA}/vis-private`;
    const privB = `${authorB}/vis-private`;
    const orgA = `${authorA}/vis-org`;
    const chunkPrivA = randomUUID();

    beforeAll(async () => {
      await store.writeDocument(tenant, doc(privA, "private note of A", { visibility: "private", ownerSubject: A }, chunkPrivA));
      await store.writeDocument(tenant, doc(privB, "private note of B", { visibility: "private", ownerSubject: B }));
      await store.writeDocument(tenant, doc(orgA, "org note of A", { visibility: "org", ownerSubject: A }));
    });

    const listIds = async (viewer: string | null, prefix?: string) => {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await catalog.list(tenant, SOURCE, { viewer, viewerGroups: [], ...(prefix !== undefined && { authorPrefix: prefix }), order: "newest", limit: 7, cursor });
        out.push(...page.items.map((i) => i.sourceId));
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    };

    it("exists and find: another viewer and a null viewer get false/null, identical to an absent id", async () => {
      await expect(catalog.exists(tenant, SOURCE, privA, A, [])).resolves.toBe(true);
      await expect(catalog.exists(tenant, SOURCE, privA, B, [])).resolves.toBe(false);
      await expect(catalog.exists(tenant, SOURCE, privA, null, [])).resolves.toBe(false);
      await expect(catalog.exists(tenant, SOURCE, `${authorA}/does-not-exist`, B, [])).resolves.toBe(false);
      expect((await catalog.find(tenant, SOURCE, privA, A, []))?.sourceId).toBe(privA);
      await expect(catalog.find(tenant, SOURCE, privA, B, [])).resolves.toBeNull();
      await expect(catalog.find(tenant, SOURCE, privA, null, [])).resolves.toBeNull();
      expect((await catalog.find(tenant, SOURCE, orgA, null, []))?.sourceId).toBe(orgA);
    });

    it("findContent hides another viewer's and a null viewer's private row, and returns the owner's body", async () => {
      await expect(catalog.findContent(tenant, SOURCE, privA, A, [])).resolves.toEqual({ title: `title ${privA}`, content: "private note of A", visibility: "private" });
      await expect(catalog.findContent(tenant, SOURCE, privA, B, [])).resolves.toBeNull();
      await expect(catalog.findContent(tenant, SOURCE, privA, null, [])).resolves.toBeNull();
      await expect(catalog.findContent(tenant, SOURCE, `${authorA}/does-not-exist`, A, [])).resolves.toBeNull();
      expect((await catalog.findContent(tenant, SOURCE, orgA, null, []))?.visibility).toBe("org");
    });

    it("a share write flips the row to org and stamps shared_by/shared_at; the stamps survive a stored-document read", async () => {
      const id = `${authorA}/vis-share`;
      const sharedAt = "2026-12-27T10:00:00.000Z";
      await store.writeDocument(tenant, doc(id, "to share", { visibility: "private", ownerSubject: A }));
      await expect(catalog.findContent(tenant, SOURCE, id, B, [])).resolves.toBeNull();
      await store.writeDocument(tenant, doc(id, "to share", { visibility: "org", ownerSubject: A, sharedBy: A, sharedAt }));
      expect((await catalog.findContent(tenant, SOURCE, id, B, []))?.visibility).toBe("org");
      const { rows } = await pool.query("SELECT visibility, shared_by, shared_at FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenant, id]);
      expect(rows[0]).toMatchObject({ visibility: "org", shared_by: A });
      expect(new Date(rows[0].shared_at).toISOString()).toBe(sharedAt);
      await expect(store.getStoredDocument(tenant, SOURCE, id)).resolves.toMatchObject({ sharedBy: A, sharedAt });
    });

    it("count is viewer-scoped; countAll (writer side) counts every row, private included", async () => {
      // Relative to the org-only count: each owner adds exactly their own private note; countAll adds both.
      const orgOnly = await catalog.count(tenant, SOURCE, null, []);
      await expect(catalog.count(tenant, SOURCE, A, [])).resolves.toBe(orgOnly + 1);
      await expect(catalog.count(tenant, SOURCE, B, [])).resolves.toBe(orgOnly + 1);
      await expect(catalog.countAll(tenant, SOURCE)).resolves.toBe(orgOnly + 2);
      const orgOnlyA = await catalog.count(tenant, SOURCE, null, [], `${authorA}/`);
      await expect(catalog.count(tenant, SOURCE, B, [], `${authorA}/`)).resolves.toBe(orgOnlyA);
      await expect(catalog.countAll(tenant, SOURCE, `${authorA}/`)).resolves.toBe(orgOnlyA + 1);
    });

    it("list pages never include another owner's private note, and the null viewer pages org rows only", async () => {
      const forB = await listIds(B);
      expect(forB).toContain(privB);
      expect(forB).not.toContain(privA);
      const forNull = await listIds(null);
      expect(forNull).toContain(orgA);
      expect(forNull).not.toContain(privA);
      expect(forNull).not.toContain(privB);
      expect(new Set(await listIds(A, `${authorA}/`)).has(privA)).toBe(true);
    });

    it("a cursor minted for one viewer cannot be used to read past the other viewer's gate", async () => {
      const first = await catalog.list(tenant, SOURCE, { viewer: A, viewerGroups: [], order: "newest", limit: 2 });
      const next = await catalog.list(tenant, SOURCE, { viewer: null, viewerGroups: [], order: "newest", limit: 50, cursor: first.nextCursor });
      expect(next.items.map((i) => i.sourceId)).not.toContain(privA);
    });

    it("PgHitSourceLookup drops a hit the viewer may not read", async () => {
      const lookup = new PgHitSourceLookup(pools, resolver);
      const refs = [{ type: "chunk" as const, id: chunkPrivA }];
      expect(await lookup.lookup({ tenantId: tenant, viewer: A, viewerGroups: [], refs })).toHaveLength(1);
      expect(await lookup.lookup({ tenantId: tenant, viewer: B, viewerGroups: [], refs })).toEqual([]);
      expect(await lookup.lookup({ tenantId: tenant, viewer: null, viewerGroups: [], refs })).toEqual([]);
    });

    it("searchCandidates (dense and hybrid) never returns a private note to another viewer", async () => {
      const req = (viewer: string | null) => ({
        tenantId: tenant,
        viewer,
        viewerGroups: [],
        vector: Array.from({ length: 384 }, (_, i) => (i % 7) / 1000),
        queryText: "private note of A",
        sourceTypes: ["chunk" as const],
        accessLevel: "public" as const,
        asOf: "2026-06-01T00:00:00Z",
        includeSuperseded: false,
        includeExpired: false,
        limit: 100,
      });
      const hybrid = new PgIndexQuery(pools, resolver, poisonedGraphStore(), true, { hybridRetrieval: true });
      expect((await hybrid.searchCandidates(req(A))).map((h) => h.ref.id)).toContain(chunkPrivA);
      expect((await hybrid.searchCandidates(req(B))).map((h) => h.ref.id)).not.toContain(chunkPrivA);
      expect((await hybrid.searchCandidates(req(null))).map((h) => h.ref.id)).not.toContain(chunkPrivA);
    });

    it("ReconciliationSource never surfaces a private note's fact", async () => {
      const recon = new PgReconciliationSource(pools, resolver);
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await recon.listFactIds({ tenantId: tenant, limit: 50, cursor });
        ids.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      const { rows } = await setupClient.query<{ id: string }>(
        "SELECT fc.id FROM fact_context fc JOIN chunks c ON c.id = fc.subject_id JOIN documents d ON d.id = c.document_id WHERE fc.tenant_id = $1 AND d.visibility = 'private'",
        [tenant],
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(ids).not.toContain(r.id);
    });
  });


  describe("listExpired (writer side, migration 0028)", () => {
    const EXP = "expiry-test";
    const t1 = randomUUID();
    const t2 = randomUUID();
    const NOW = "2026-06-01T00:00:00Z";
    const w = (id: string, over: Partial<DocumentWrite>) => ({ ...doc(id, `body ${id}`, over), source: EXP });

    beforeAll(async () => {
      await store.writeDocument(t1, w("o1", { visibility: "org", expiresAt: "2026-01-01T00:00:01Z" }));
      await store.writeDocument(t1, w("p1", { visibility: "private", ownerSubject: "user:a", expiresAt: "2026-01-01T00:00:02Z" }));
      await store.writeDocument(t1, w("p2", { visibility: "private", ownerSubject: "user:b", expiresAt: "2026-01-01T00:00:02Z" }));
      await store.writeDocument(t1, w("future", { expiresAt: "2027-01-01T00:00:00Z" }));
      await store.writeDocument(t1, w("never", {}));
      await store.writeDocument(t2, w("other", { expiresAt: "2026-01-01T00:00:00Z" }));
    });

    it("returns this tenant's expired org and private rows, no body, never another tenant's or an unexpired row", async () => {
      const { items, nextCursor } = await catalog.listExpired(t1, EXP, { now: NOW, limit: 10 });
      // p1 and p2 share an expiry instant, so their order is the (random) row id's: only the instant order is pinned.
      expect(items.map((i) => i.sourceId)[0]).toBe("o1");
      expect(items.map((i) => i.sourceId).sort()).toEqual(["o1", "p1", "p2"]);
      expect(items.map((i) => i.visibility).sort()).toEqual(["org", "private", "private"]);
      expect(Object.keys(items[0]!).sort()).toEqual(["expiresAt", "sourceId", "visibility"]);
      expect(nextCursor).toBeUndefined();
      await expect(catalog.listExpired(t2, EXP, { now: NOW, limit: 10 })).resolves.toMatchObject({ items: [{ sourceId: "other" }] });
    });

    it("pages stably across rows sharing an expiry instant", async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await catalog.listExpired(t1, EXP, { now: NOW, limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((i) => i.sourceId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen[0]).toBe("o1");
      expect([...seen].sort()).toEqual(["o1", "p1", "p2"]); // no row skipped or repeated across pages
    });

    it("a re-write without expiresAt keeps the stored expiry (reindex safe); the clock decides what is expired", async () => {
      await store.writeDocument(t1, w("o1", { visibility: "org" }));
      const { rows } = await pool.query("SELECT expires_at FROM documents WHERE tenant_id = $1 AND source_id = 'o1'", [t1]);
      expect(new Date(rows[0].expires_at).toISOString()).toBe("2026-01-01T00:00:01.000Z");
      await expect(catalog.listExpired(t1, EXP, { now: "2025-01-01T00:00:00Z", limit: 10 })).resolves.toEqual({ items: [] });
    });
  });

  describe("listGroupNotes (writer side, G3 hygiene job)", () => {
    const GN = "group-notes-test";
    const t1 = randomUUID();
    const t2 = randomUUID();
    const G1 = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const G2 = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const w = (id: string, over: Partial<DocumentWrite>) => ({ ...doc(id, `body ${id}`, over), source: GN });

    beforeAll(async () => {
      await store.writeDocument(t1, w("g1a", { visibility: "group", groupId: G1, ownerSubject: "user:a" }));
      await store.writeDocument(t1, w("g1b", { visibility: "group", groupId: G1, ownerSubject: "user:b" }));
      await store.writeDocument(t1, w("g2a", { visibility: "group", groupId: G2, ownerSubject: "user:a" }));
      await store.writeDocument(t1, w("org1", { visibility: "org" }));
      await store.writeDocument(t1, w("priv1", { visibility: "private", ownerSubject: "user:a" }));
      await store.writeDocument(t2, w("other", { visibility: "group", groupId: G1, ownerSubject: "user:z" }));
    });

    it("lists only this tenant's group rows with their group ids, never org or private rows, no body", async () => {
      const { items, nextCursor } = await catalog.listGroupNotes(t1, GN, { limit: 10 });
      expect(items.map((i) => `${i.groupId}/${i.sourceId}`).sort()).toEqual([`${G1}/g1a`, `${G1}/g1b`, `${G2}/g2a`]);
      expect(Object.keys(items[0]!).sort()).toEqual(["groupId", "sourceId"]);
      expect(nextCursor).toBeUndefined();
      await expect(catalog.listGroupNotes(t2, GN, { limit: 10 })).resolves.toEqual({ items: [{ sourceId: "other", groupId: G1 }] });
    });

    it("pages stably with no row skipped or repeated", async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await catalog.listGroupNotes(t1, GN, { limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((i) => `${i.groupId}/${i.sourceId}`));
        cursor = page.nextCursor;
      } while (cursor);
      expect([...seen].sort()).toEqual([`${G1}/g1a`, `${G1}/g1b`, `${G2}/g2a`]);
    });

    it("a row rewritten to private (the revert) leaves the listing", async () => {
      await store.writeDocument(t1, w("g2a", { visibility: "private", ownerSubject: "user:a" }));
      const { items } = await catalog.listGroupNotes(t1, GN, { limit: 10 });
      expect(items.map((i) => i.sourceId).sort()).toEqual(["g1a", "g1b"]);
    });
  });
});

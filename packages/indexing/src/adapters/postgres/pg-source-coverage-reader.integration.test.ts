// Integration suite for PgSourceCoverageReader against real Postgres (rule-testing rule 7; guarded by
// tools/assert-safe-test-postgres.ts). Proves only what needs a database: the grouped counts, and that the SAME viewer and
// sensitivity predicates search uses narrow every row and count (a source the caller cannot read is absent, and its documents
// never reach a count), tenant isolation, and truncation computed over readable rows only.
// Requires: a dedicated test database (POSTGRES_DB contains "test").

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocumentWrite, Sensitivity } from "../../domain/dtos.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { PgSourceCoverageReader } from "./pg-source-coverage-reader.js";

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

function doc(source: string, sourceID: string, containerKey: string | null, sensitivity: Sensitivity, over: Partial<DocumentWrite> = {}): DocumentWrite {
  return {
    source,
    sourceID,
    sourceUrl: null,
    title: sourceID,
    content: sourceID,
    metadata: {},
    llmEnrichment: true,
    containerKey,
    chunks: [
      {
        id: randomUUID(),
        content: sourceID,
        chunkIndex: 0,
        tokenCount: 1,
        metadata: {},
        embedding: Array.from({ length: 384 }, (_, i) => (i % 7) / 1000),
        embeddingModel: "test-model",
        factContext: { scopes: [], scopeSource: "inherited", assertedAt: "2026-01-01T00:00:00Z", trustTier: 3, sensitivity, epistemicStatus: "stated", components: [] },
        propositions: [],
      },
    ],
    ...over,
  };
}

describe("indexing/adapters/postgres - PgSourceCoverageReader against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const resolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
  const store = new PgDocumentStore(pools, resolver);
  const reader = new PgSourceCoverageReader(pools, resolver);
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const alice = `user:${randomUUID()}`;
  const bob = `user:${randomUUID()}`;
  const list = (accessLevel: Sensitivity, viewer: string | null = null, limit = 100, t = tenant) => reader.list({ tenantId: t, accessLevel, viewer, viewerGroups: [], limit });
  const byKey = (rows: { source: string; containerKey: string | null }[]) => rows.map((r) => `${r.source}/${r.containerKey ?? ""}`);

  async function drop(): Promise<void> {
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, memory_costing_settings CASCADE;",
    );
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await drop();
    for (const m of MIGRATIONS) await setupClient.query(readFileSync(m, "utf-8"));
    await store.writeDocument(tenant, doc("code", "a1", "repo-a", "internal"));
    await store.writeDocument(tenant, doc("code", "a2", "repo-a", "internal", { llmEnrichment: false }));
    await store.writeDocument(tenant, doc("code", "b1", "repo-b", "restricted"));
    await store.writeDocument(tenant, doc("confluence", "c1", "SPACE", "public"));
    await store.writeDocument(tenant, doc("confluence", "c2", "SPACE", "confidential"));
    await store.writeDocument(tenant, doc("code", "legacy", null, "internal"));
    await store.writeDocument(tenant, doc("agent-notes", "alice-note", "notes", "internal", { visibility: "private", ownerSubject: alice }));
    await store.writeDocument(tenant, doc("agent-notes", "org-note", "notes", "internal"));
    await store.writeDocument(otherTenant, doc("code", "o1", "repo-a", "internal"));
    // a document with no chunk cannot be searched, so it is not "indexed" for the caller
    await store.writeDocument(tenant, doc("code", "chunkless", "repo-empty", "internal", { chunks: [] }));
  }, 120_000);

  afterAll(async () => {
    await drop();
    await setupClient.end();
    await pool.end();
  });

  it("counts readable documents per (source, container) with freshness and the enrichment stamp", async () => {
    const { rows, truncated } = await list("internal");
    expect(truncated).toBe(false);
    const a = rows.find((r) => r.source === "code" && r.containerKey === "repo-a")!;
    expect(a.documentCount).toBe(2);
    expect(a.llmEnrichment).toBe("mixed");
    expect(Number.isNaN(Date.parse(a.lastIndexedAt))).toBe(false);
    expect(rows.find((r) => r.containerKey === null)?.documentCount).toBe(1);
  });

  it("omits a source whose every document is above the caller's access level, and counts only readable documents", async () => {
    const internal = await list("internal");
    expect(byKey(internal.rows)).not.toContain("code/repo-b");
    expect(internal.rows.find((r) => r.source === "confluence")!.documentCount).toBe(1);
    const restricted = await list("restricted");
    expect(byKey(restricted.rows)).toContain("code/repo-b");
    expect(restricted.rows.find((r) => r.source === "confluence")!.documentCount).toBe(1);
    expect((await list("confidential")).rows.find((r) => r.source === "confluence")!.documentCount).toBe(2);
    expect(byKey((await list("public")).rows)).toEqual(["confluence/SPACE"]);
  });

  it("applies the viewer filter: another member's private notes never reach a count", async () => {
    const notes = (r: Awaited<ReturnType<typeof list>>) => r.rows.find((x) => x.source === "agent-notes")!.documentCount;
    expect(notes(await list("internal", null))).toBe(1);
    expect(notes(await list("internal", bob))).toBe(1);
    expect(notes(await list("internal", alice))).toBe(2);
  });

  it("does not list a document without a chunk and never crosses tenants", async () => {
    expect(byKey((await list("confidential")).rows)).not.toContain("code/repo-empty");
    const other = await list("confidential", null, 100, otherTenant);
    expect(byKey(other.rows)).toEqual(["code/repo-a"]);
    expect(other.rows[0]!.documentCount).toBe(1);
  });

  it("sets truncated from readable rows only: hidden sources never push a caller over the cap", async () => {
    // internal sees code/(null), code/repo-a, confluence/SPACE, agent-notes/notes = 4 rows; the restricted repo-b is hidden.
    expect((await list("internal", null, 4)).truncated).toBe(false);
    const cut = await list("internal", null, 3);
    expect(cut.truncated).toBe(true);
    expect(cut.rows).toHaveLength(3);
  });
});

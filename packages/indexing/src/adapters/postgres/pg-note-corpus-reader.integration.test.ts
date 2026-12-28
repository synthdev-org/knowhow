// Integration suite for PgNoteCorpusReader (plan-agent-memory.md P5-2; rule-testing rule 7) against the dedicated test
// database (guarded by tools/assert-safe-test-postgres.ts). Proves what needs a database: tenant RLS (raw SQL under a
// disposable non-superuser role plus the adapter), expired rows returned (the job drops them), private rows returned with their stored owner,
// stable keyset paging, and the belief source listing.
//
// Requires: doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test <vitest>

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DocumentWrite } from "../../domain/dtos.js";
import { PgDocumentStore } from "./pg-document-store.js";
import { PgNoteCorpusReader } from "./pg-note-corpus-reader.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = readdirSync(path.join(CURRENT_DIR, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => path.join(CURRENT_DIR, "migrations", f));
const ROLE = "indexing_note_corpus_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function doc(source: string, sourceID: string, content: string, over: Partial<DocumentWrite> = {}): DocumentWrite {
  return { source, sourceID, sourceUrl: null, title: `title ${sourceID}`, content, metadata: {}, llmEnrichment: false, chunks: [], ...over };
}

describe("indexing/adapters/postgres - PgNoteCorpusReader against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const resolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
  const store = new PgDocumentStore(pools, resolver);
  const reader = new PgNoteCorpusReader(pools, resolver);
  const tenant = randomUUID();
  const other = randomUUID();
  const owner = randomUUID();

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
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON documents TO ${ROLE};`);
    await store.writeDocument(tenant, doc("agent-notes", "org/live", "org note", { visibility: "org" }));
    await store.writeDocument(tenant, doc("agent-notes", `${owner}/priv`, "private note", { visibility: "private", ownerSubject: owner }));
    await store.writeDocument(tenant, doc("agent-notes", "org/expired", "old", { visibility: "org", expiresAt: "2000-01-01T00:00:00Z" }));
    await store.writeDocument(tenant, doc("agent-notes", "org/future", "future", { visibility: "org", expiresAt: "2099-01-01T00:00:00Z" }));
    await store.writeDocument(tenant, doc("confluence", "page", "not a note"));
    await store.writeDocument(tenant, doc("agent-beliefs", "org/abc", "belief", { visibility: "org" }));
    await store.writeDocument(other, doc("agent-notes", "org/theirs", "other tenant", { visibility: "org" }));
    for (let i = 0; i < 7; i++) await store.writeDocument(tenant, doc("agent-notes", `${owner}/p${i}`, `paged ${i}`, { visibility: "private", ownerSubject: owner }));
  }, 120_000);

  afterAll(async () => {
    await drop();
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
    await pool.end();
  });

  it("returns private rows with body and stored owner, returns expired rows with their expiresAt, never another tenant's", async () => {
    const { items } = await reader.listCorpus(tenant, "agent-notes", { limit: 100 });
    const ids = items.map((i) => i.sourceId);
    expect(ids).toContain("org/live");
    expect(ids).toContain("org/future");
    expect(items.find((i) => i.sourceId === "org/expired")?.expiresAt).toBe("2000-01-01T00:00:00.000Z");
    expect(ids).not.toContain("org/theirs");
    expect(ids).not.toContain("page");
    expect(items.find((i) => i.sourceId === `${owner}/priv`)).toMatchObject({ visibility: "private", ownerSubject: owner, content: "private note" });
    expect(items.find((i) => i.sourceId === "org/live")).toMatchObject({ visibility: "org", ownerSubject: null });
    expect(items.find((i) => i.sourceId === "org/future")!.expiresAt).toBe("2099-01-01T00:00:00.000Z");
  });

  it("tenant B sees nothing of tenant A, through the adapter and through raw SQL under a non-superuser role", async () => {
    expect((await reader.listCorpus(other, "agent-notes", { limit: 100 })).items.map((i) => i.sourceId)).toEqual(["org/theirs"]);
    expect((await reader.listBeliefs(other, { limit: 100 })).items).toEqual([]);
    await setupClient.query("BEGIN");
    try {
      await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
      await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [other]);
      const { rows } = await setupClient.query("SELECT source_id FROM documents WHERE source = 'agent-notes'");
      expect(rows).toEqual([{ source_id: "org/theirs" }]);
    } finally {
      await setupClient.query("COMMIT");
    }
  });

  it("pages stably: every row exactly once, in a fixed order", async () => {
    const all = (await reader.listCorpus(tenant, "agent-notes", { limit: 100 })).items.map((i) => i.sourceId);
    const paged: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const page = await reader.listCorpus(tenant, "agent-notes", { limit: 3, cursor });
      paged.push(...page.items.map((i) => i.sourceId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(paged).toEqual(all);
    expect(new Set(paged).size).toBe(paged.length);
    expect(paged).toHaveLength(11);
  });

  it("listBeliefs lists only the agent-beliefs source, content included", async () => {
    const { items } = await reader.listBeliefs(tenant, { limit: 10 });
    expect(items).toMatchObject([{ sourceId: "org/abc", content: "belief", visibility: "org" }]);
  });
});

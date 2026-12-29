// Phase 3's real-Postgres proof (docs/plans/plan-container-indexing-policy.md Phase 3;
// rule-testing rules 7/10): one test per store that the batch-job reads withhold content
// of a document stamped `llm_enrichment = false` — PgRaptorStore.loadChunkVectors,
// PgCommunityStore.loadPolicyExcludedEntityIds, PgReconciliationSource. Orchestration
// logic is covered by unit tests; this proves the SQL.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test). Never
// point it at the dev database: it DROPs the tables below in beforeAll/afterAll.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import type { TenantPoolMap } from "./pg-pool.js";
import { PgCommunityStore } from "./pg-community-store.js";
import { PgRaptorStore } from "./pg-raptor-store.js";
import { PgReconciliationSource } from "./pg-reconciliation-source.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents",
  "0002_create_chunks",
  "0003_create_embeddings",
  "0004_create_fact_context",
  "0005_create_propositions",
  "0006_create_fact_supersessions",
  "0008_create_entities",
  "0014_add_fact_context_recurrence",
  "0015_add_fact_context_components",
  "0020_add_document_ingest_fingerprint",
  "0021_create_container_indexing_policy",
  "0022_create_tenant_indexing_default",
  "0023_add_document_container_policy_stamp",
  "0024_create_entity_document_provenance",
  "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
].map((n) => path.join(DIR, "migrations", `${n}.sql`));
const TABLES =
  "container_indexing_policy, tenant_indexing_default, entity_documents, entities, fact_supersessions, propositions, fact_context, embeddings, chunks, documents";

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
const pools = { default: pool } as unknown as TenantPoolMap;
const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

const TENANT = randomUUID();
const FLAGGED_DOC = randomUUID();
const NORMAL_DOC = randomUUID();
const FLAGGED_CHUNK = randomUUID();
const NORMAL_CHUNK = randomUUID();
const FLAGGED_PROP = randomUUID();
const NORMAL_PROP = randomUUID();
const FLAGGED_FACTS = { chunk: randomUUID(), prop: randomUUID() };
const NORMAL_FACTS = { chunk: randomUUID(), prop: randomUUID() };
const E_FLAGGED = randomUUID(); // provenance row -> flagged doc
const E_LEGACY = randomUUID(); // no provenance row, lastSeenDocumentId -> flagged doc
const E_SHARED = randomUUID(); // provenance rows -> flagged AND normal doc
const E_DELETED = randomUUID(); // provenance row (flag copied at write) -> flagged doc that no longer exists
const E_OK = randomUUID(); // provenance row -> normal doc only
const VECTOR = `[${Array.from({ length: 384 }, (_, i) => i / 1000).join(",")}]`;

async function inTenant<T>(fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  for (const m of MIGRATIONS) await pool.query(readFileSync(m, "utf-8"));

  await inTenant(async (c) => {
    for (const [id, llmEnrichment] of [[FLAGGED_DOC, false], [NORMAL_DOC, true]] as const) {
      await c.query(
        `INSERT INTO documents (id, tenant_id, source, source_id, content, llm_enrichment) VALUES ($1, $2, 'code', $3, 'c', $4)`,
        [id, TENANT, `s-${id}`, llmEnrichment],
      );
    }
    const chunks = [
      [FLAGGED_CHUNK, FLAGGED_DOC, "FLAGGED chunk text", FLAGGED_PROP, FLAGGED_FACTS],
      [NORMAL_CHUNK, NORMAL_DOC, "normal chunk text", NORMAL_PROP, NORMAL_FACTS],
    ] as const;
    for (const [chunkId, docId, text, propId, facts] of chunks) {
      await c.query(`INSERT INTO chunks (id, tenant_id, document_id, content, chunk_index) VALUES ($1, $2, $3, $4, 0)`, [chunkId, TENANT, docId, text]);
      await c.query(`INSERT INTO propositions (id, tenant_id, chunk_id, document_id, content) VALUES ($1, $2, $3, $4, $5)`, [propId, TENANT, chunkId, docId, `${text} (prop)`]);
      await c.query(`INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model) VALUES ($1, 'chunk', $2, $3::vector, 'm')`, [TENANT, chunkId, VECTOR]);
      await c.query(`INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model) VALUES ($1, 'proposition', $2, $3::vector, 'm')`, [TENANT, propId, VECTOR]);
      await c.query(`INSERT INTO fact_context (id, tenant_id, subject_type, subject_id, asserted_at) VALUES ($1, $2, 'chunk', $3, now())`, [facts.chunk, TENANT, chunkId]);
      await c.query(`INSERT INTO fact_context (id, tenant_id, subject_type, subject_id, asserted_at) VALUES ($1, $2, 'proposition', $3, now())`, [facts.prop, TENANT, propId]);
    }
    const entities: Array<[string, string, Record<string, string>]> = [
      [E_FLAGGED, "flagged-symbol", {}],
      [E_LEGACY, "legacy-symbol", { lastSeenDocumentId: FLAGGED_DOC }],
      [E_SHARED, "shared-symbol", { lastSeenDocumentId: NORMAL_DOC }],
      [E_DELETED, "deleted-symbol", {}],
      [E_OK, "ok-symbol", { lastSeenDocumentId: NORMAL_DOC }],
    ];
    for (const [id, name, metadata] of entities) {
      await c.query(`INSERT INTO entities (id, tenant_id, type, name, metadata) VALUES ($1, $2, 'symbol', $3, $4)`, [id, TENANT, name, JSON.stringify(metadata)]);
    }
    const provenance = [[E_FLAGGED, FLAGGED_DOC], [E_SHARED, FLAGGED_DOC], [E_SHARED, NORMAL_DOC], [E_OK, NORMAL_DOC]] as const;
    for (const [entityId, docId] of provenance) {
      const flag = docId === FLAGGED_DOC ? false : true;
      await c.query(`INSERT INTO entity_documents (tenant_id, entity_id, document_id, llm_enrichment) VALUES ($1, $2, $3, $4)`, [TENANT, entityId, docId, flag]);
    }
    await c.query(`INSERT INTO entity_documents (tenant_id, entity_id, document_id, llm_enrichment) VALUES ($1, $2, $3, false)`, [TENANT, E_DELETED, randomUUID()]);
  });
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  await pool.end();
});

describe("PgRaptorStore + container indexing policy", () => {
  it("loadChunkVectors omits chunks of a flagged document and countPolicyExcludedChunks counts them", async () => {
    const store = new PgRaptorStore(pools, tenantResolver);

    const members = await store.loadChunkVectors(TENANT);

    expect(members.map((m) => m.id)).toEqual([NORMAL_CHUNK]);
    await expect(store.countPolicyExcludedChunks(TENANT)).resolves.toBe(1);
  });
});

describe("PgCommunityStore + container indexing policy", () => {
  it("excludes an entity any flagged document contributed (provenance or legacy stamp), keeps the rest", async () => {
    const store = new PgCommunityStore(pools, tenantResolver);

    const excluded = await store.loadPolicyExcludedEntityIds(TENANT, [E_FLAGGED, E_LEGACY, E_SHARED, E_DELETED, E_OK]);

    expect([...excluded].sort()).toEqual([E_FLAGGED, E_LEGACY, E_SHARED, E_DELETED].sort());
  });
});

describe("PgCommunityStore + container indexing policy — legacy stamp only for entities without provenance", () => {
  it("ignores a flagged lastSeenDocumentId on an entity that HAS entity_documents rows (all enabled), still honours it when it has none", async () => {
    const store = new PgCommunityStore(pools, tenantResolver);
    const E_WITH_PROV = randomUUID();
    const E_NO_PROV = randomUUID();
    await inTenant(async (c) => {
      for (const [id, name] of [[E_WITH_PROV, "prov-symbol"], [E_NO_PROV, "noprov-symbol"]]) {
        await c.query(`INSERT INTO entities (id, tenant_id, type, name, metadata) VALUES ($1, $2, 'symbol', $3, $4)`, [id, TENANT, name, JSON.stringify({ lastSeenDocumentId: FLAGGED_DOC })]);
      }
      await c.query(`INSERT INTO entity_documents (tenant_id, entity_id, document_id, llm_enrichment) VALUES ($1, $2, $3, true)`, [TENANT, E_WITH_PROV, NORMAL_DOC]);
    });

    await expect(store.loadPolicyExcludedEntityIds(TENANT, [E_WITH_PROV, E_NO_PROV])).resolves.toEqual([E_NO_PROV]);
  });
});

describe("PgCommunityStore + container indexing policy — re-enable and malformed stamps", () => {
  it("un-excludes entities once the flagged document is re-enabled, and a malformed lastSeenDocumentId neither raises nor excludes", async () => {
    const store = new PgCommunityStore(pools, tenantResolver);
    const E_BAD = randomUUID();
    await inTenant(async (c) => {
      await c.query(`INSERT INTO entities (id, tenant_id, type, name, metadata) VALUES ($1, $2, 'symbol', 'bad-stamp', $3)`, [E_BAD, TENANT, JSON.stringify({ lastSeenDocumentId: "not-a-uuid" })]);
      await c.query(`UPDATE documents SET llm_enrichment = true WHERE id = $1`, [FLAGGED_DOC]);
    });
    try {
      const excluded = await store.loadPolicyExcludedEntityIds(TENANT, [E_FLAGGED, E_LEGACY, E_SHARED, E_DELETED, E_OK, E_BAD]);
      // Only E_DELETED stays excluded (its flagged document is gone, so the write-time copy applies).
      expect(excluded).toEqual([E_DELETED]);
    } finally {
      await inTenant((c) => c.query(`UPDATE documents SET llm_enrichment = false WHERE id = $1`, [FLAGGED_DOC]));
    }
  });
});

describe("PgReconciliationSource + container indexing policy", () => {
  it("omits flagged facts from listFactIds, candidates and content, keeping normal facts", async () => {
    const source = new PgReconciliationSource(pools, tenantResolver);

    const listed = await source.listFactIds({ tenantId: TENANT, limit: 50 });
    expect([...listed.items].sort()).toEqual([NORMAL_FACTS.chunk, NORMAL_FACTS.prop].sort());

    // Flagged seed: no candidates at all. Normal seed: never a flagged candidate.
    await expect(source.findConflictCandidates({ tenantId: TENANT, factId: FLAGGED_FACTS.chunk, limit: 10 })).resolves.toEqual([]);
    const candidates = await source.findConflictCandidates({ tenantId: TENANT, factId: NORMAL_FACTS.chunk, limit: 10 });
    expect(candidates.map((c) => c.factId)).toEqual([NORMAL_FACTS.prop]);

    await expect(source.getFactWithContent({ tenantId: TENANT, factId: FLAGGED_FACTS.prop })).resolves.toBeNull();
    await expect(source.getFactWithContent({ tenantId: TENANT, factId: NORMAL_FACTS.prop })).resolves.toMatchObject({
      content: "normal chunk text (prop)",
    });
  });

  it("logs the excluded-by-policy fact count (flagged chunk + proposition fact = 2) via the flagged-documents-first query, and the sweep still lists afterwards", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const listed = await new PgReconciliationSource(pools, tenantResolver).listFactIds({ tenantId: TENANT, limit: 50 });
      expect(log).toHaveBeenCalledWith("indexing: reconciliation excludedByPolicy", { tenantId: TENANT, facts: 2 });
      expect(listed.items).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });
});

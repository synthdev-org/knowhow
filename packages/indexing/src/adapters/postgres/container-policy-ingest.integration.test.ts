// Phase 2's real-Postgres proof (docs/plans/plan-container-indexing-policy.md Phase 2;
// rule-testing rules 7/10): the real IndexDocument/ReindexDocument + PgDocumentStore +
// PgContainerIndexingPolicyStore, fake Enricher/Embedder at their ports. Proves a flagged
// container's ingest persists documents.llm_enrichment=false / container_key and makes no
// Enricher call, a sibling container is unaffected, and reindex re-resolves the CURRENT
// policy from the stored container_key. Gate logic itself is covered by unit tests.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test). The plan's
// "zero llm_usage_log rows" is asserted at the port (the fake Enricher is the only LLM door);
// llm_usage_log belongs to the llm-usage module and is not migrated here.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { IndexDocument } from "../../app/index-document.js";
import { ReindexDocument } from "../../app/reindex-document.js";
import { DefaultChunker } from "../../domain/chunking/default-chunker.js";
import type { IndexDocumentInput } from "../../domain/dtos.js";
import type { GraphStore } from "../../domain/ports.js";
import { PgContainerIndexingPolicyStore } from "./pg-container-indexing-policy-store.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents",
  "0002_create_chunks",
  "0003_create_embeddings",
  "0004_create_fact_context",
  "0005_create_propositions",
  "0006_create_fact_supersessions",
  "0014_add_fact_context_recurrence",
  "0015_add_fact_context_components",
  "0016_create_enrichment_layer_config",
  "0020_add_document_ingest_fingerprint",
  "0021_create_container_indexing_policy",
  "0022_create_tenant_indexing_default",
  "0023_add_document_container_policy_stamp",
  "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
].map((n) => path.join(DIR, "migrations", `${n}.sql`));
const TABLES = "fact_supersessions, propositions, fact_context, embeddings, chunks, documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config, memory_costing_settings";

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
const pools = { default: pool } as unknown as TenantPoolMap;
const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const documentStore = new PgDocumentStore(pools, tenantResolver);
const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);
const TENANT = randomUUID();

const enricher = {
  enrichChunk: vi.fn(async () => ({ summary: "s", intent: "i", questions: [] })),
  extractPropositions: vi.fn(async () => []),
  extractEntities: vi.fn(async () => ({ entities: [], relationships: [] })),
} as unknown as Enricher;
const deps = {
  chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {
    plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
  }),
  enricher,
  embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
  tenantResolver,
  documentStore,
  graphStore: { upsertEntities: async () => {} } as unknown as GraphStore,
  containerIndexingPolicyResolver: policyStore,
};
const indexDocument = new IndexDocument(deps);
const reindexDocument = new ReindexDocument(deps);

const input = (sourceID: string, containerKey: string): IndexDocumentInput => ({
  tenantId: TENANT,
  source: "code",
  sourceID,
  sourceUrl: null,
  title: sourceID,
  content: "alpha beta gamma",
  format: "plaintext",
  assertedAt: "2026-01-01T00:00:00Z",
  metadata: {},
  contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
  containerKey,
});

async function row(sourceID: string, tenant: string = TENANT): Promise<{ container_key: string | null; llm_enrichment: boolean; chunks: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    const { rows } = await client.query(
      `SELECT d.container_key, d.llm_enrichment, (SELECT count(*)::int FROM chunks c WHERE c.document_id = d.id) AS chunks
       FROM documents d WHERE d.source_id = $1`,
      [sourceID],
    );
    await client.query("COMMIT");
    return rows[0];
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  for (const m of MIGRATIONS) await pool.query(readFileSync(m, "utf-8"));
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  await pool.end();
});

describe("IndexDocument/ReindexDocument + real container indexing policy", () => {
  it("ingests a flagged container with zero Enricher calls and stamps it, while a sibling container is enriched", async () => {
    await policyStore.set(TENANT, "code", "chaptered", { llmEnrichment: false });
    vi.mocked(enricher.enrichChunk).mockClear();

    await indexDocument.execute(input("flagged-1", "chaptered"));

    expect(enricher.enrichChunk).not.toHaveBeenCalled();
    expect(enricher.extractPropositions).not.toHaveBeenCalled();
    expect(await row("flagged-1")).toEqual({ container_key: "chaptered", llm_enrichment: false, chunks: 1 });

    await indexDocument.execute(input("sibling-1", "other-repo"));

    expect(enricher.enrichChunk).toHaveBeenCalled();
    expect(await row("sibling-1")).toEqual({ container_key: "other-repo", llm_enrichment: true, chunks: 1 });
  });

  it("reindex reads documents.container_key and re-resolves the current policy, then re-stamps", async () => {
    await policyStore.set(TENANT, "code", "other-repo", { llmEnrichment: false });
    vi.mocked(enricher.enrichChunk).mockClear();

    await reindexDocument.execute(TENANT, "code", "sibling-1");

    expect(enricher.enrichChunk).not.toHaveBeenCalled();
    expect(await row("sibling-1")).toMatchObject({ container_key: "other-repo", llm_enrichment: false });
  });

  it("an in-flight ingest cannot overwrite a concurrent policy flip to false with a stale true stamp", async () => {
    vi.mocked(enricher.enrichChunk).mockImplementationOnce(async () => {
      await policyStore.set(TENANT, "code", "racy", { llmEnrichment: false });
      return { summary: "s", intent: "i", questions: [] };
    });

    await indexDocument.execute(input("racy-1", "racy"));

    expect(await row("racy-1")).toMatchObject({ container_key: "racy", llm_enrichment: false });
  });

  it("a key-less re-ingest keeps the stored container_key and a false stamp; a keyed re-ingest with the policy on re-enables it", async () => {
    await policyStore.set(TENANT, "code", "keep", { llmEnrichment: false });
    await indexDocument.execute(input("keep-1", "keep"));
    expect(await row("keep-1")).toMatchObject({ container_key: "keep", llm_enrichment: false });

    const { containerKey: _omitted, ...keyless } = input("keep-1", "keep");
    await indexDocument.execute({ ...keyless, content: "alpha beta gamma delta" });
    expect(await row("keep-1")).toMatchObject({ container_key: "keep", llm_enrichment: false });

    await policyStore.set(TENANT, "code", "keep", { llmEnrichment: true });
    await indexDocument.execute({ ...input("keep-1", "keep"), content: "alpha beta gamma delta epsilon" });
    expect(await row("keep-1")).toMatchObject({ container_key: "keep", llm_enrichment: true });
  });

  // Review pass 2 (#1-#3): direct writeDocument calls prove the upsert guard's SQL, not the IndexDocument gate.
  describe("upsert stamp guard (review pass 2)", () => {
    const write = (tenant: string, sourceId: string, containerKey: string | null, llmEnrichment = true) =>
      documentStore.writeDocument(tenant, {
        source: "code", sourceID: sourceId, sourceUrl: null, title: sourceId, content: "x", metadata: {}, chunks: [],
        containerKey, llmEnrichment,
      });

    it("tenant default flipped to false after policy resolution but before the write: stamp ends false", async () => {
      const tenant = randomUUID();
      await policyStore.setTenantDefault(tenant, true);
      vi.mocked(enricher.enrichChunk).mockImplementationOnce(async () => {
        await policyStore.setTenantDefault(tenant, false);
        return { summary: "s", intent: "i", questions: [] };
      });
      await indexDocument.execute({ ...input("flip-1", "nopolicy"), tenantId: tenant });
      expect(await row("flip-1", tenant)).toMatchObject({ container_key: "nopolicy", llm_enrichment: false });
    });

    it("a container policy row with NULL llmEnrichment inherits the tenant default in the guard", async () => {
      const tenant = randomUUID();
      await policyStore.set(tenant, "code", "inherits", { layer2Enabled: false });
      vi.mocked(enricher.enrichChunk).mockImplementationOnce(async () => {
        await policyStore.setTenantDefault(tenant, false);
        return { summary: "s", intent: "i", questions: [] };
      });
      await indexDocument.execute({ ...input("inh-1", "inherits"), tenantId: tenant });
      expect(await row("inh-1", tenant)).toMatchObject({ container_key: "inherits", llm_enrichment: false });
    });

    it("a key-less write is monotone toward off: it turns a stamp off, never on", async () => {
      const tenant = randomUUID();
      await write(tenant, "ml-1", "mk", true);
      await write(tenant, "ml-1", null, false); // fail-closed key-less write
      expect(await row("ml-1", tenant)).toMatchObject({ container_key: "mk", llm_enrichment: false });
      await write(tenant, "ml-1", null, true); // a key-less write cannot turn it back on
      expect(await row("ml-1", tenant)).toMatchObject({ container_key: "mk", llm_enrichment: false });
      await write(tenant, "ml-1", "mk", true); // a keyed re-ingest can
      expect(await row("ml-1", tenant)).toMatchObject({ container_key: "mk", llm_enrichment: true });
    });

    it("stores a padded container key trimmed and stamps it under the trimmed-key policy", async () => {
      const tenant = randomUUID();
      await policyStore.set(tenant, "code", "foo", { llmEnrichment: false });
      await write(tenant, "trim-1", "  foo  ", true);
      expect(await row("trim-1", tenant)).toMatchObject({ container_key: "foo", llm_enrichment: false });
      await write(tenant, "trim-2", "   ", true); // blank key = key-less
      expect(await row("trim-2", tenant)).toMatchObject({ container_key: null, llm_enrichment: true });
    });
  });
});

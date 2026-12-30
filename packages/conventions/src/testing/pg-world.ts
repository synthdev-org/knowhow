// Shared real-Postgres setup for this module's integration tests (rule-testing rules 7 and 10: runs only through
// vitest.integration.config.ts, whose globalSetup refuses any database that is not a dedicated test one). Applies
// indexing's and conventions' OWN migrations verbatim and builds the REAL DocumentIngest, so publication is exercised
// end to end; only the Embedder and Enricher are fakes at their ports. Never import from production code.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { vi } from "vitest";

import type { Enricher } from "@knowhow/enrichment";
import { DefaultChunker, DocumentIngestService, PgCodeContainerReader, PgContainerIndexingPolicyStore, PgDocumentStore, type IndexDocumentInput, type Sensitivity } from "@knowhow/indexing";
import type { TenantResolver } from "@knowhow/tenancy";

import { PgConventionRunStore, type TenantPoolMap } from "../index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEXING_MIGRATIONS = path.join(HERE, "../../../indexing/src/adapters/postgres/migrations");
const CONVENTIONS_MIGRATIONS = ["0001_create_convention_run.sql", "0002_convention_run_generation_state.sql", "0003_create_convention_rule.sql"].map((f) => path.join(HERE, "../adapters/postgres/migrations", f));
const INDEXING_FILES = [
  "0001_create_documents", "0002_create_chunks", "0003_create_embeddings", "0004_create_fact_context", "0005_create_propositions",
  "0006_create_fact_supersessions", "0014_add_fact_context_recurrence", "0015_add_fact_context_components", "0016_create_enrichment_layer_config",
  "0020_add_document_ingest_fingerprint", "0021_create_container_indexing_policy", "0022_create_tenant_indexing_default", "0023_add_document_container_policy_stamp", "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
];
const TABLES = "convention_rule, convention_run, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config, memory_costing_settings";

export const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

export function createPgWorld() {
  const pool = new Pool(PG);
  const pools = { default: pool } as unknown as TenantPoolMap;
  const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const policyStore = new PgContainerIndexingPolicyStore(pools as never, tenantResolver);
  const enricher = {
    enrichChunk: vi.fn(async () => ({ summary: "s", intent: "i", questions: [] })),
    extractPropositions: vi.fn(async () => []),
    extractEntities: vi.fn(async () => ({ entities: [], relationships: [] })),
  } as unknown as Enricher;
  const ingest = new DocumentIngestService({
    chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
    enricher,
    embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
    tenantResolver,
    documentStore: new PgDocumentStore(pools as never, tenantResolver),
    graphStore: { upsertEntities: async () => {} } as never,
    containerIndexingPolicyResolver: policyStore,
  });
  const reader = new PgCodeContainerReader(pools as never, tenantResolver);
  const store = new PgConventionRunStore({ pools, tenantResolver });

  /** Seeds one code file of a container through the real ingest (source 'code'), as the code connector would. */
  const seedCode = (tenantId: string, repo: string, branch: string, filePath: string, sensitivity: Sensitivity = "internal") => {
    const input: IndexDocumentInput = {
      tenantId, source: "code", sourceID: `${repo}:${branch}:${filePath}`, sourceUrl: null, title: filePath, content: "alpha beta gamma", format: "plaintext",
      assertedAt: "2026-01-01T00:00:00Z", metadata: { repo, branch, path: filePath, language: "typescript" }, contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity },
    };
    return ingest.indexDocument(input);
  };

  /** Reads what the database actually holds for a document. The test pool is a superuser (bypasses RLS), so the tenant is filtered explicitly too. */
  async function documentRow(tenantId: string, source: string, sourceId: string) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const { rows } = await client.query<{ llm_enrichment: boolean; sensitivities: string[]; chunks: number; content: string }>(
        `SELECT d.llm_enrichment, d.content,
                COALESCE((SELECT array_agg(DISTINCT f.sensitivity) FROM fact_context f JOIN chunks c ON c.id = f.subject_id WHERE c.document_id = d.id AND f.subject_type = 'chunk'), '{}') AS sensitivities,
                (SELECT count(*)::int FROM chunks c WHERE c.document_id = d.id) AS chunks
         FROM documents d WHERE d.source = $1 AND d.source_id = $2 AND d.tenant_id = $3`,
        [source, sourceId, tenantId],
      );
      await client.query("COMMIT");
      return rows[0] ?? null;
    } finally {
      client.release();
    }
  }

  return {
    pool, pools, tenantResolver, policyStore, ingest, reader, store, enricher, seedCode, documentRow,
    async setup() {
      await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
      for (const f of INDEXING_FILES) await pool.query(readFileSync(path.join(INDEXING_MIGRATIONS, `${f}.sql`), "utf-8"));
      for (const f of CONVENTIONS_MIGRATIONS) await pool.query(readFileSync(f, "utf-8"));
    },
    async teardown() {
      await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
      await pool.end();
    },
  };
}

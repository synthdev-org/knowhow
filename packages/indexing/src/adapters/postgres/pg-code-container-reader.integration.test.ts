// Real-Postgres proof for PgCodeContainerReader (docs/plans/plan-codebase-conventions.md Phase 1,
// step A; rule-testing rules 7 and 10): documents are seeded through the real IndexDocument +
// PgDocumentStore (fake Embedder/Enricher at their ports), then the reader's SQL-side file cap,
// byte cap, path exclusions, tenant scoping and most-restrictive-sensitivity are asserted.
//
// Requires the dedicated test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; the
// vitest globalSetup refuses any other database). Never point this at a shared/dev database: it
// DROPs the tables below.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Enricher } from "@knowhow/enrichment";
import type { TenantResolver } from "@knowhow/tenancy";

import { IndexDocument } from "../../app/index-document.js";
import { DefaultChunker } from "../../domain/chunking/default-chunker.js";
import type { IndexDocumentInput, Sensitivity } from "../../domain/dtos.js";
import type { GraphStore } from "../../domain/ports.js";
import { PgCodeContainerReader } from "./pg-code-container-reader.js";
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
  "0023_add_document_container_policy_stamp", "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
].map((n) => path.join(DIR, "migrations", `${n}.sql`));
const TABLES = "fact_supersessions, propositions, fact_context, embeddings, chunks, documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config";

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
const reader = new PgCodeContainerReader(pools, tenantResolver);

const enricher = {
  enrichChunk: vi.fn(async () => ({ summary: "s", intent: "i", questions: [] })),
  extractPropositions: vi.fn(async () => []),
  extractEntities: vi.fn(async () => ({ entities: [], relationships: [] })),
} as unknown as Enricher;
const indexDocument = new IndexDocument({
  chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, {
    plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 },
  }),
  enricher,
  embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
  tenantResolver,
  documentStore,
  graphStore: { upsertEntities: async () => {} } as unknown as GraphStore,
  containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
});

const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();
const REPO = "acme/repo";
const BRANCH = "main";

function seed(tenantId: string, filePath: string, content: string, sensitivity: Sensitivity = "internal", repo = REPO) {
  const input: IndexDocumentInput = {
    tenantId,
    source: "code",
    sourceID: `${repo}:${BRANCH}:${filePath}`,
    sourceUrl: null,
    title: filePath,
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: { repo, branch: BRANCH, path: filePath, language: "typescript" },
    contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity },
  };
  return indexDocument.execute(input);
}

const scope = (excludePathRegexes: string[] = [], tenantId = TENANT) => ({ tenantId, repo: REPO, branch: BRANCH, excludePathRegexes });
const id = (filePath: string) => `${REPO}:${BRANCH}:${filePath}`;

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  for (const m of MIGRATIONS) await pool.query(readFileSync(m, "utf-8"));

  await seed(TENANT, "src/a.ts", "alpha beta");
  await seed(TENANT, "src/b.ts", "eéé gamma"); // 2-byte characters: caps count UTF-8 bytes, not characters
  await seed(TENANT, "src/c.ts", "delta");
  await seed(TENANT, "vendor/secret.ts", "hidden", "confidential");
  await seed(TENANT, "src/other-container.ts", "zeta", "public", "acme/other");
  await seed(OTHER_TENANT, "src/a.ts", "foreign");
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  await pool.end();
});

describe("PgCodeContainerReader against real Postgres", () => {
  it("lists a tenant's containers, never another tenant's", async () => {
    const containers = await reader.listContainers(TENANT);
    expect(containers).toEqual(expect.arrayContaining([{ repo: REPO, branch: BRANCH }, { repo: "acme/other", branch: BRANCH }]));
    expect(containers).toHaveLength(2);
  });

  it("applies the file cap and the exclusions in SQL, ordered by path, with size and hash per file", async () => {
    const metadata = await reader.readMetadata(scope(["^vendor/"]), 2);

    expect(metadata.files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(metadata.includedFileCount).toBe(3);
    expect(metadata.truncated).toBe(true);
    expect(metadata.files[1]!.sizeBytes).toBe(Buffer.byteLength("eéé gamma", "utf8"));
    expect(metadata.files.every((f) => f.contentHash.length > 0)).toBe(true);
  });

  it("keeps the excluded file's sensitivity in the container's most restrictive level (fail closed)", async () => {
    const metadata = await reader.readMetadata(scope(["^vendor/"]), 100);
    expect(metadata.files.map((f) => f.path)).not.toContain("vendor/secret.ts");
    expect(metadata.contextDefaults).toMatchObject({ sensitivity: "confidential", trustTier: 2, scopes: ["global"] });
  });

  it("returns null context defaults for an empty container and nothing for another tenant", async () => {
    expect(await reader.readMetadata({ ...scope(), repo: "nope" }, 10)).toMatchObject({ files: [], contextDefaults: null });
    const foreign = await reader.readMetadata(scope([], OTHER_TENANT), 10);
    expect(foreign.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    const batch = await reader.readContentBatch(scope([], OTHER_TENANT), [id("src/b.ts")], 1000);
    expect(batch.files).toEqual([]);
  });

  it("cuts a content batch at the byte cap inside the query and reports what it omitted", async () => {
    const all = [id("src/a.ts"), id("src/b.ts"), id("src/c.ts")];
    const aBytes = Buffer.byteLength("alpha beta", "utf8");
    const bBytes = Buffer.byteLength("eéé gamma", "utf8");

    const batch = await reader.readContentBatch(scope(), all, aBytes + bBytes);
    expect(batch.files).toEqual([
      { sourceID: id("src/a.ts"), content: "alpha beta" },
      { sourceID: id("src/b.ts"), content: "eéé gamma" },
    ]);
    expect(batch.omittedSourceIDs).toEqual([id("src/c.ts")]);
  });

  it("drops a file larger than the cap without starving the files after it", async () => {
    const batch = await reader.readContentBatch(scope(), [id("src/a.ts"), id("src/c.ts")], 6);
    expect(batch.files.map((f) => f.sourceID)).toEqual([id("src/c.ts")]);
    expect(batch.omittedSourceIDs).toEqual([id("src/a.ts")]);
  });

  it("never returns an excluded file's content, even when asked for it by id", async () => {
    const batch = await reader.readContentBatch(scope(["^vendor/"]), [id("vendor/secret.ts"), id("src/c.ts")], 1000);
    expect(batch.files.map((f) => f.sourceID)).toEqual([id("src/c.ts")]);
    expect(batch.omittedSourceIDs).toEqual([id("vendor/secret.ts")]);
  });
});

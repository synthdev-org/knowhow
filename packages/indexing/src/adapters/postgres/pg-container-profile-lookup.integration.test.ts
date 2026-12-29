// Real-Postgres proof for PgContainerProfileLookup (docs/plans/plan-codebase-conventions.md Phase 5, R23; rule-testing rules 7, 10).
// Documents are seeded through the real IndexDocument + PgDocumentStore (fake Embedder/Enricher at their ports). Every lookup runs
// on a connection that has SET LOCAL ROLE to a non-bypass role, so the tenant isolation asserted here is REAL RLS, not the
// adapter's own predicate. Requires the dedicated test Postgres (POSTGRES_DB=knowhow_test; the vitest globalSetup refuses others).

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
import { PgContainerIndexingPolicyStore } from "./pg-container-indexing-policy-store.js";
import { PgContainerProfileLookup } from "./pg-container-profile-lookup.js";
import { PgDocumentStore } from "./pg-document-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "0001_create_documents", "0002_create_chunks", "0003_create_embeddings", "0004_create_fact_context", "0005_create_propositions",
  "0006_create_fact_supersessions", "0014_add_fact_context_recurrence", "0015_add_fact_context_components", "0016_create_enrichment_layer_config",
  "0020_add_document_ingest_fingerprint", "0021_create_container_indexing_policy", "0022_create_tenant_indexing_default", "0023_add_document_container_policy_stamp", "0027_documents_visibility", "0028_documents_expires_at", "0029_create_memory_costing_settings", "0030_memory_costing_capture_allowed", "0031_documents_group_visibility", "0032_memory_costing_reflect",
].map((n) => path.join(DIR, "migrations", `${n}.sql`));
const TABLES = "fact_supersessions, propositions, fact_context, embeddings, chunks, documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config";
const ROLE = "profile_lookup_rls_test_role";

const pool = new Pool({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});
const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const writePools = { default: pool } as unknown as TenantPoolMap;
// A connection that drops to the non-bypass role right after BEGIN, so RLS (FORCEd on every table) applies to the adapter's reads.
const rlsPools = {
  default: {
    connect: async () => {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        query: async (sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params);
          if (sql === "BEGIN") await client.query(`SET LOCAL ROLE ${ROLE}`);
          return result;
        },
      };
    },
  },
} as unknown as TenantPoolMap;

const indexDocument = new IndexDocument({
  chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
  enricher: { enrichChunk: vi.fn(async () => ({ summary: "s", intent: "i", questions: [] })), extractPropositions: vi.fn(async () => []), extractEntities: vi.fn(async () => ({ entities: [], relationships: [] })) } as unknown as Enricher,
  embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
  tenantResolver,
  documentStore: new PgDocumentStore(writePools, tenantResolver),
  graphStore: { upsertEntities: async () => {} } as unknown as GraphStore,
  containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(writePools, tenantResolver),
});

const A = randomUUID();
const B = randomUUID();
const REPO = "acme/repo";
const BRANCH = "main";
const lookupFor = (tenantIds: string[], enabled = true) => new PgContainerProfileLookup(rlsPools, tenantResolver, { profileSource: "conventions", enabled, tenantIds });

function put(tenantId: string, source: string, sourceID: string, sensitivity: Sensitivity, repo = REPO, content = "alpha beta") {
  const input: IndexDocumentInput = {
    tenantId, source, sourceID, sourceUrl: null, title: sourceID, content, format: "plaintext", assertedAt: "2026-01-01T00:00:00Z",
    metadata: { repo, branch: BRANCH, path: sourceID, language: "typescript" }, contextDefaults: { scopes: ["global"], trustTier: source === "code" ? 2 : 3, sensitivity },
  };
  return indexDocument.execute(input);
}
async function firstChunkId(tenantId: string, sourceID: string): Promise<string> {
  const { rows } = await pool.query("SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2", [tenantId, sourceID]);
  return rows[0].id;
}
async function documentId(tenantId: string, sourceID: string): Promise<string> {
  const { rows } = await pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenantId, sourceID]);
  return rows[0].id;
}

let codeChunk: string;
let otherCodeChunk: string;
let profileDoc: string;

beforeAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  for (const m of MIGRATIONS) await pool.query(readFileSync(m, "utf-8"));
  await pool.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
  await pool.query(`CREATE ROLE ${ROLE} NOLOGIN`);
  await pool.query(`GRANT SELECT ON documents, chunks, propositions, fact_context TO ${ROLE}`);

  await put(A, "code", `${REPO}:${BRANCH}:src/a.ts`, "internal");
  await put(A, "code", "acme/other:main:src/b.ts", "internal", "acme/other"); // a container with no profile
  await put(A, "conventions", `conventions:${REPO}:${BRANCH}`, "restricted", REPO);
  await put(B, "code", `${REPO}:${BRANCH}:src/a.ts`, "internal"); // same repo name, other tenant, no profile
  codeChunk = await firstChunkId(A, `${REPO}:${BRANCH}:src/a.ts`);
  otherCodeChunk = await firstChunkId(A, "acme/other:main:src/b.ts");
  profileDoc = await documentId(A, `conventions:${REPO}:${BRANCH}`);
}, 60_000);

afterAll(async () => {
  await pool.query(`DROP OWNED BY ${ROLE}`);
  await pool.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await pool.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE;`);
  await pool.end();
});

const refs = (...ids: string[]) => ids.map((id) => ({ type: "chunk" as const, id }));

describe("PgContainerProfileLookup against real Postgres (RLS enforced)", () => {
  it("returns the stable profile document id for a code chunk, only for callers at or above the profile's sensitivity", async () => {
    const lookup = lookupFor([A]);
    expect(await lookup.lookup({ tenantId: A, accessLevel: "restricted", refs: refs(codeChunk) })).toEqual([{ ref: { type: "chunk", id: codeChunk }, profileDocumentId: profileDoc }]);
    expect(await lookup.lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk) })).toHaveLength(1);
    expect(await lookup.lookup({ tenantId: A, accessLevel: "internal", refs: refs(codeChunk) })).toEqual([]);
    expect(await lookup.lookup({ tenantId: A, accessLevel: "public", refs: refs(codeChunk) })).toEqual([]);
  });

  it("answers a whole page in one call: hits in a profiled container get the pointer, hits in an unprofiled one do not", async () => {
    const found = await lookupFor([A]).lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk, otherCodeChunk) });
    expect(found.map((p) => p.ref.id)).toEqual([codeChunk]);
  });

  it("resolves a proposition ref through its document too", async () => {
    // Setup only: no enricher in this suite extracts propositions, so the row is inserted directly.
    const { rows } = await pool.query("INSERT INTO propositions (tenant_id, chunk_id, document_id, content) SELECT tenant_id, id, document_id, 'a statement' FROM chunks WHERE id = $1 RETURNING id", [codeChunk]);
    const found = await lookupFor([A]).lookup({ tenantId: A, accessLevel: "confidential", refs: [{ type: "proposition", id: rows[0].id }] });
    expect(found).toEqual([{ ref: { type: "proposition", id: rows[0].id }, profileDocumentId: profileDoc }]);
  });

  it("gives an other-tenant caller nothing, even naming tenant A's chunk and being allowlisted (RLS)", async () => {
    expect(await lookupFor([A, B]).lookup({ tenantId: B, accessLevel: "confidential", refs: refs(codeChunk) })).toEqual([]);
  });

  it("returns nothing for a tenant that is not allowlisted or when disabled, though the profile exists", async () => {
    expect(await lookupFor([B]).lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk) })).toEqual([]);
    expect(await lookupFor([]).lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk) })).toEqual([]);
    expect(await lookupFor([A], false).lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk) })).toEqual([]);
  });

  it("keeps the profile document id across a re-publish and stops pointing once it is purged", async () => {
    await put(A, "conventions", `conventions:${REPO}:${BRANCH}`, "internal", REPO, "gamma delta"); // upsert, now looser
    expect(await documentId(A, `conventions:${REPO}:${BRANCH}`)).toBe(profileDoc);
    expect((await lookupFor([A]).lookup({ tenantId: A, accessLevel: "internal", refs: refs(codeChunk) }))[0]?.profileDocumentId).toBe(profileDoc);
    await pool.query("DELETE FROM documents WHERE tenant_id = $1 AND source = 'conventions'", [A]);
    expect(await lookupFor([A]).lookup({ tenantId: A, accessLevel: "confidential", refs: refs(codeChunk) })).toEqual([]);
  });

  it("ignores summary and community refs and malformed ids without error", async () => {
    const found = await lookupFor([A]).lookup({ tenantId: A, accessLevel: "confidential", refs: [{ type: "summary", id: codeChunk }, { type: "community", id: codeChunk }, { type: "chunk", id: "not-a-uuid" }] });
    expect(found).toEqual([]);
  });
});

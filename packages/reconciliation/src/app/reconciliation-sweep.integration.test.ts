// Integration coverage for ReconciliationSweep's cost guardrail (acceptance
// criterion 13: "A sweep never issues more than RECONCILIATION_MAX_JUDGMENTS_PER_RUN
// LLM judgment calls for one tenant in one run"), against the REAL
// `PgReconciliationSource` and a REAL Postgres database (rule-testing rule
// 7). The existing unit coverage (reconciliation-sweep.test.ts's "caps the
// number of ConflictJudge calls at maxJudgmentsPerRun") proves the CAPPING
// LOGIC itself with a faked `ReconciliationSource` — this file proves the
// same guardrail holds when the candidate generation and pre-filter scoring
// it caps are running against real embeddings/real vector-similarity
// ordering, the spec's own stated pyramid level for this criterion
// ("Integration (scheduler + pre-filter, real DB)").
//
// `ConflictJudge` (enrichment/'s port, foreign to this module) is faked —
// rule-testing rule 4, "fakes/mocks only at ports"; no live LLM provider
// exists in this environment (same constraint documented throughout this
// package's other test files). What's REAL here is everything reconciliation/
// itself owns or depends on directly: `ReconciliationSweep`,
// `scorePreFilterCandidate`, and — via `PgReconciliationSource` — the actual
// Postgres vector-similarity candidate generation.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ConflictJudge, ConflictJudgment } from "@knowhow/enrichment";
import type { DocumentWrite } from "@knowhow/indexing";
import { PgDocumentStore, PgReconciliationSource } from "@knowhow/indexing";
import type { TenantPoolMap } from "@knowhow/indexing";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import { ReconciliationSweep } from "./reconciliation-sweep.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Same table set pg-reconciliation-source.integration.test.ts's own list
// migrates (indexing/'s own migration files, applied verbatim) — this
// suite's own `beforeAll`/`afterAll` mirrors that file's drop/apply/drop
// convention exactly, including `fact_conflicts` in both DROP lists (see
// vitest.integration.config.ts's own header comment on why an omitted table
// there breaks a LATER suite's migration run, not this one).
const MIGRATIONS = [
  "../../../indexing/src/adapters/postgres/migrations/0001_create_documents.sql",
  "../../../indexing/src/adapters/postgres/migrations/0002_create_chunks.sql",
  "../../../indexing/src/adapters/postgres/migrations/0003_create_embeddings.sql",
  "../../../indexing/src/adapters/postgres/migrations/0004_create_fact_context.sql",
  "../../../indexing/src/adapters/postgres/migrations/0005_create_propositions.sql",
  "../../../indexing/src/adapters/postgres/migrations/0006_create_fact_supersessions.sql",
  "../../../indexing/src/adapters/postgres/migrations/0012_create_fact_conflicts.sql",
  "../../../indexing/src/adapters/postgres/migrations/0013_add_fact_conflicts_narrowed_fact_id.sql",
  "../../../indexing/src/adapters/postgres/migrations/0014_add_fact_context_recurrence.sql",
  "../../../indexing/src/adapters/postgres/migrations/0015_add_fact_context_components.sql",
  "../../../indexing/src/adapters/postgres/migrations/0020_add_document_ingest_fingerprint.sql",
  "../../../indexing/src/adapters/postgres/migrations/0021_create_container_indexing_policy.sql",
  "../../../indexing/src/adapters/postgres/migrations/0022_create_tenant_indexing_default.sql",
  "../../../indexing/src/adapters/postgres/migrations/0023_add_document_container_policy_stamp.sql", "../../../indexing/src/adapters/postgres/migrations/0027_documents_visibility.sql", "../../../indexing/src/adapters/postgres/migrations/0028_documents_expires_at.sql", "../../../indexing/src/adapters/postgres/migrations/0029_create_memory_costing_settings.sql", "../../../indexing/src/adapters/postgres/migrations/0030_memory_costing_capture_allowed.sql", "../../../indexing/src/adapters/postgres/migrations/0031_documents_group_visibility.sql", "../../../indexing/src/adapters/postgres/migrations/0032_memory_costing_reflect.sql",
].map((p) => path.join(CURRENT_DIR, p));

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

/** A fixed-width fixture vector — `vector(384)` requires an exact width
 * match. Nearby seeds produce high cosine similarity (same convention
 * pg-reconciliation-source.integration.test.ts's own `fixtureEmbedding`
 * uses), which is what lets this suite generate MORE real above-threshold
 * candidates than `maxJudgmentsPerRun` without needing a large corpus. */
function fixtureEmbedding(seed: number): number[] {
  return Array.from({ length: 384 }, (_, i) => (i + seed) / 1000);
}

function fixtureChunk(id: string, index: number, embeddingSeed: number): DocumentWrite["chunks"][number] {
  return {
    id,
    content: `chunk content ${index} (${id})`,
    chunkIndex: index,
    tokenCount: 10,
    metadata: {},
    embedding: fixtureEmbedding(embeddingSeed),
    embeddingModel: "test-model",
    factContext: {
      scopes: ["global"],
      scopeSource: "inherited",
      assertedAt: "2026-01-01T00:00:00Z",
      trustTier: 2,
      sensitivity: "internal",
      epistemicStatus: "stated",
      components: [],
    },
    propositions: [],
  };
}

function fixtureDocument(sourceID: string, chunks: DocumentWrite["chunks"]): DocumentWrite {
  return {
    source: "confluence",
    sourceID,
    sourceUrl: "https://example.com/page",
    title: "A title",
    content: "document content",
    metadata: { format: "markdown" },
    chunks,
  };
}

function fakeConflictJudge(judgment: ConflictJudgment): { judge: ConflictJudge; callCount: () => number } {
  let callCount = 0;
  const judge: ConflictJudge = {
    judgeConflict: async () => {
      callCount += 1;
      return judgment;
    },
  };
  return { judge, callCount: () => callCount };
}

describe("reconciliation/app — ReconciliationSweep against real Postgres (acceptance criterion 13)", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const documentStore = new PgDocumentStore(pools, tenantResolver);
  const reconciliationSource = new PgReconciliationSource(pools, tenantResolver);

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("CREATE EXTENSION IF NOT EXISTS vector;");

    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS fact_conflicts CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_supersessions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS propositions CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS fact_context CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS embeddings CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS chunks CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS documents CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  it("never issues more ConflictJudge calls than maxJudgmentsPerRun, even though real vector-similarity candidate generation surfaces more above-threshold pairs", async () => {
    const tenantID = randomUUID();

    // Four mutually near-identical chunks (embedding seeds 900-903) — every
    // one of the four, used as a seed, finds the other three as REAL
    // high-similarity candidates via PgReconciliationSource's actual cosine
    // vector-similarity query. That's up to 12 seed/candidate pairs
    // (4 seeds x 3 candidates each), far more than the cap below.
    const chunks = [0, 1, 2, 3].map((i) => fixtureChunk(randomUUID(), i, 900 + i));
    await documentStore.writeDocument(tenantID, fixtureDocument(`doc-${randomUUID()}`, chunks));

    const { judge, callCount } = fakeConflictJudge({ disposition: "unresolved", reasoning: "capped-run fixture" });

    const sweep = new ReconciliationSweep({
      reconciliationSource,
      conflictJudge: judge,
      tenantResolver,
      maxJudgmentsPerRun: 2,
      preFilterThreshold: 0, // accept every real candidate PgReconciliationSource returns
      findCandidatesLimit: 10,
      listFactIdsPageSize: 10,
    });

    const summary = await sweep.execute(tenantID);

    // The real pre-filter, scoring real similarity/age/trust signals against
    // real candidates, found MORE than the cap's worth above threshold...
    expect(summary.candidatesAboveThreshold).toBeGreaterThan(2);
    // ...but only ever judged the cap's worth in this one run — the actual
    // acceptance criterion 13 guarantee.
    expect(callCount()).toBe(2);
    expect(summary.judgmentsRun).toBe(2);

    const { rows } = await setupClient.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM fact_conflicts WHERE tenant_id = $1;",
      [tenantID],
    );
    // At most one fact_conflicts row per judged pair — bounded by the same
    // cap (never MORE rows than judgments run). Not asserted as an exact
    // 1:1 count: with four near-identical fixture embeddings, the two
    // capped judgments can legitimately land on the SAME canonical pair
    // discovered from both directions (cosine similarity is symmetric, so
    // A-as-seed-finds-B and B-as-seed-finds-A score identically and can both
    // sort into the top of the cap) — flagConflict's own idempotency guard
    // then correctly collapses that into one row, which is correct
    // behavior, not a bug this test should be fragile against.
    expect(Number(rows[0]!.count)).toBeGreaterThan(0);
    expect(Number(rows[0]!.count)).toBeLessThanOrEqual(2);
  });
});

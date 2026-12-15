// Phase 2 EXIT DEMONSTRATION (docs/plans/plan-phase-2.md "Exit criteria" #4 /
// "Testing requirements — Exit demonstration"; this stage's task brief item
// 4) — a harness, deliberately NOT a new system E2E (the pipeline E2E is
// Phase 3's M1 milestone, per plan-high-level.md's "Testing gates": "Nothing
// else earns an E2E"). Drives the REAL, fully-wired
// `DocumentIngestService.indexDocument` — the same composition this stage
// wires into `apps/server/src/main.ts`'s d.7 step, assembled here by hand so
// this test can assert on it directly — for TWO DIFFERENT TENANTS, over:
//   - a REAL Postgres 16 + pgvector (docker compose `postgres` service)
//   - a REAL `Embedder` (`XenovaEmbedder` — an actual local ONNX model run,
//     same as embedding/'s own Phase-1 integration test)
//   - a REAL `Tokenizer` (`XenovaTokenCounter` — this stage's addition)
//   - a REAL `Enricher` (`LlmEnricher`) backed by a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio — same established
//     pattern as llm-provider/'s own
//     `chat-model/raw-chat-model.integration.test.ts` (no real LM Studio
//     install exists in this environment; the server exercises the real
//     fetch/HTTP/JSON-parsing code path, only the model backend is a
//     stand-in).
//
// PLACEMENT JUDGMENT CALL (see this stage's final report): placed under
// apps/server/ rather than packages/indexing/ because assembling this real
// stack needs `@knowhow/llm-provider` and `@knowhow/llm-usage` (for a real
// `ChatModel`/usage-recording chain behind `Enricher`) — modules `indexing/`
// itself has NO edge to in `tools/module-graph.json` (only
// embedding/enrichment/tenancy). `apps/server` is documented (main.ts's own
// header comment) as "the one place in the repo allowed to import more than
// one package's barrel" — the sole unrestricted edge — so assembling this
// full cross-module stack belongs here, not in a package that would need a
// new (boundary-lint-violating) edge just for a test.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a bug
// (see embedding/'s own integration test's header comment).

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { metrics, trace } from "@opentelemetry/api";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  type DocumentIngest,
  type GraphStore,
  type IndexDocumentInput,
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel, type ChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

// Generous timeouts: first invocation downloads/initializes the real ONNX
// embedding model + tokenizer, well beyond the suite's default 30s
// (vitest.integration.config.ts), especially on a cold cache — same
// reasoning as embedding/'s own integration test.
const MODEL_WARMUP_TIMEOUT_MS = 180_000;

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const RLS_TEST_ROLE = "indexing_exit_demo_rls_role";

/** A minimal OpenAI-compatible `/v1/chat/completions` stub standing in for
 * LM Studio (no real install in this environment) — always returns a fixed,
 * valid Layer-1 `ChunkEnrichment` JSON body, real enough to exercise
 * `LmStudioChatModel`'s actual HTTP/JSON code path for every chunk enriched
 * across both tenants' documents. */
async function startLmStudioStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      void body; // the prompt content isn't asserted on here — only that a well-formed response comes back
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "A summary of this chunk.",
                  intent: "What this chunk is about.",
                  questions: ["What does this chunk cover?", "Why does this matter?"],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the LM Studio stub server to bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function fixtureInput(tenantId: string, content: string): IndexDocumentInput {
  return {
    tenantId,
    source: "exit-demo",
    sourceID: `doc-${randomUUID()}`,
    sourceUrl: null,
    title: "Exit demonstration fixture",
    content,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00Z",
    metadata: {},
    contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
  };
}

describe("Phase 2 exit demonstration — real IndexDocument, two tenants, real stack", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let documentIngest: DocumentIngest;
  let embedder: Embedder;

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST, before opening any Postgres
    // connection (JUDGMENT CALL: a `pg.Client` is a single live TCP
    // connection, unlike `pg.Pool`'s lazy-connect-on-first-query behavior —
    // holding one open and idle for the ~2 minutes a cold-cache ONNX model
    // download can take risks exactly the failure this ordering avoids: an
    // idle connection reset partway through `beforeAll`, e.g. by an
    // intermediate proxy/NAT's idle-connection timeout. Doing the slow,
    // Postgres-independent work up front means the DB connection is only
    // ever held open for fast operations.) ---
    embedder = new XenovaEmbedder();
    await embedder.embed("warm up the embedding pipeline");
    expect(embedder.dimensions).toBe(384); // the same fatal-wiring assertion main.ts makes at boot

    const tokenCounter = await XenovaTokenCounter.create();

    // --- Now the Postgres connection + real migrations/fixtures. ---
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);

    // Defensive reset of every module schema + schema_migrations, shared by
    // each integration/E2E suite that calls the real, TRACKED
    // `runMigrations` — support/schema-reset.ts's header comment carries the
    // full rationale (identity/'s suite's untracked `tenancy.tenant`
    // stand-in, and the "relation ... already exists" desync a stale schema
    // causes once `schema_migrations` is wiped).
    await dropModuleSchemas(setupClient);

    // Real migrations (every module's, in dependency order) via the SAME
    // production migration runner apps/server/src/main.ts calls — proves
    // this harness boots against the real schema, not a hand-copied one.
    await runMigrations(setupClient);

    // Two real tenant rows — both `assertTenantUsable` (indexing/app) and
    // the Postgres adapters' own resolve-then-acquire sequence require a
    // REAL, active `tenancy.tenant` row before any write is allowed.
    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Exit Demo Tenant A', 'active'), ($3, $4, 'Exit Demo Tenant B', 'active')
       ON CONFLICT (id) DO NOTHING`,
      [tenantA, `exit-demo-tenant-a-${tenantA}`, tenantB, `exit-demo-tenant-b-${tenantB}`],
    );

    // Disposable, NOLOGIN role for the cross-tenant RLS assertion below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as every other module's own RLS integration suite
    // (e.g. packages/indexing/src/adapters/postgres/postgres-adapters.integration.test.ts).
    await setupClient.query(`DROP ROLE IF EXISTS ${RLS_TEST_ROLE};`);
    await setupClient.query(`CREATE ROLE ${RLS_TEST_ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON documents, chunks TO ${RLS_TEST_ROLE};`);

    // --- Assemble the REAL composition — the same objects
    // apps/server/src/main.ts's d.1-d.7 wire, constructed here directly so
    // this test can drive and assert on them. ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);

    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "exit-demo-model" });
    // No real OTel SDK is initialized in this harness (unlike main.ts's
    // initOtel()) — @opentelemetry/api's tracer/meter no-op safely with no
    // SDK registered, which is exactly what's wanted here: this test isn't
    // asserting on telemetry.
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("exit-demo"),
      metrics.getMeter("exit-demo"),
    );

    const enricher = new LlmEnricher(chatModel);

    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);

    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);

    // Layer 4's write path (`IndexDocument` -> `GraphStore.upsertEntities`,
    // docs/plans/plan-phase-5.md) requires an injected `GraphStore`. This
    // harness doesn't assert on graph data, but a REAL `AgeGraphStore` is
    // used to keep this file's real-dependencies convention (see header
    // comment) intact.
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);

    documentIngest = new DocumentIngestService({
      chunker,
      enricher,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
    });
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // `DROP OWNED BY` first: this role was GRANTed SELECT on `documents`/
    // `chunks` in beforeAll, so a bare `DROP ROLE` fails ("cannot be dropped
    // because some objects depend on it": the outstanding GRANTs). `DROP
    // OWNED BY` revokes every privilege this role holds (and drops anything
    // it owns, though it owns nothing here) without needing to enumerate the
    // exact grants given above.
    await setupClient.query(`DROP OWNED BY ${RLS_TEST_ROLE};`);
    await setupClient.query(`DROP ROLE IF EXISTS ${RLS_TEST_ROLE};`);

    // Symmetric with the beforeAll reset, and with every other integration
    // suite's own beforeAll/afterAll pairing (rule-testing.md; the CI job's
    // own comment on Gate 5 states the invariant explicitly: "each
    // integration suite creates and drops its own schema/tables in its own
    // beforeAll/afterAll" so that "the database is empty again by the time
    // Gate 6 runs" — Gate 5 (`migrate:apply`), not Gate 3, is solely
    // responsible for the populated schema Gate 6 inspects). This harness
    // calls the real, TRACKED `runMigrations` in beforeAll (unlike every
    // other suite, which applies its own migration untracked/directly), so
    // leaving its output in place would desync `schema_migrations` from
    // reality the moment another suite's own untracked teardown (e.g.
    // indexing/'s own adapter suite dropping `documents`/`chunks`/
    // `embeddings`/`fact_context` in ITS afterAll) removes tables this run
    // already marked "applied" — Gate 5 would then trust the stale bookkeeping
    // and silently skip recreating them. Tearing down everything this
    // harness's `runMigrations` call populated restores the "Gate 3 ends
    // empty" invariant regardless of what else ran in the same job.
    // `runMigrations` walks every module in dependency order, not just the
    // three this harness directly depends on — every module schema plus
    // schema_migrations goes through the shared reset (see
    // support/schema-reset.ts), and the public-schema module tables it also
    // created (indexing's family, llm-usage's ledger, connectors/runtime's
    // `connector_sync_state`) are dropped alongside it here.
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");

    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
    await lmStudio.close();
  });

  it(
    "indexes a document for tenant A with prefix-fused chunks and tenant-tagged embeddings/fact_context",
    async () => {
      const input = fixtureInput(
        tenantA,
        "Knowhow indexes documents from multiple sources. This chunk describes the ingestion pipeline in enough detail to be split into its own unit.",
      );

      const result = await documentIngest.indexDocument(input);

      expect(result.chunksIndexed).toBeGreaterThan(0);

      const { rows: chunkRows } = await setupClient.query<{
        tenant_id: string;
        metadata: { summary?: string; intent?: string; questions?: string[] };
      }>("SELECT tenant_id, metadata FROM chunks WHERE document_id = $1;", [result.documentId]);

      expect(chunkRows.length).toBe(result.chunksIndexed);
      for (const row of chunkRows) {
        expect(row.tenant_id).toBe(tenantA);
        // Prefix-fusion succeeded (the stub LM Studio server answered) —
        // metadata carries the parsed Layer 1 fields, not an empty degrade.
        expect(row.metadata.summary).toBe("A summary of this chunk.");
      }

      const { rows: chunkIdRows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM chunks WHERE document_id = $1;",
        [result.documentId],
      );
      const chunkIds = chunkIdRows.map((r) => r.id);

      const { rows: embeddingRows } = await setupClient.query<{ tenant_id: string; source_type: string }>(
        "SELECT tenant_id, source_type FROM embeddings WHERE source_id = ANY($1::uuid[]);",
        [chunkIds],
      );
      expect(embeddingRows.length).toBe(chunkIds.length);
      for (const row of embeddingRows) {
        expect(row.tenant_id).toBe(tenantA);
        expect(row.source_type).toBe("chunk");
      }

      const { rows: factContextRows } = await setupClient.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM fact_context WHERE subject_id = ANY($1::uuid[]);",
        [chunkIds],
      );
      expect(factContextRows.length).toBe(chunkIds.length);
      for (const row of factContextRows) {
        expect(row.tenant_id).toBe(tenantA);
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "indexes a separate document for tenant B, tagged under tenant B only",
    async () => {
      const input = fixtureInput(tenantB, "A completely different document body belonging to tenant B only.");

      const result = await documentIngest.indexDocument(input);

      expect(result.chunksIndexed).toBeGreaterThan(0);

      const { rows: chunkRows } = await setupClient.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM chunks WHERE document_id = $1;",
        [result.documentId],
      );
      expect(chunkRows.length).toBe(result.chunksIndexed);
      for (const row of chunkRows) {
        expect(row.tenant_id).toBe(tenantB);
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "tenant A cannot observe tenant B's rows under RLS, even though both were written by the same superuser pool",
    async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${RLS_TEST_ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM documents WHERE source = 'exit-demo';",
        );

        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.tenant_id).toBe(tenantA);
        }
      } finally {
        await setupClient.query("COMMIT");
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});

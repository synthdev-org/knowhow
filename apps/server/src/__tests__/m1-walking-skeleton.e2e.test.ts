// M1 walking-skeleton system E2E (docs/plans/plan-phase-3.md "Milestone M1
// — walking skeleton"; the phase's ONE new system E2E per
// docs/rules/rule-testing.md — "E2E tests are fewest ... land exactly when
// their public entry point first exists," never earlier as a substitute for
// unit coverage). Before this phase there was no ingestion entry point to
// exercise end-to-end; `TriggerFullSync` (connectors/runtime/app's ops/
// scheduler-triggered public entry point — the same one apps/server/src/
// main.ts's d.8 constructs) is that entry point now. This test drives it
// directly — a real instance config plus a `TriggerFullSync` call, exactly
// equivalent to a scheduler tick — and reaches into no module's internals
// (rule-testing rule 8).
//
// Real dependencies throughout (no fakes/mocks anywhere in this file):
//   - REAL Postgres 16 + pgvector (docker compose `postgres` service)
//   - REAL `Embedder`/`Tokenizer` (`XenovaEmbedder`/`XenovaTokenCounter` — an
//     actual local ONNX model run, same as the Phase-2 exit-demonstration
//     harness and embedding/'s own integration test)
//   - REAL `Enricher` (`LlmEnricher`) backed by a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio (no real LM Studio
//     install in this environment — same established pattern as
//     indexing-exit-demonstration.integration.test.ts)
//   - REAL `ConfluenceConnector` (packages/connectors/confluence) talking to
//     a local stub HTTP server standing in for the Confluence REST API (no
//     real Confluence credential in this environment — this stage's own
//     brief: "reuse the established Phase-1/2 pattern of a local stand-in
//     server rather than a live Confluence")
//   - REAL connectors/runtime/: `PgSyncStateStore`, `SyncContainer` (via
//     `TriggerFullSync`), `runWholeSourceSweep`
//   - REAL `DocumentIngestService` (indexing/'s `DocumentIngest` port
//     implementation)
//
// PLACEMENT + RUNNER JUDGMENT CALL (this stage's own brief flags both as
// open calls):
//   - Runner: see vitest.integration.config.ts's own comment for why this
//     file is named `*.e2e.test.ts` (not `*.integration.test.ts`, so it
//     stays separately greppable/countable against the phase's "exactly one
//     new E2E" budget) but rides the SAME vitest config as the integration
//     suite (it needs the identical real-Postgres/real-model setup, not a
//     different one).
//   - Placement: under apps/server/, for the same reason the Phase-2
//     exit-demonstration harness is (see that file's own header comment):
//     assembling this full cross-module stack (connectors-runtime +
//     connectors-confluence + indexing + llm-provider + llm-usage +
//     tenancy) needs edges no single package has in
//     tools/module-graph.json — apps/server is documented (main.ts's own
//     header comment) as the one place in the repo allowed to import more
//     than one package's barrel.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a
// bug (see embedding/'s own integration test's header comment).

import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { metrics, trace } from "@opentelemetry/api";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfluenceConnector, type ConfluenceInstanceConfig } from "@knowhow/connectors-confluence";
import {
  PgSyncStateStore,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  TriggerFullSync,
  type Connector,
  type ConnectorInstanceConfig,
  type ConnectorRegistry,
  type SyncStateStore,
} from "@knowhow/connectors-runtime";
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
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel, type ChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import {
  acquireSchemaResetLock,
  dropModuleSchemas,
  releaseSchemaResetLock,
  teardownStep,
} from "./support/schema-reset.js";

// Generous timeouts: first invocation downloads/initializes the real ONNX
// embedding model + tokenizer, well beyond the suite's default 30s
// (vitest.integration.config.ts), especially on a cold cache.
const MODEL_WARMUP_TIMEOUT_MS = 180_000;

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const RLS_TEST_ROLE = "m1_walking_skeleton_rls_role";
const CONNECTOR_INSTANCE_KEY = "e2e-confluence";
const CONTAINER_KEY = "ARCH";
const API_TOKEN = "e2e-confluence-token";

interface StubPage {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly when: string;
}

/** A minimal stand-in for Confluence's `/rest/api/content/search` endpoint
 *  (no real Confluence credential in this environment — mirrors
 *  connectors/confluence's own recorded-response contract test's stub
 *  server). `pages` is mutable via `setPages` so the deletion-sweep
 *  scenario can simulate a page disappearing from the live enumeration
 *  between two `fetchAll` calls, without restarting the server or the
 *  connector. */
async function startConfluenceStub(
  spaceKey: string,
  initialPages: readonly StubPage[],
): Promise<{ baseUrl: string; setPages: (pages: readonly StubPage[]) => void; close: () => Promise<void> }> {
  let pages = initialPages;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.headers.authorization !== `Bearer ${API_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    if (url.pathname !== "/rest/api/content/search") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "not found" }));
      return;
    }

    const results = pages.map((page) => ({
      id: page.id,
      type: "page",
      status: "current",
      title: page.title,
      space: { key: spaceKey },
      version: { number: 1, when: page.when },
      body: { storage: { value: page.body } },
      _links: { webui: `/spaces/${spaceKey}/pages/${page.id}/${encodeURIComponent(page.title)}` },
    }));

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results, size: results.length, start: 0, limit: 100, _links: {} }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the Confluence stub server to bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    setPages: (next) => {
      pages = next;
    },
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** Same fixed-response LM Studio stand-in as
 *  indexing-exit-demonstration.integration.test.ts — always returns a
 *  well-formed Layer-1 `ChunkEnrichment` JSON body, real enough to exercise
 *  `LmStudioChatModel`'s actual HTTP/JSON code path. */
async function startLmStudioStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      void body;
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
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

const PAGE_ARCHITECTURE_RUNBOOK: StubPage = {
  id: "201",
  title: "Runbook",
  body: "<p>How to run the indexing pipeline end to end, described in enough detail to fill its own chunk.</p>",
  when: "2026-06-01T10:00:00.000Z",
};

const PAGE_DEPRECATED_NOTES: StubPage = {
  id: "202",
  title: "Deprecated Notes",
  body: "<p>This page will be reported as gone from the live set during the sweep scenario below.</p>",
  when: "2026-06-02T10:00:00.000Z",
};

describe("M1 walking skeleton — TriggerFullSync end-to-end through indexing, real Postgres + pgvector", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let confluenceStub: { baseUrl: string; setPages: (pages: readonly StubPage[]) => void; close: () => Promise<void> };
  let triggerFullSync: TriggerFullSync;
  let embedder: Embedder;

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST, before opening any Postgres
    // connection — same ordering rationale as the Phase-2 exit-demonstration
    // harness (a `pg.Client` held open and idle for a multi-minute cold-cache
    // model download risks an idle-connection reset). ---
    embedder = new XenovaEmbedder();
    await embedder.embed("warm up the embedding pipeline");
    expect(embedder.dimensions).toBe(384);

    const tokenCounter = await XenovaTokenCounter.create();

    // --- Now the Postgres connection + real migrations/fixtures. ---
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);

    // Same defensive reset as every other integration/E2E suite in this repo
    // that calls the real, TRACKED `runMigrations` — see
    // support/schema-reset.ts for the full rationale.
    await dropModuleSchemas(setupClient);

    // Real migrations (every module's, in dependency order) via the SAME
    // production migration runner apps/server/src/main.ts calls — proves
    // this harness boots against the real schema, including connectors/
    // runtime's `connector_sync_state` (new this phase), not a hand-copied
    // one.
    await runMigrations(setupClient);

    await setupClient.query(
      `INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M1 Tenant A', 'active'), ($3, $4, 'M1 Tenant B', 'active')
       ON CONFLICT (id) DO NOTHING`,
      [tenantA, `m1-tenant-a-${tenantA}`, tenantB, `m1-tenant-b-${tenantB}`],
    );

    // Disposable, NOLOGIN role for the cross-tenant RLS assertion below —
    // same convention as every other module's own RLS integration suite.
    await setupClient.query(`DROP ROLE IF EXISTS ${RLS_TEST_ROLE};`);
    await setupClient.query(`CREATE ROLE ${RLS_TEST_ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON documents, chunks TO ${RLS_TEST_ROLE};`);

    // --- Assemble the REAL composition — the same objects
    // apps/server/src/main.ts's d.1-d.8 wire, constructed here directly so
    // this test can drive and assert on them (same pattern as the Phase-2
    // exit-demonstration harness). ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);

    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "m1-e2e-model" });
    // No real OTel SDK is initialized in this harness — @opentelemetry/api's
    // tracer/meter no-op safely with no SDK registered (this test isn't
    // asserting on telemetry).
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("m1-e2e"),
      metrics.getMeter("m1-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);

    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);

    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);

    // Layer 4's write path (`IndexDocument` -> `GraphStore.upsertEntities`,
    // docs/plans/plan-phase-5.md) requires an injected `GraphStore`. This M1
    // E2E doesn't assert on graph data, but a REAL `AgeGraphStore` is used
    // rather than a fake to keep this suite's "no fakes/mocks anywhere in
    // this file" guarantee (this file's own header comment) intact.
    const graphStore: GraphStore = new AgeGraphStore({ default: pool }, tenantResolver);
    const enrichmentLayerConfigResolver = new PgEnrichmentLayerConfigStore({ default: pool }, tenantResolver);
    const containerIndexingPolicyResolver = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);

    const documentIngest: DocumentIngest = new DocumentIngestService({
      chunker,
      enricher,
      embedder,
      tenantResolver,
      documentStore,
      graphStore,
      containerIndexingPolicyResolver,
    });

    // --- connectors/runtime + connectors/confluence, wired exactly like
    // apps/server/src/main.ts's d.8. ---
    confluenceStub = await startConfluenceStub(CONTAINER_KEY, [PAGE_ARCHITECTURE_RUNBOOK, PAGE_DEPRECATED_NOTES]);

    const confluenceInstanceConfig: ConfluenceInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenantA,
      baseUrl: confluenceStub.baseUrl,
      apiToken: API_TOKEN,
      containers: [{ containerKey: CONTAINER_KEY, mode: "space" }],
    };
    const confluenceConnector = new ConfluenceConnector([confluenceInstanceConfig]);

    const connectorRegistry: ConnectorRegistry = new Map<string, Connector>([["confluence", confluenceConnector]]);

    const syncStateStore: SyncStateStore = new PgSyncStateStore({ default: pool }, tenantResolver);

    const runtimeInstanceConfig: ConnectorInstanceConfig = {
      connectorInstance: CONNECTOR_INSTANCE_KEY,
      tenantId: tenantA,
      source: "confluence",
      defaultContextDefaults: { scopes: [], trustTier: 2, sensitivity: "internal" },
      containers: [
        {
          containerKey: CONTAINER_KEY,
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          contextDefaultsOverride: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        },
      ],
    };

    triggerFullSync = new TriggerFullSync({
      connectorRegistry,
      syncStateStore,
      documentIngest,
      tenantResolver,
      instanceSource: new StaticConnectorInstanceSource([runtimeInstanceConfig]),
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // Each step is independently guarded (support/schema-reset.ts's
    // `teardownStep`): if `beforeAll` failed partway through (e.g. before
    // creating RLS_TEST_ROLE, or before assigning lmStudio/confluenceStub),
    // the corresponding step here would throw and — unguarded — abort every
    // step after it, including the table drops every OTHER suite on this
    // shared Postgres instance depends on. See that helper's doc comment.
    await teardownStep("DROP OWNED BY test role", () => setupClient.query(`DROP OWNED BY ${RLS_TEST_ROLE};`));
    await teardownStep("DROP test role", () => setupClient.query(`DROP ROLE IF EXISTS ${RLS_TEST_ROLE};`));

    // Restores the "database ends empty" invariant every integration suite
    // in this repo relies on (see support/schema-reset.ts) — this harness's
    // `runMigrations` call walks every module in dependency order, including
    // connectors/runtime's `connector_sync_state`, so the public-schema
    // module tables must be torn down here too.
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
    await teardownStep("lmStudio.close", () => lmStudio.close());
    await teardownStep("confluenceStub.close", () => confluenceStub.close());
  });

  it(
    "syncs a configured Confluence space end-to-end into tenant-isolated, prefix-fused, embedded chunks",
    async () => {
      await triggerFullSync.execute(tenantA, "confluence");

      const { rows: documentRows } = await setupClient.query<{ id: string; tenant_id: string; source_id: string }>(
        "SELECT id, tenant_id, source_id FROM documents WHERE tenant_id = $1 AND source = 'confluence' ORDER BY source_id;",
        [tenantA],
      );

      expect(documentRows.map((r) => r.source_id)).toEqual([
        `${CONNECTOR_INSTANCE_KEY}:201`,
        `${CONNECTOR_INSTANCE_KEY}:202`,
      ]);

      for (const doc of documentRows) {
        expect(doc.tenant_id).toBe(tenantA);

        const { rows: chunkRows } = await setupClient.query<{
          id: string;
          tenant_id: string;
          metadata: { summary?: string };
        }>("SELECT id, tenant_id, metadata FROM chunks WHERE document_id = $1;", [doc.id]);

        expect(chunkRows.length).toBeGreaterThan(0);
        for (const chunk of chunkRows) {
          expect(chunk.tenant_id).toBe(tenantA);
          // Layer 1 prefix-fusion succeeded (the stub LM Studio server
          // answered) — metadata carries the parsed fields, not an empty
          // degrade.
          expect(chunk.metadata.summary).toBe("A summary of this chunk.");
        }

        const chunkIds = chunkRows.map((r) => r.id);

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
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it("a cross-tenant read (tenant B) sees none of tenant A's synced rows under RLS", async () => {
    await setupClient.query("BEGIN");
    try {
      await setupClient.query(`SET LOCAL ROLE ${RLS_TEST_ROLE};`);
      await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

      const { rows } = await setupClient.query<{ tenant_id: string }>(
        "SELECT tenant_id FROM documents WHERE source = 'confluence';",
      );

      expect(rows).toEqual([]);
    } finally {
      await setupClient.query("COMMIT");
    }
  });

  it(
    "sweeps out a page the stub Confluence server no longer reports as live",
    async () => {
      // Simulate the source reporting page 202 as gone between two
      // fetchAll calls (docs/plans/plan-phase-3.md "Sweep-diff deletion" —
      // the whole-source union sweep + DeleteDocument backstop).
      confluenceStub.setPages([PAGE_ARCHITECTURE_RUNBOOK]);

      await triggerFullSync.execute(tenantA, "confluence");

      const { rows } = await setupClient.query<{ source_id: string }>(
        "SELECT source_id FROM documents WHERE tenant_id = $1 AND source = 'confluence';",
        [tenantA],
      );

      expect(rows.map((r) => r.source_id)).toEqual([`${CONNECTOR_INSTANCE_KEY}:201`]);

      // DeleteDocument does a real DELETE (chunks ON DELETE CASCADE fires;
      // embeddings/fact_context are deleted explicitly first — see
      // indexing/'s DocumentStore.deleteDocument doc comment) — confirm
      // page 202's chunks are actually gone, not merely unlinked from
      // `documents`.
      const { rows: orphanChunkRows } = await setupClient.query(
        "SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2;",
        [tenantA, `${CONNECTOR_INSTANCE_KEY}:202`],
      );
      expect(orphanChunkRows).toEqual([]);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});

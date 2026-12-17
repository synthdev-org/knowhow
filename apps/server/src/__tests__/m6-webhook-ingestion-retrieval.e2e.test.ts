// M6 webhook-ingestion-retrieval system E2E — the ONE blocking gap an
// independent verification pass found in the already-committed
// docs/plans/plan-deliver-webhook-connector.md delivery: neither
// packages/connectors/webhook/src/adapters/http/webhook-connector.e2e.test.ts
// (stops at "the mapped event lands in connector_push_inbox") nor
// apps/server/src/__tests__/webhook-connector-composition.integration.test.ts
// (drains against a FAKE `documentIngest`) ever proves the spec's own stated
// definition of done: spec-webhook-connector.md's Testing plan, Acceptance
// scenario 1 — "the mapped document is retrievable via MCP search once the
// drain loop delivers it" — and plan-deliver-webhook-connector.md's Phase 2
// handoff, which explicitly reserves that exact proof for "the module's own
// E2E." This file is that E2E, driven through real indexing/ -> search/ ->
// mcp-server/, never a fake.
//
// The end-to-end path this test drives:
//   1. Provision a real tenant via tenancy/app's `ProvisionTenant` (never raw
//      SQL against tenancy/'s internals — rule-testing rule 8), same as the
//      M2 MVP-retrieval E2E.
//   2. Create a real webhook container via connectors/webhook/app's
//      `CreateWebhookContainer` (real `PgWebhookContainerStore`), with a
//      `fieldMapping` matching the JSON body this test POSTs, and
//      distinctive fact-context defaults (scopes/trustTier/sensitivity) so
//      the retrieval assertions below can prove those defaults, not just any
//      defaults, flowed through to the indexed chunk.
//   3. Issue a real webhook token via identity/app's real
//      `PgWebhookTokenIssuer`.
//   4. Stand up a REAL, actually-listening `createWebhookReceiverServer`
//      (from @knowhow/connectors-webhook's barrel), wired with a real
//      `ReceiveWebhook` — itself wired with a real `WebhookTokenResolver`
//      (identity/), the real `PgWebhookContainerStore` from step 2, and a
//      real `IngestPushEvent` (connectors-runtime/) bound to a real
//      `PgPushInboxStore`.
//   5. A real HTTP POST (plain `fetch`) to that listening server, with the
//      real token in the URL path — assert `202`.
//   6. Invoke a real `DeliverPushEvents` (connectors-runtime/) directly —
//      ONE `.execute()` call, no sleeps/polling (rule-testing rule 6: this
//      is a deterministic single invocation, not waiting on a background
//      scheduler tick) — wired with the SAME real indexing
//      `DocumentIngestService` the M2 E2E already constructs (chunker,
//      LlmEnricher over a real InstrumentedChatModel/LmStudioChatModel
//      against a local LM Studio stub, XenovaEmbedder, real
//      PgDocumentStore/AgeGraphStore).
//   7. Assert the row is gone from `connector_push_inbox` after delivery
//      (delivered, not parked).
//   8. Present a real API key (issued via identity/app's `IssueApiKey`,
//      exactly as the M2 E2E does — the retrieval side goes through the
//      real, fully-wired `/mcp` HTTP transport + a real MCP client, never a
//      direct `search/app` call, since "retrievable via MCP search" is the
//      literal spec wording) to call `knowhow_search` for content from the
//      ingested document, and assert the returned `fact_context` matches the
//      webhook container's configured scopes/trustTier/sensitivity — the
//      whole point of this scenario (spec-webhook-connector.md's "Effective
//      document identity" and Testing plan Acceptance scenario 1).
//
// Real dependencies throughout (no fakes/mocks anywhere in this file, same
// discipline as the M1/M2 E2Es):
//   - REAL Postgres 16 + pgvector (docker compose `postgres` service).
//   - REAL `Embedder`/`Tokenizer` (`XenovaEmbedder`/`XenovaTokenCounter`).
//   - REAL `Enricher`+`QueryRewriter` (`LlmEnricher`) over a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio (the exact M2 stub,
//     copied verbatim per this task's instruction to reuse M2's wiring
//     blocks rather than reinvent them).
//   - REAL `connectors/webhook/` — `PgWebhookContainerStore`,
//     `CreateWebhookContainer`, `ReceiveWebhook`, `createWebhookReceiverServer`.
//   - REAL `identity/` — `PgWebhookTokenIssuer`, `WebhookTokenResolver`,
//     `PgWebhookTokenStore`, and (for the retrieval side) `IssueApiKey`/
//     `PgApiKeyIssuer`/`ApiKeyResolver`/`PgApiKeyStore`.
//   - REAL `connectors/runtime/` — `IngestPushEvent`, `DeliverPushEvents`,
//     `PgPushInboxStore`.
//   - REAL `indexing/` — `DocumentIngestService`, `PgDocumentStore`,
//     `AgeGraphStore`, `PgIndexQuery`.
//   - REAL `search/` — `Search`, `QueryPlanner`, `RankingPolicy`,
//     `RuleBasedClassifier`.
//   - REAL `mcp-server/` HTTP transport (`createMcpServer`) + a REAL MCP
//     client (`@modelcontextprotocol/sdk`) driving it over a real TCP socket.
//   - REAL `tenancy/` — `PgTenantResolver`/`PgTenantProvisioner`.
//
// PLACEMENT/RUNNER: named `*.e2e.test.ts` (separately greppable/countable,
// per rule-testing.md's "E2E tests are fewest"), rides the same real-
// Postgres/real-model vitest config the M1/M2/M3/M4/M5 E2Es already use
// (vitest.integration.config.ts), and lives under apps/server/ because
// assembling this full cross-module stack (connectors/webhook + connectors/
// runtime + identity + indexing + search + mcp-server + tenancy) needs edges
// no single package has in tools/module-graph.json — apps/server is the one
// place allowed to import more than one package's barrel.
//
// Per docs/rules/rule-testing.md rule 8 ("E2E tests only exercise public
// entry points") and this task's own framing: the webhook receiver is a
// genuinely new public entry point that no existing E2E enters through, so
// exactly one new system E2E is justified here. This test deliberately does
// NOT re-derive connector-agnostic correctness (embedding/enrichment/ranking)
// that M1/M2 already cover, nor the auth/mapping-edge-case coverage the
// module's own unit/integration suites already provide (rule-testing's
// "integration tests duplicating unit-test assertions" red flag) — it stays
// focused on proving the webhook-specific path end-to-end, from a real POST
// through to a real MCP search hit.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a bug.

import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { metrics, trace } from "@opentelemetry/api";
import { Client as PgClientImpl, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createWebhookReceiverServer,
  CreateWebhookContainer,
  PgWebhookContainerStore,
  ReceiveWebhook,
  WebhookSigningSecretCipher,
} from "@knowhow/connectors-webhook";
import {
  DeliverManifestReconciliations,
  DeliverPushEvents,
  EnqueueManifestReconciliation,
  IngestPushEvent,
  PgManifestReconciliationStore,
  PgPushInboxStore,
  qualifySourceId,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  type TenantPoolMap,
} from "@knowhow/connectors-runtime";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import { XenovaReranker, type Reranker } from "@knowhow/reranking";
import { LlmEnricher } from "@knowhow/enrichment";
import {
  ApiKeyResolver,
  IssueApiKey,
  PgApiKeyIssuer,
  PgApiKeyStore,
  PgWebhookTokenIssuer,
  PgWebhookTokenLister,
  PgWebhookTokenStore,
  WebhookTokenResolver,
  type IdentityResolver,
} from "@knowhow/identity";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  type ContextDefaults,
  type DocumentIngest,
  type GraphStore,
  type IndexQuery,
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel, type ChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { createMcpServer } from "@knowhow/mcp-server";
import {
  GetRef,
  GetRelated,
  QueryPlanner,
  RankingPolicy,
  RuleBasedClassifier,
  Search,
} from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import type { PgClient } from "../bootstrap/platform-bootstrap.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import {
  acquireSchemaResetLock,
  dropModuleSchemas,
  releaseSchemaResetLock,
  teardownStep,
} from "./support/schema-reset.js";

// Generous timeout: first invocation downloads/initializes the real ONNX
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

/**
 * Extends the M1 walking-skeleton E2E's fixed-response LM Studio stand-in
 * (copied verbatim from the M2 E2E's own copy, per this task's instruction
 * to reuse M2's wiring blocks rather than reinvent them) to answer BOTH
 * shapes `LlmEnricher` can request: Layer 1's prefix-fusion
 * `{summary, intent, questions}` (indexing-time) and Layer 5's HyDE
 * `{answer}` (search-time). Distinguished by the literal `{"answer"` marker
 * `buildLayer5Prompt` embeds in its instructions.
 */
async function startLmStudioStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      let prompt = "";
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> };
        prompt = parsed.messages?.[0]?.content ?? "";
      } catch {
        prompt = "";
      }

      const isHydePrompt = prompt.includes('{"answer"');
      const content = isHydePrompt
        ? JSON.stringify({
            answer:
              "The rollback runbook explains how to revert a bad deployment by re-pointing traffic at the previous known-good release.",
          })
        : JSON.stringify({
            summary: "A summary of this chunk.",
            intent: "What this chunk is about.",
            questions: ["What does this chunk cover?", "Why does this matter?"],
          });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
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

/** Module schemas plus this suite's tables in `public`. */
async function resetSchema(setupClient: PgClient): Promise<void> {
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
}

/** A tick later than every enqueue before it. `next_attempt_at` is the database's
 *  `now()` in microseconds; a `Date` truncated to the same millisecond sorts
 *  before it, so a drain started right after a `202` could skip that row. */
const NEXT_TICK = { now: () => new Date(Date.now() + 1) };

describe("M6 webhook ingestion -> retrieval — real POST -> real drain -> real IndexDocument -> real /mcp search", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClientImpl(PG_CONNECTION);

  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let webhookReceiver: { server: Server; close: () => Promise<void> };
  let mcpServer: { server: Server; close: () => Promise<void> };
  let mcpBaseURL: URL;
  let rawApiKeyToken: string;
  let containerId: string;
  let pushInboxStore: PgPushInboxStore;
  let tenantA: string;
  // plan-webhook-completion.md Phase 4 — hoisted (unlike most of this
  // beforeAll's other locals) so the new manifest-reconciliation `it()`
  // below can reuse the SAME real DocumentIngestService instance (real
  // embedder/enricher/chunker/graphStore) rather than re-constructing the
  // whole chain a second time — cheap wrapper objects like
  // PgWebhookContainerStore/PgTenantResolver are reconstructed locally in
  // that test instead, straight from `pool` (already outer-scope).
  let documentIngest: DocumentIngest;

  const WEBHOOK_CONTAINER_SCOPES = ["ops-runbooks"];
  const WEBHOOK_CONTAINER_TRUST_TIER = 1 as const;
  // "internal" (not e.g. "restricted") to match the retrieval-side API key's
  // accessLevel below ("internal", same convention as the M2 E2E) —
  // isSensitivityWithinAccess (packages/indexing/src/domain/index-query-
  // filters.ts) hard-filters out any row whose sensitivity ranks above the
  // caller's accessLevel, so a caller reading at "internal" could never see
  // a "restricted" document. Still distinctive from M2's own "internal"+
  // trustTier 2 default via WEBHOOK_CONTAINER_TRUST_TIER (1, not 2) and
  // WEBHOOK_CONTAINER_SCOPES, so this assertion still proves the webhook
  // container's OWN configured defaults flowed through, not just any
  // defaults.
  const WEBHOOK_CONTAINER_SENSITIVITY = "internal" as const;

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST (same ordering rationale as the
    // M1/M2 E2Es: a `pg.Client` held open and idle for a multi-minute
    // cold-cache model download risks an idle-connection reset). ---
    const embedder: Embedder = new XenovaEmbedder();
    const reranker: Reranker = new XenovaReranker(); // rerankEnabled left unset below -> lazy pipeline never loads
    await embedder.embed("warm up the embedding pipeline");
    expect(embedder.dimensions).toBe(384);
    const tokenCounter = await XenovaTokenCounter.create();

    // --- Now the Postgres connection + real migrations. ---
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Not only the module schemas: an interrupted run or `migrate:apply` leaves
    // `public` tables behind, and `runMigrations` then fails on "already exists".
    await resetSchema(setupClient);
    await runMigrations(setupClient);

    // --- Step 1: provision a real tenant through tenancy/app's own public
    // management use case (rule-testing rule 8 — never raw SQL). ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const issueApiKey = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });

    const tenantKey = `m6-e2e-tenant-${randomUUID()}`;
    const provisioned = await provisionTenant.execute({ key: tenantKey, name: "M6 E2E Tenant" });
    tenantA = provisioned.tenant.id;
    expect(provisioned.created).toBe(true);
    expect(provisioned.tenant.status).toBe("active");

    // Real API key for the RETRIEVAL side (mirrors the M2 E2E exactly — the
    // webhook token's resolved Principal carries a fixed 'public' floor never
    // consumed downstream, per spec-webhook-connector.md's "Auth" section, so
    // this test presents an ordinary API-key Principal for knowhow_search,
    // same as every other MCP consumer).
    const issued = await issueApiKey.execute({
      tenantId: tenantA,
      accessLevel: "internal",
      subject: "m6-e2e-agent",
    });
    rawApiKeyToken = issued.token;

    // --- Real ChatModel over the LM Studio stub (copied verbatim from M2). ---
    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "m6-e2e-model" });
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("m6-e2e"),
      metrics.getMeter("m6-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);

    const tokenizer = new EmbeddingTokenizer(tokenCounter);
    const chunker = new DefaultChunker(tokenizer);
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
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

    // --- Step 2: real webhook container via connectors/webhook/app's real
    // CreateWebhookContainer/PgWebhookContainerStore. fieldMapping matches
    // the JSON body this test POSTs below. Distinctive fact-context
    // defaults (scopes/trustTier/sensitivity) so the retrieval assertions
    // can prove THESE defaults flowed through, not just any defaults. ---
    const webhookContainerStore = new PgWebhookContainerStore(pool);
    // plan-webhook-completion.md Phase 2 — shared by CreateWebhookContainer
    // and ReceiveWebhook below, mirroring main.ts's own one-instance
    // convention; this suite never configures a signing secret.
    const webhookSigningSecretCipher = new WebhookSigningSecretCipher({ key: Buffer.alloc(32, 6) });
    const createWebhookContainer = new CreateWebhookContainer({ webhookContainerStore, signingSecretCipher: webhookSigningSecretCipher });
    const container = await createWebhookContainer.execute({
      tenantId: tenantA,
      name: "M6 E2E Zapier-style feed",
      fieldMapping: { sourceId: "data.id", content: "data.body", title: "data.subject" },
      format: "markdown",
      scopes: WEBHOOK_CONTAINER_SCOPES,
      trustTier: WEBHOOK_CONTAINER_TRUST_TIER,
      sensitivity: WEBHOOK_CONTAINER_SENSITIVITY,
    });
    containerId = container.id;

    // --- Step 3: real webhook token via identity/app's real
    // PgWebhookTokenIssuer. ---
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool);
    const issuedWebhookToken = await webhookTokenIssuer.issue({ tenantId: tenantA, containerId });

    // --- Step 4: real, actually-listening receiver wired with a real
    // ReceiveWebhook (real WebhookTokenResolver, the real
    // webhookContainerStore above, a real IngestPushEvent bound to a real
    // PgPushInboxStore). ---
    const webhookTokenStore = new PgWebhookTokenStore(pool);
    const webhookTokenResolver: IdentityResolver = new WebhookTokenResolver(webhookTokenStore, tenantResolver);

    const pools: TenantPoolMap = { default: pool };
    pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const ingestPushEvent = new IngestPushEvent({ pushInboxStore });

    // plan-webhook-completion.md Phase 4 — the SAME manifestReconciliationStore
    // + EnqueueManifestReconciliation pair main.ts's own d.8b wiring uses;
    // shared with the manifest-reconciliation `it()` below via a fresh,
    // equally-real PgManifestReconciliationStore over the same `pool`
    // (cheap, stateless — no need to hoist the instance itself).
    const manifestReconciliationStore = new PgManifestReconciliationStore(pools, tenantResolver);
    const enqueueManifestReconciliation = new EnqueueManifestReconciliation({ manifestReconciliationStore });

    const receiveWebhook = new ReceiveWebhook({
      identityResolver: webhookTokenResolver,
      webhookContainerStore,
      ingestPushEvent,
      clock: SYSTEM_CLOCK,
      batch: { enabled: true, maxItems: 100 },
      signingSecretCipher: webhookSigningSecretCipher,
      enqueueManifestReconciliation,
      manifest: { maxItems: 5000 },
    });

    webhookReceiver = createWebhookReceiverServer({ receiveWebhook });
    await new Promise<void>((resolve) => webhookReceiver.server.listen(0, "127.0.0.1", resolve));
    const webhookAddress = webhookReceiver.server.address() as AddressInfo;

    // --- Step 5: a real HTTP POST, over a real TCP socket, with the real
    // token in the URL path. ---
    const postResponse = await fetch(
      `http://127.0.0.1:${webhookAddress.port}/webhooks/incoming/${issuedWebhookToken.token}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          data: {
            id: "rollback-runbook-1",
            subject: "Rollback Runbook",
            body: "The rollback runbook explains how to revert a bad deployment by re-pointing traffic at the previous known-good release, in enough detail to fill its own chunk of content for retrieval testing.",
          },
        }),
      },
    );
    expect(postResponse.status).toBe(202);
    expect(await postResponse.json()).toEqual({ status: "accepted" });

    // --- Step 6: a real DeliverPushEvents, invoked directly ONCE (no
    // sleeps/polling — rule-testing rule 6: this is a deterministic single
    // invocation, not waiting on a background scheduler tick), wired with
    // the SAME real documentIngest constructed above. resolveContextDefaults
    // re-resolves the container's CURRENT fact-context defaults, exactly as
    // main.ts's own d.8b composition-root wiring does (this test already
    // knows tenantA directly, so it looks the container up straightforwardly
    // rather than needing main.ts's own listPendingContainerRefs bridge,
    // which exists there only because the composition root doesn't have a
    // tenantId in hand at that point). ---
    const resolveContextDefaults = async (containerRef: string): Promise<ContextDefaults> => {
      const found = await webhookContainerStore.findById(tenantA, containerRef);
      if (!found) {
        throw new Error(`webhook_container "${containerRef}" not found for tenant "${tenantA}"`);
      }
      return { scopes: [...found.scopes], trustTier: found.trustTier, sensitivity: found.sensitivity };
    };

    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest,
      resolveContextDefaults,
      clock: NEXT_TICK,
      randomSource: SYSTEM_RANDOM_SOURCE,
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
    });

    await deliverPushEvents.execute();

    // --- Step 7: the row is gone from connector_push_inbox — delivered, not
    // parked. ---
    const stillDue = await pushInboxStore.claimDue(tenantA, containerId, new Date());
    expect(stillDue).toHaveLength(0);

    // --- Step 8 setup: the REAL read path + REAL mcp-server transport (the
    // same objects apps/server/src/main.ts's d.9-d.10 wire), same pattern as
    // the M2 E2E. ---
    const indexQuery: IndexQuery = new PgIndexQuery({ default: pool }, tenantResolver, graphStore);
    const queryPlanner = new QueryPlanner(new RuleBasedClassifier());
    const rankingPolicy = new RankingPolicy();

    const searchUseCase = new Search({
      embedder,
      queryRewriter: enricher,
      indexQuery,
      queryPlanner,
      rankingPolicy,
      reranker,
    });
    const getRefUseCase = new GetRef({ indexQuery });
    const getRelatedUseCase = new GetRelated({ indexQuery });

    const apiKeyStore = new PgApiKeyStore(pool);
    const apiKeyResolver: IdentityResolver = new ApiKeyResolver(apiKeyStore, tenantResolver);

    mcpServer = createMcpServer(
      {
        search: searchUseCase,
        getRef: getRefUseCase,
        getRelated: getRelatedUseCase,
        identityResolver: apiKeyResolver,
        ...TEST_TOON_MCP_DEPS,
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => mcpServer.server.listen(0, "127.0.0.1", resolve));
    const mcpAddress = mcpServer.server.address() as AddressInfo;
    mcpBaseURL = new URL(`http://127.0.0.1:${mcpAddress.port}/mcp`);
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // Each step is independently guarded (support/schema-reset.ts's
    // `teardownStep`) — a `beforeAll` failure that left one of these
    // handles unassigned must not abort the table drops every OTHER suite
    // on this shared Postgres instance depends on. See that helper's doc
    // comment.
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await teardownStep("webhookReceiver.close", () => webhookReceiver.close());
    await teardownStep("lmStudio.close", () => lmStudio.close());

    // Restores the "database ends empty" invariant every integration/E2E
    // suite in this repo relies on (support/schema-reset.ts's own doc
    // comment: module-owned tables in the public schema — indexing's,
    // llm-usage's, connectors-runtime's, connectors/webhook's — are each
    // suite's own responsibility to drop, alongside dropModuleSchemas).
    await resetSchema(setupClient);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  it(
    "a webhook-ingested document is retrievable via knowhow_search over the real /mcp transport, carrying the container's configured fact_context",
    async () => {
      const client = new Client({ name: "m6-e2e-client", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
        requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
      });

      await client.connect(transport);
      try {
        const result = await client.callTool({
          name: "knowhow_search",
          arguments: { query: "How do I roll back a bad deployment?" },
        });

        expect(result.isError).not.toBe(true);
        const textBlock = (result.content as Array<{ type: string; text?: string }>).find(
          (block) => block.type === "text",
        );
        expect(textBlock?.text).toBeDefined();

        const parsed = JSON.parse(textBlock!.text!) as {
          results: Array<{
            ref: string;
            content: string;
            fact_context: { sensitivity: string; trust_tier: number; scopes?: string[] } | null;
          }>;
        };

        expect(parsed.results.length).toBeGreaterThan(0);
        const [firstResult] = parsed.results;
        expect(firstResult).toBeDefined();
        expect(firstResult!.ref).toMatch(/^chunk:/);
        expect(firstResult!.content).toContain("rollback");

        // The whole point of this scenario (spec-webhook-connector.md's
        // "Effective document identity" + Testing plan Acceptance scenario
        // 1): the retrieved chunk's fact_context matches THIS webhook
        // container's configured defaults, not just any defaults.
        expect(firstResult!.fact_context).not.toBeNull();
        expect(firstResult!.fact_context?.sensitivity).toBe(WEBHOOK_CONTAINER_SENSITIVITY);
        expect(firstResult!.fact_context?.trust_tier).toBe(WEBHOOK_CONTAINER_TRUST_TIER);
      } finally {
        await client.close();
      }
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  // plan-webhook-completion.md Phase 4 — the ONE new E2E across all four
  // phases of that plan (Phase 1: batch payloads; Phase 2: HMAC signature
  // verification; Phase 3: manifest-reconciliation kernel; Phase 4: this
  // module's own piece). Placed HERE, not in
  // packages/connectors/webhook/src/adapters/http/webhook-connector.e2e.test.ts
  // (which already has two `it()`s) — a DELIBERATE deviation from that
  // file's literal name in the plan text, because the acceptance criterion
  // ("the omitted document is gone from a subsequent MCP search") needs
  // real indexing/ -> search/ -> mcp-server/ wiring, which that file's own
  // header comment explicitly says it stops short of ("Phase 4 re-runs this
  // same scenario against the fully wired deployment rather than authoring
  // a new test") — this file is that fully wired deployment. Reuses this
  // suite's own heavy `beforeAll` fixtures (embedder warmup, LM Studio stub,
  // tenant, real MCP server/client, the SAME `documentIngest` instance) —
  // constructing a second whole stack here would duplicate that expensive
  // setup for no benefit.
  //
  // Real POST (HMAC-signed — fullSyncEnabled requires a signing secret) ->
  // real drain (DeliverPushEvents) -> a SECOND real POST, a `full_sync`
  // manifest naming only one of the two now-indexed documents -> a direct,
  // deterministic `DeliverManifestReconciliations.execute()` call (no
  // polling/sleeps — rule-testing rule 6), mirroring exactly how this same
  // file's `beforeAll` already calls `DeliverPushEvents.execute()` directly
  // (see that block's own comment). Asserts the omitted document is gone
  // from a subsequent real `knowhow_search` call and
  // `lastReconciliationDeletedCount` reads `1`.
  it(
    "a full_sync manifest naming only one of two indexed documents deletes the omitted one, provable via a subsequent knowhow_search call, with the health surface reflecting the completed count",
    async () => {
      const tenantResolver = new PgTenantResolver(pool);
      const webhookContainerStore = new PgWebhookContainerStore(pool);
      const pools: TenantPoolMap = { default: pool };
      const manifestReconciliationStore = new PgManifestReconciliationStore(pools, tenantResolver);
      const pushInboxStoreForManifest = new PgPushInboxStore(pools, tenantResolver);

      const SIGNING_SECRET = "sixteen-character-secret-value-for-manifest-e2e";
      const SIGNING_HEADER = "x-webhook-signature";
      // Same literal key `beforeAll`'s own webhookSigningSecretCipher uses
      // (`Buffer.alloc(32, 6)`) — AES-256-GCM is stateless/keyed only by
      // material, so a second instance with the same key bytes decrypts
      // whatever the first encrypts; no need to hoist the actual instance.
      const signingSecretCipher = new WebhookSigningSecretCipher({ key: Buffer.alloc(32, 6) });
      const createWebhookContainer = new CreateWebhookContainer({ webhookContainerStore, signingSecretCipher });

      const container = await createWebhookContainer.execute({
        tenantId: tenantA,
        name: "M6 E2E manifest-reconciliation feed",
        fieldMapping: { sourceId: "data.id", content: "data.body", title: "data.subject" },
        format: "markdown",
        scopes: ["ops-runbooks-manifest"],
        trustTier: 1,
        sensitivity: "internal",
        signingSecret: SIGNING_SECRET,
        signingHeaderName: SIGNING_HEADER,
        fullSyncEnabled: true,
      });

      const webhookTokenIssuer = new PgWebhookTokenIssuer(pool);
      const issuedToken = await webhookTokenIssuer.issue({ tenantId: tenantA, containerId: container.id });

      function signedHeader(rawBody: string, now: Date): string {
        const ts = Math.floor(now.getTime() / 1000);
        const digest = createHmac("sha256", SIGNING_SECRET).update(`${ts}.${rawBody}`).digest("hex");
        return `t=${ts},v1=${digest}`;
      }

      async function postSigned(body: unknown) {
        const rawBody = JSON.stringify(body);
        const webhookAddress = webhookReceiver.server.address() as AddressInfo;
        return fetch(`http://127.0.0.1:${webhookAddress.port}/webhooks/incoming/${issuedToken.token}`, {
          method: "POST",
          headers: { "content-type": "application/json", [SIGNING_HEADER]: signedHeader(rawBody, new Date()) },
          body: rawBody,
        });
      }

      // --- Two documents, HMAC-signed, distinctive content each. ---
      const keptResponse = await postSigned({
        data: {
          id: "kept-runbook-1",
          subject: "Kept Runbook",
          body: "The kept runbook explains a distinctive manifest-reconciliation procedure carrying marker keptmarkerzzzz111 for retrieval testing.",
        },
      });
      expect(keptResponse.status).toBe(202);

      const omittedResponse = await postSigned({
        data: {
          id: "omitted-runbook-1",
          subject: "Omitted Runbook",
          body: "The omitted runbook explains a distinctive manifest-reconciliation procedure carrying marker omittedmarkerzzzz222 for retrieval testing.",
        },
      });
      expect(omittedResponse.status).toBe(202);

      // --- Drain both into the index via the SAME real DeliverPushEvents
      // shape `beforeAll` already uses (a fresh instance, sharing the SAME
      // real `documentIngest`/`pushInboxStore` machinery). ---
      const resolveContextDefaultsForManifest = async (containerRef: string): Promise<ContextDefaults> => {
        const found = await webhookContainerStore.findById(tenantA, containerRef);
        if (!found) {
          throw new Error(`webhook_container "${containerRef}" not found for tenant "${tenantA}"`);
        }
        return { scopes: [...found.scopes], trustTier: found.trustTier, sensitivity: found.sensitivity };
      };
      const deliverPushEventsForManifest = new DeliverPushEvents({
        pushInboxStore: pushInboxStoreForManifest,
        documentIngest,
        resolveContextDefaults: resolveContextDefaultsForManifest,
        clock: NEXT_TICK,
        randomSource: SYSTEM_RANDOM_SOURCE,
        onInboxDrainTick: () => undefined,
        onRowParked: () => undefined,
      });
      await deliverPushEventsForManifest.execute();

      const stillDue = await pushInboxStoreForManifest.claimDue(tenantA, container.id, new Date());
      expect(stillDue).toHaveLength(0); // both delivered, not parked

      const mcpSearch = async (query: string): Promise<{ results: Array<{ content: string }> }> => {
        const client = new Client({ name: "m6-e2e-manifest-client", version: "0.0.0" });
        const transport = new StreamableHTTPClientTransport(mcpBaseURL, { requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } } });
        await client.connect(transport);
        try {
          const result = await client.callTool({ name: "knowhow_search", arguments: { query } });
          const textBlock = (result.content as Array<{ type: string; text?: string }>).find((block) => block.type === "text");
          return JSON.parse(textBlock!.text!) as { results: Array<{ content: string }> };
        } finally {
          await client.close();
        }
      };

      // Sanity check BEFORE reconciliation: the omitted document really is
      // indexed and findable — otherwise the "gone after reconciliation"
      // assertion below would be meaningless.
      const beforeSearch = await mcpSearch("distinctive manifest-reconciliation procedure omittedmarkerzzzz222");
      expect(beforeSearch.results.some((r) => r.content.includes("omittedmarkerzzzz222"))).toBe(true);

      // --- The full_sync manifest, naming only the kept document. ---
      const manifestResponse = await postSigned({ full_sync: true, events: [{ data: { id: "kept-runbook-1", subject: "Kept Runbook", body: "kept" } }] });
      expect(manifestResponse.status).toBe(202);
      expect(await manifestResponse.json()).toEqual({ status: "accepted", upserted: 1, reconciliation: "scheduled" });

      // --- A direct, deterministic DeliverManifestReconciliations.execute()
      // call (no polling/sleeps), wired with the SAME bridges main.ts's own
      // d.8b section constructs. ---
      const webhookTokenLister = new PgWebhookTokenLister(pool);
      const isReconciliationEligible = async (eligibleTenantId: string, containerRef: string): Promise<boolean> => {
        const found = await webhookContainerStore.findById(eligibleTenantId, containerRef);
        if (!found || found.status !== "active" || !found.fullSyncEnabled) return false;
        const tokens = await webhookTokenLister.list({ tenantId: eligibleTenantId });
        return tokens.some((token) => token.containerId === containerRef && token.status === "active");
      };
      const onReconciliationCompleted = (
        completedTenantId: string,
        containerRef: string,
        result: { deletedCount: number; error: string | null },
      ): Promise<void> => {
        return webhookContainerStore
          .recordReconciliationCompleted(completedTenantId, containerRef, { at: new Date().toISOString(), deletedCount: result.deletedCount, error: result.error })
          .catch((cause: unknown) => {
            // eslint-disable-next-line no-console
            console.error("connectors/webhook: recordReconciliationCompleted failed", cause);
          });
      };

      const deliverManifestReconciliations = new DeliverManifestReconciliations({
        manifestReconciliationStore,
        documentIngest,
        isReconciliationEligible,
        onReconciliationCompleted,
        clock: SYSTEM_CLOCK,
        randomSource: SYSTEM_RANDOM_SOURCE,
        onOutcome: () => undefined,
        onReconciliationLagTick: () => undefined,
        onDeleteIssued: () => undefined,
      });

      await deliverManifestReconciliations.execute();

      // --- The omitted document is gone from a SUBSEQUENT real MCP search;
      // the kept one is still there. ---
      const afterSearch = await mcpSearch("distinctive manifest-reconciliation procedure omittedmarkerzzzz222");
      expect(afterSearch.results.every((r) => !r.content.includes("omittedmarkerzzzz222"))).toBe(true);

      const keptStillThere = await mcpSearch("distinctive manifest-reconciliation procedure keptmarkerzzzz111");
      expect(keptStillThere.results.some((r) => r.content.includes("keptmarkerzzzz111"))).toBe(true);

      // --- The health surface reflects the completed count. ---
      const refetchedContainer = await webhookContainerStore.findById(tenantA, container.id);
      expect(refetchedContainer?.lastReconciliationDeletedCount).toBe(1);
      expect(refetchedContainer?.lastReconciliationError).toBeNull();

      // The row is fully resolved (deleted), not left pending.
      const stillPending = await manifestReconciliationStore.claimDue(tenantA, container.id, new Date());
      expect(stillPending).toHaveLength(0);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});

// M7 reconciliation-sweep system E2E (spec-reconciliation.md "Testing
// implications" — "E2E (fewest). Two:" — and the Behavioral acceptance
// criteria table's two E2E-tagged rows). Named following the sequential
// m1..m6 convention this suite's own files already establish (m6's header
// comment: "the FOURTH system E2E ... following the sequential-count
// convention m3 ... established"); this is the SEVENTH.
//
// The two scenarios this file drives, verbatim from spec-reconciliation.md's
// own "Testing implications" bullet:
//   (1) "seed two contradicting facts for a tenant, run a sweep, assert the
//       correct disposition lands and (for the unresolved case) that a
//       subsequent knowhow_search call returns both facts with conflictFlag
//       populated" — proving the full detect -> judge -> write -> surface
//       path (acceptance criteria 1 [implicitly, via the same ports] and 2).
//   (2) "seed a supersede resolution, revert it via ConflictAdmin, assert
//       the fact_supersessions edge is gone and the previously-superseded
//       fact is retrievable again" — acceptance criterion 10, the one path
//       Delivery phase 5's own "medium risk" tag calls for end-to-end proof
//       of (an automated write undone by a human action).
//
// Real ingestion path: `DocumentIngestService.indexDocument` — the
// "lowest-level real entry point" this task's brief permits in place of
// wiring a full connector, since this file's own job is reconciliation/'s
// detect->judge->write->surface path, not connector-agnostic ingestion
// (already covered by M1/M2/M6). `ReconciliationSweep.execute(tenantId)` is
// invoked directly, ONCE per scenario — no scheduler/timer involved (rule-
// testing rule 6: deterministic single invocation, not a sleep/poll on a
// background loop), exactly as spec-reconciliation.md's own brief specifies
// ("run a reconciliation sweep directly").
//
// `ConflictJudge` is exercised through the SAME REAL `ChatModel`/
// `LlmEnricher` chokepoint every other LLM-touching E2E in this suite uses
// (M1/M2/M6's own header comments) — a fixed-response local HTTP stand-in
// for LM Studio, never a hand-written fake `ConflictJudge` object, so this
// file keeps the SAME "no fakes/mocks anywhere in this file" discipline
// those files state for themselves. The stub is deterministic (keyed off
// literal content markers this file's own fixtures embed, parsed back out of
// the real prompt `buildConflictJudgePrompt` sends), so judgment quality
// itself stays exactly as flaky-free as a hand-written fake would have been
// — this file just proves the REAL prompt/parse/dispatch plumbing around it
// too, which a fake `ConflictJudge` object would skip.
//
// `ConflictAdmin.revertResolution` (scenario 2) is called directly, the same
// way M1/M2 call `ProvisionTenant`/`IssueApiKey` directly as "the real path"
// for a public management port rather than going over HTTP — rule-testing
// rule 8 ("API, CLI, UI") is satisfied by a port call the same way it is by
// those two, and driving it through accounts/'s HTTP transport instead would
// pull in a full register/login/session flow that M4 already covers on its
// own terms, unrelated to what THIS file exists to prove (indexing/'s
// ConflictAdmin port contract, spec-reconciliation.md decision 7).
//
// Real dependencies throughout (no fakes/mocks anywhere in this file):
//   - REAL Postgres 16 + pgvector (docker compose `postgres` service).
//   - REAL `Embedder`/`Tokenizer` (`XenovaEmbedder`/`XenovaTokenCounter`).
//   - REAL `Enricher`+`QueryRewriter`+`ConflictJudge` (`LlmEnricher`, the
//     single class backing all three) over a REAL `ChatModel`
//     (`InstrumentedChatModel` wrapping `LmStudioChatModel`) talking to a
//     local stub HTTP server standing in for LM Studio, extended beyond the
//     M1/M2/M6 stub to also answer `ConflictJudge`'s prompt shape.
//   - REAL `indexing/` — `DocumentIngestService`, `PgDocumentStore`,
//     `AgeGraphStore`, `PgIndexQuery`, `PgReconciliationSource`,
//     `PgConflictAdmin` (indexing's third and fourth public ports).
//   - REAL `reconciliation/` — `ReconciliationSweep`.
//   - REAL `search/` — `Search`, `QueryPlanner`, `RankingPolicy`,
//     `RuleBasedClassifier`.
//   - REAL `mcp-server/` HTTP transport (`createMcpServer`) + a REAL MCP
//     client (`@modelcontextprotocol/sdk`) driving it over a real TCP socket.
//   - REAL `identity/` — `PgApiKeyIssuer`/`PgApiKeyStore`/`ApiKeyResolver`.
//   - REAL `tenancy/` — `PgTenantResolver`/`PgTenantProvisioner`.
//
// PLACEMENT/RUNNER: same judgment call as every prior E2E in this suite —
// named `*.e2e.test.ts`, rides the same real-Postgres/real-model vitest
// config (vitest.integration.config.ts), lives under apps/server/ because
// assembling this cross-module stack (reconciliation + indexing + enrichment
// + search + mcp-server + tenancy + identity) needs edges no single package
// has in tools/module-graph.json.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres
// First run also downloads the embedding model + tokenizer checkpoints from
// the Hugging Face hub via @xenova/transformers' cache — expected, not a bug.

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { metrics, trace } from "@opentelemetry/api";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LlmEnricher, type ConflictJudge } from "@knowhow/enrichment";
import { ApiKeyResolver, IssueApiKey, PgApiKeyIssuer, PgApiKeyStore, type IdentityResolver } from "@knowhow/identity";
import { XenovaEmbedder, XenovaTokenCounter, type Embedder } from "@knowhow/embedding";
import { XenovaReranker, type Reranker } from "@knowhow/reranking";
import {
  AgeGraphStore,
  DefaultChunker,
  DocumentIngestService,
  EmbeddingTokenizer,
  PgConflictAdmin,
  PgDocumentStore,
  PgContainerIndexingPolicyStore, PgEnrichmentLayerConfigStore,
  PgIndexQuery,
  PgReconciliationSource,
  type ConflictAdmin,
  type DocumentIngest,
  type GraphStore,
  type IndexDocumentInput,
  type IndexQuery,
  type ReconciliationSource,
} from "@knowhow/indexing";
import { InstrumentedChatModel, LmStudioChatModel, type ChatModel } from "@knowhow/llm-provider";
import { PgUsageRecorder, RecordUsage } from "@knowhow/llm-usage";
import { createMcpServer } from "@knowhow/mcp-server";
import { ReconciliationSweep } from "@knowhow/reconciliation";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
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

// Content markers this file's fixtures embed so the LM stub below can decide
// its response DETERMINISTICALLY by parsing them back out of the real
// `buildConflictJudgePrompt` text it receives — no test-side knowledge of
// generated fact/chunk ids is needed ahead of time.
const UNRESOLVED_MARKER = "UNRESOLVED-CONTENT-MARKER";
const SUPERSEDE_OLD_MARKER = "SUPERSEDE-OLD-MARKER";
const SUPERSEDE_NEW_MARKER = "SUPERSEDE-NEW-MARKER";

/**
 * Extends the M1/M2/M6 stub's fixed-response LM Studio stand-in to answer a
 * THIRD prompt shape: `ConflictJudge.judgeConflict` (spec-reconciliation.md
 * decision 3), on top of Layer 1's prefix-fusion `{summary, intent,
 * questions}` and Layer 5's HyDE `{answer}`. Distinguished by the literal
 * `"disposition": "supersede"` marker `buildConflictJudgePrompt`'s own
 * response-shape instructions embed (packages/enrichment/src/adapters/llm/
 * conflict-judge.ts) — unique to this one prompt shape, same "cheap and
 * exact" precedent the other two markers already establish.
 *
 * The ConflictJudge branch is itself deterministic, not a coin flip: it
 * parses `Fact A (id: ...): """...."""` / `Fact B (id: ...): """...."""` out
 * of the real prompt text and decides purely from the CONTENT markers this
 * file's fixtures embed — never from randomness, never from fact/chunk ids
 * known ahead of time.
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

      const content = buildStubResponseContent(prompt);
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

interface ParsedFact {
  id: string;
  content: string;
}

function parseFact(prompt: string, label: "A" | "B"): ParsedFact | null {
  const match = new RegExp(`Fact ${label} \\(id: ([0-9a-fA-F-]+)\\):\\n"""\\n([\\s\\S]*?)\\n"""`).exec(prompt);
  if (!match) {
    return null;
  }
  return { id: match[1]!, content: match[2]! };
}

function buildStubResponseContent(prompt: string): string {
  const isConflictJudgePrompt = prompt.includes('"disposition": "supersede"');
  if (isConflictJudgePrompt) {
    const factA = parseFact(prompt, "A");
    const factB = parseFact(prompt, "B");

    if (factA && factB && factA.content.includes(UNRESOLVED_MARKER) && factB.content.includes(UNRESOLVED_MARKER)) {
      return JSON.stringify({
        disposition: "unresolved",
        reasoning: "both facts state a different rate limit with no explicit ordering between them",
      });
    }

    if (
      factA &&
      factB &&
      (factA.content.includes(SUPERSEDE_OLD_MARKER) || factA.content.includes(SUPERSEDE_NEW_MARKER)) &&
      (factB.content.includes(SUPERSEDE_OLD_MARKER) || factB.content.includes(SUPERSEDE_NEW_MARKER))
    ) {
      const supersedingId = factA.content.includes(SUPERSEDE_NEW_MARKER) ? factA.id : factB.id;
      return JSON.stringify({
        disposition: "supersede",
        supersedingId,
        reasoning: "the newer fact explicitly states a shorter rollback window, replacing the older one",
      });
    }

    // Fixture pairs this file never seeds on purpose fall back to unresolved
    // rather than throwing — keeps this stub total over any prompt shape,
    // same defensive posture the M2/M6 stub's own HyDE/Layer-1 branch takes.
    return JSON.stringify({ disposition: "unresolved", reasoning: "no recognized fixture marker" });
  }

  const isHydePrompt = prompt.includes('{"answer"');
  if (isHydePrompt) {
    return JSON.stringify({
      answer: "The current value is whatever the most recently asserted fact says it is.",
    });
  }

  return JSON.stringify({
    summary: "A summary of this chunk.",
    intent: "What this chunk is about.",
    questions: ["What does this chunk cover?", "Why does this matter?"],
  });
}

describe("M7 reconciliation sweep — real ingest -> real ReconciliationSweep.execute() -> real fact_conflicts/fact_supersessions -> real /mcp search surfacing", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let lmStudio: { baseUrl: string; close: () => Promise<void> };
  let mcpServer: { server: Server; close: () => Promise<void> };
  let mcpBaseURL: URL;

  let tenantResolver: TenantResolver;
  let documentIngest: DocumentIngest;
  let reconciliationSource: ReconciliationSource;
  let conflictAdmin: ConflictAdmin;
  let conflictJudge: ConflictJudge;
  let provisionTenant: ProvisionTenant;
  let issueApiKey: IssueApiKey;

  async function provisionTenantWithApiKey(keySuffix: string): Promise<{ tenantId: string; rawApiKeyToken: string }> {
    const tenantKey = `m7-e2e-tenant-${keySuffix}-${randomUUID()}`;
    const provisioned = await provisionTenant.execute({ key: tenantKey, name: `M7 E2E Tenant ${keySuffix}` });
    expect(provisioned.created).toBe(true);
    expect(provisioned.tenant.status).toBe("active");

    const issued = await issueApiKey.execute({
      tenantId: provisioned.tenant.id,
      accessLevel: "internal",
      subject: `m7-e2e-agent-${keySuffix}`,
    });
    return { tenantId: provisioned.tenant.id, rawApiKeyToken: issued.token };
  }

  function fixtureIndexInput(overrides: Partial<IndexDocumentInput> & Pick<IndexDocumentInput, "tenantId" | "content">): IndexDocumentInput {
    return {
      source: "manual",
      sourceID: `m7-e2e-doc-${randomUUID()}`,
      sourceUrl: null,
      title: null,
      format: "plaintext",
      assertedAt: "2026-01-01T00:00:00.000Z",
      metadata: {},
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      ...overrides,
    };
  }

  async function runSweep(tenantId: string): Promise<void> {
    const sweep = new ReconciliationSweep({
      reconciliationSource,
      conflictJudge,
      tenantResolver,
      maxJudgmentsPerRun: 10,
      preFilterThreshold: 0, // accept every candidate — pre-filter tuning is covered at unit/integration level
      findCandidatesLimit: 20,
      listFactIdsPageSize: 20,
      onDegrade: () => {}, // silence console.warn; failures surface via this test's own assertions instead
    });
    await sweep.execute(tenantId);
  }

  beforeAll(async () => {
    // --- Slow, network-bound warmup FIRST (same ordering rationale as every
    // prior E2E in this suite: a `pg.Client` held open and idle for a
    // multi-minute cold-cache model download risks an idle-connection
    // reset). ---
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
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);

    tenantResolver = new PgTenantResolver(pool);
    provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    issueApiKey = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });

    // --- Real ChatModel (enrichment/'s single implementation class, backing
    // Enricher/QueryRewriter/ConflictJudge all three) over the LM Studio
    // stub. ---
    const usageRecorder = new PgUsageRecorder({ default: pool }, tenantResolver);
    const recordUsage = new RecordUsage(tenantResolver, usageRecorder);

    lmStudio = await startLmStudioStub();
    const rawChatModel = new LmStudioChatModel({ baseUrl: lmStudio.baseUrl, model: "m7-e2e-model" });
    const chatModel: ChatModel = new InstrumentedChatModel(
      rawChatModel,
      recordUsage,
      trace.getTracer("m7-e2e"),
      metrics.getMeter("m7-e2e"),
    );
    const enricher = new LlmEnricher(chatModel);
    conflictJudge = enricher;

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

    reconciliationSource = new PgReconciliationSource({ default: pool }, tenantResolver);
    conflictAdmin = new PgConflictAdmin({ default: pool }, tenantResolver);

    // --- Real read path + real mcp-server transport (the same objects
    // apps/server/src/main.ts's d.9-d.10 wire), shared across both
    // scenarios below — tenant-scoped, so one instance safely serves
    // multiple tenants within this file, same precedent M4's shared
    // accounts server sets for a single transport serving several
    // fixtures. ---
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
    const address = mcpServer.server.address() as AddressInfo;
    mcpBaseURL = new URL(`http://127.0.0.1:${address.port}/mcp`);
  }, MODEL_WARMUP_TIMEOUT_MS);

  afterAll(async () => {
    // Each step is independently guarded (support/schema-reset.ts's
    // `teardownStep`) — a `beforeAll` failure that left one of these
    // handles unassigned must not abort the table drops every OTHER suite
    // on this shared Postgres instance depends on. See that helper's doc
    // comment.
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await teardownStep("lmStudio.close", () => lmStudio.close());

    // Restores the "database ends empty" invariant every integration/E2E
    // suite in this repo relies on (support/schema-reset.ts).
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    // `runMigrations` applies every module's migrations, not only
    // indexing/'s (support/schema-reset.ts's own doc comment) — this test
    // never uses connectors/runtime or connectors/webhook itself, but their
    // tables still get CREATEd by the beforeAll's `runMigrations` call and
    // must be dropped here too, same as every sibling E2E file's own
    // afterAll (M2/M6/etc.) — omitting them left `connector_sync_state`
    // behind for the next file's own `runMigrations` to collide with
    // ("relation ... already exists"), found via this same final
    // verification pass's full-suite run.
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  interface WireSearchResultForTest {
    ref: string;
    content: string;
    conflict_flag: { conflicts_with: { ref: string }; detected_at: string } | null;
  }

  async function callSearch(rawApiKeyToken: string, query: string): Promise<{ results: WireSearchResultForTest[] }> {
    const client = new Client({ name: "m7-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(mcpBaseURL, {
      requestInit: { headers: { Authorization: `Bearer ${rawApiKeyToken}` } },
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "knowhow_search", arguments: { query, limit: 50 } });
      expect(result.isError).not.toBe(true);
      const textBlock = (result.content as Array<{ type: string; text?: string }>).find(
        (block) => block.type === "text",
      );
      expect(textBlock?.text).toBeDefined();
      return JSON.parse(textBlock!.text!) as { results: WireSearchResultForTest[] };
    } finally {
      await client.close();
    }
  }

  it(
    "scenario 1 — two contradicting facts with no prior ordering: a sweep flags them unresolved, and a subsequent knowhow_search call returns both with conflictFlag populated (spec-reconciliation.md acceptance criterion 2, Testing implications E2E #1)",
    async () => {
      const { tenantId, rawApiKeyToken } = await provisionTenantWithApiKey("unresolved");

      const docA = await documentIngest.indexDocument(
        fixtureIndexInput({
          tenantId,
          content: `The current platform API rate limit is 100 requests per minute for standard-tier customers. ${UNRESOLVED_MARKER}`,
        }),
      );
      const docB = await documentIngest.indexDocument(
        fixtureIndexInput({
          tenantId,
          content: `The current platform API rate limit is actually 500 requests per minute for standard-tier customers. ${UNRESOLVED_MARKER}`,
        }),
      );
      expect(docA.chunksIndexed).toBeGreaterThan(0);
      expect(docB.chunksIndexed).toBeGreaterThan(0);

      // --- Run the sweep directly, ONCE, synchronously (rule-testing rule 6
      // — no scheduler/timer, no sleep/poll). ---
      await runSweep(tenantId);

      // --- The correct disposition landed in fact_conflicts. ---
      const conflicts = await conflictAdmin.listConflicts({ tenantId, disposition: "unresolved", limit: 10 });
      expect(conflicts.items).toHaveLength(1);
      expect(conflicts.items[0]).toMatchObject({ disposition: "unresolved", status: "active" });

      // --- A subsequent REAL knowhow_search call (over the real /mcp
      // transport) returns BOTH facts, each with conflictFlag populated,
      // pointing at each other. ---
      const { results } = await callSearch(rawApiKeyToken, "What is the current API rate limit?");
      const rateLimitResults = results.filter((r) => r.content.includes("platform API rate limit"));
      expect(rateLimitResults).toHaveLength(2);

      for (const result of rateLimitResults) {
        expect(result.conflict_flag).not.toBeNull();
      }
      const [first, second] = rateLimitResults as [(typeof rateLimitResults)[number], (typeof rateLimitResults)[number]];
      expect(first.conflict_flag!.conflicts_with.ref).toBe(second.ref);
      expect(second.conflict_flag!.conflicts_with.ref).toBe(first.ref);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );

  it(
    "scenario 2 — a supersede resolution reverted via ConflictAdmin: the fact_supersessions edge is deleted and the previously-superseded fact is retrievable again via search (spec-reconciliation.md acceptance criterion 10, Testing implications E2E #2)",
    async () => {
      const { tenantId, rawApiKeyToken } = await provisionTenantWithApiKey("supersede-revert");

      const oldDoc = await documentIngest.indexDocument(
        fixtureIndexInput({
          tenantId,
          content: `The deployment rollback window used to be 24 hours before a release is considered final. ${SUPERSEDE_OLD_MARKER}`,
          assertedAt: "2025-01-01T00:00:00.000Z",
        }),
      );
      const newDoc = await documentIngest.indexDocument(
        fixtureIndexInput({
          tenantId,
          content: `The deployment rollback window is now 2 hours before a release is considered final. ${SUPERSEDE_NEW_MARKER}`,
          assertedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(oldDoc.chunksIndexed).toBeGreaterThan(0);
      expect(newDoc.chunksIndexed).toBeGreaterThan(0);

      // --- Run the sweep directly, ONCE, synchronously. ---
      await runSweep(tenantId);

      // --- The sweep wrote a real fact_supersessions edge with
      // detected_by='reconciliation', plus a fact_conflicts row. ---
      const { rows: edgeRowsBefore } = await setupClient.query<{ detected_by: string }>(
        "SELECT detected_by FROM fact_supersessions WHERE tenant_id = $1;",
        [tenantId],
      );
      expect(edgeRowsBefore).toEqual([{ detected_by: "reconciliation" }]);

      const conflicts = await conflictAdmin.listConflicts({ tenantId, disposition: "supersede", limit: 10 });
      expect(conflicts.items).toHaveLength(1);
      expect(conflicts.items[0]).toMatchObject({ disposition: "supersede", status: "active" });
      const conflictId = conflicts.items[0]!.id;

      // --- Before revert: the superseded (OLD) fact is excluded from
      // default search results (Non-functional requirements' existing
      // supersession hard filter; acceptance criterion 3's same guarantee). ---
      const beforeRevert = await callSearch(rawApiKeyToken, "What is the deployment rollback window?");
      expect(beforeRevert.results.some((r) => r.content.includes(SUPERSEDE_OLD_MARKER))).toBe(false);
      expect(beforeRevert.results.some((r) => r.content.includes(SUPERSEDE_NEW_MARKER))).toBe(true);

      // --- Revert via ConflictAdmin.revertResolution — the real path this
      // scenario exists to prove (Delivery phase 5). ---
      await conflictAdmin.revertResolution({ tenantId, conflictId, note: "reverting for M7 E2E scenario 2" });

      // --- The fact_supersessions edge is genuinely gone. ---
      const { rows: edgeRowsAfter } = await setupClient.query(
        "SELECT 1 FROM fact_supersessions WHERE tenant_id = $1;",
        [tenantId],
      );
      expect(edgeRowsAfter).toHaveLength(0);

      const revertedConflicts = await conflictAdmin.listConflicts({ tenantId, disposition: "supersede", limit: 10 });
      expect(revertedConflicts.items[0]).toMatchObject({ id: conflictId, status: "reverted" });

      // --- The previously-superseded fact is retrievable again via a real
      // knowhow_search call. ---
      const afterRevert = await callSearch(rawApiKeyToken, "What is the deployment rollback window?");
      expect(afterRevert.results.some((r) => r.content.includes(SUPERSEDE_OLD_MARKER))).toBe(true);
    },
    MODEL_WARMUP_TIMEOUT_MS,
  );
});

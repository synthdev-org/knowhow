// M32 (docs/plans/plan-rag-gaps-2026-12.md Phase 7, the one E2E): an admin issues an api key with a default scope set through the
// accounts use case; over the real MCP HTTP transport that key's knowhow_search with NO query_context reports scope annotations for the
// default, a key without a default does not, and an explicit query_context.scopes replaces the default. Public entry points only.
// Needs the dedicated test Postgres (rule-testing rule 10).
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { IssueAccountApiKey } from "@knowhow/accounts";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { ApiKeyResolver, PgApiKeyIssuer, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, PgIndexQuery } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { buildSearchTuning, loadSearchConfig } from "../config/search.config.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const embedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const enricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  summarizeCluster: async () => "c",
  extractEntities: async () => ({ entities: [], relationships: [] }),
  summarizeCommunity: async () => "c",
} as unknown as Enricher;
const reranker = { scorePairs: async (_q: string, c: unknown[]) => c.map(() => 0.5), model: "stub" } as unknown as Reranker;
describe("M32 credential default scopes over real MCP", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  let mcpServer: ReturnType<typeof createMcpServer>;
  let baseUrl: URL;
  let defaultToken: string;
  let plainToken: string;

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await runMigrations(setupClient);

    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const provision = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const tenant = (await provision.execute({ key: `m32-${randomUUID()}`, name: "M32" })).tenant.id;
    const issue = new IssueAccountApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });
    defaultToken = (await issue.execute({ actingRole: "admin", tenantId: tenant, accessLevel: "internal", subject: "m32-default", defaultScopes: ["project:billing"] })).token;
    plainToken = (await issue.execute({ actingRole: "admin", tenantId: tenant, accessLevel: "internal", subject: "m32-plain" })).token;

    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    await ingest.indexDocument({
      tenantId: tenant, source: "m32", sourceID: "doc-billing", sourceUrl: null, title: "billing", content: "alpha billing retry policy notes",
      format: "plaintext", assertedAt: "2026-01-01T00:00:00Z", metadata: {}, contextDefaults: { scopes: ["project:billing"], trustTier: 2, sensitivity: "internal" },
    });

    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const search = new Search({
      embedder,
      queryRewriter: { hypotheticalAnswer: async () => ({ answer: "alpha" }) },
      indexQuery,
      queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
      rankingPolicy: new RankingPolicy(),
      reranker,
      ...buildSearchTuning({ ...loadSearchConfig(), scopeFeaturesEnabled: true }),
    });
    mcpServer = createMcpServer(
      {
        search,
        getRef: new GetRef({ indexQuery }),
        getRelated: new GetRelated({ indexQuery }),
        identityResolver: new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver),
        ...TEST_TOON_MCP_DEPS,
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => mcpServer.server.listen(0, "127.0.0.1", resolve));
    baseUrl = new URL(`http://127.0.0.1:${(mcpServer.server.address() as AddressInfo).port}/mcp`);
  }, 120_000);

  afterAll(async () => {
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  async function searchAs(token: string, queryContext?: object): Promise<{ in_scope_count?: number; results: { scope_match?: string }[] }> {
    const client = new Client({ name: "m32-e2e", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(baseUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r = await client.callTool({ name: "knowhow_search", arguments: { query: "alpha", ...(queryContext ? { query_context: queryContext } : {}) } });
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    } finally {
      await client.close();
    }
  }

  it("annotates by the key's default with no query_context, not for a key without one, and an explicit scope replaces the default", async () => {
    const withDefault = await searchAs(defaultToken);
    expect(withDefault.in_scope_count).toBeGreaterThan(0);
    expect(withDefault.results[0]?.scope_match).toBe("project");

    const plain = await searchAs(plainToken);
    expect(plain.in_scope_count).toBeUndefined();
    expect(plain.results.length).toBe(withDefault.results.length); // same candidate set (INV-S9)

    const replaced = await searchAs(defaultToken, { scopes: ["project:other"] });
    expect(replaced.in_scope_count).toBe(0);
  }, 60_000);
});

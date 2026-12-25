// M31 (docs/plans/plan-rag-gaps-2026-12.md Phase 3, the one E2E): over the real MCP HTTP transport an agent reads
// knowhow://projects, picks the project's scope tag, and runs a scoped knowhow_search whose in_scope_count says whether the
// project is indexed. Public entry points only: CreateAccountProject (the admin use case), DocumentIngest, MCP resources/read
// and tools/call. A second tenant's project must not appear. Needs the dedicated test Postgres (rule-testing rule 10).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CreateAccountProject } from "@knowhow/accounts";
import { CodeGitRepoDiscovery, isValidGlobPattern } from "@knowhow/connectors-code";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { ApiKeyResolver, IssueApiKey, PgApiKeyIssuer, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, PgIndexQuery } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import { PgProjectStore } from "@knowhow/projects";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { buildSearchTuning, loadSearchConfig } from "../config/search.config.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { createProjectCatalog } from "../projects-runtime/project-catalog.js";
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
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { cwd, stdio: "pipe" });

describe("M31 knowhow://projects then a scoped search, over real MCP", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m31-roots-")));
  const repoDir = path.join(root, "billing-repo");
  let mcpServer: ReturnType<typeof createMcpServer>;
  let baseUrl: URL;
  let token: string;

  beforeAll(async () => {
    mkdirSync(repoDir);
    git(repoDir, "init", "-b", "main");
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "first");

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
    const mine = (await provision.execute({ key: `m31-${randomUUID()}`, name: "M31 Mine" })).tenant.id;
    const other = (await provision.execute({ key: `m31-${randomUUID()}`, name: "M31 Other" })).tenant.id;
    token = (await new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) }).execute({ tenantId: mine, accessLevel: "internal", subject: "m31-agent" })).token;

    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const management = composeProjectsManagement({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      store: projectStore,
      containerPolicyAdmin: new PgContainerIndexingPolicyStore(pools, tenantResolver),
      syncState: { forget: async () => undefined },
      purgers: new Map(),
      discovery: new CodeGitRepoDiscovery(),
      allowedRoots: () => [root],
      realpath,
      isValidGlob: isValidGlobPattern,
      envClaims: () => [],
      isShadowed: () => false,
      health: async () => [],
    })!;
    const create = management.createAccountProject as CreateAccountProject;
    const base = { actingRole: "admin" as const, actingUserId: "u-admin", policy: { llmEnrichment: false }, sources: (scope: string) => [{ source: "code", config: { path: repoDir }, scopes: [scope], trustTier: 2 as const, sensitivity: "internal" as const }] };
    await create.execute({ actingRole: base.actingRole, actingUserId: base.actingUserId, tenantId: mine, name: "billing", policy: base.policy, sources: base.sources("project:billing") });
    await create.execute({ actingRole: base.actingRole, actingUserId: base.actingUserId, tenantId: other, name: "other-secret", policy: base.policy, sources: base.sources("project:other-secret") });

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
      tenantId: mine,
      source: "m31",
      sourceID: "doc-billing",
      sourceUrl: null,
      title: "billing",
      content: "alpha billing retry policy notes",
      format: "plaintext",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: {},
      contextDefaults: { scopes: ["project:billing"], trustTier: 2, sensitivity: "internal" },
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
        projectCatalog: createProjectCatalog({ enabled: true, admin: { list: (t) => projectStore.listProjects(t) } }),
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
    rmSync(root, { recursive: true, force: true });
  });

  async function withClient<T>(run: (c: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: "m31-e2e", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(baseUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }

  it("lists only this tenant's projects with their tag, then a scoped search reports in_scope_count", async () => {
    const out = await withClient(async (c) => {
      const res = await c.readResource({ uri: "knowhow://projects" });
      const projects = JSON.parse((res.contents[0] as { text: string }).text) as { status: string; projects: { name: string; enabled: boolean; scopes: string[] }[] };
      const scoped = async (tag: string) => {
        const r = await c.callTool({ name: "knowhow_search", arguments: { query: "alpha", query_context: { scopes: [tag] } } });
        return JSON.parse((r.content as { text: string }[])[0]!.text) as { in_scope_count?: number };
      };
      return { projects, inScope: await scoped(projects.projects[0]!.scopes[0]!), notIndexed: await scoped("project:nothing") };
    });
    expect(out.projects).toEqual({ status: "ok", truncated: false, projects: [{ name: "billing", enabled: true, scopes: ["project:billing"] }] });
    expect(JSON.stringify(out.projects)).not.toContain("other-secret");
    expect(out.inScope.in_scope_count).toBeGreaterThan(0);
    expect(out.notIndexed.in_scope_count).toBe(0);
  }, 60_000);
});

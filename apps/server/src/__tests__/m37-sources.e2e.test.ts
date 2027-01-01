// M37 (spec-mcp-server.md "knowhow_sources", the one E2E): over the real MCP HTTP transport an agent calls knowhow_sources
// and sees its tenant's projects and sources with coverage figures, a never-synced source with zero documents, and nothing
// above its access level. Public entry points only: CreateAccountProject (the admin use case), DocumentIngest, MCP resources/read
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
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, PgIndexQuery, PgSourceCoverageReader } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import { PgProjectStore } from "@knowhow/projects";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { buildSearchTuning, loadSearchConfig } from "../config/search.config.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { createSourceCatalog } from "../sources-runtime/source-catalog.js";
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

describe("M37 knowhow_sources over real MCP", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m37-roots-")));
  const repoDir = path.join(root, "billing-repo");
  let mcpServer: ReturnType<typeof createMcpServer>;
  let baseUrl: URL;
  let internalToken: string;
  let restrictedToken: string;
  const DROP_TABLES = "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;";

  beforeAll(async () => {
    mkdirSync(repoDir);
    git(repoDir, "init", "-b", "main");
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "first");

    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(DROP_TABLES);
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await runMigrations(setupClient);

    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const provision = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const mine = (await provision.execute({ key: `m37-${randomUUID()}`, name: "M37 Mine" })).tenant.id;
    const other = (await provision.execute({ key: `m37-${randomUUID()}`, name: "M37 Other" })).tenant.id;
    const issue = new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) });
    internalToken = (await issue.execute({ tenantId: mine, accessLevel: "internal", subject: "m37-internal" })).token;
    restrictedToken = (await issue.execute({ tenantId: mine, accessLevel: "restricted", subject: "m37-restricted" })).token;

    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);
    const management = composeProjectsManagement({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      store: projectStore,
      containerPolicyAdmin: policyStore,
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
    const src = (scope: string) => [{ source: "code", config: { path: repoDir }, scopes: [scope], trustTier: 2 as const, sensitivity: "internal" as const }];
    await create.execute({ actingRole: "admin", actingUserId: "u-admin", tenantId: mine, name: "billing", policy: { llmEnrichment: false }, sources: src("project:billing") });
    await create.execute({ actingRole: "admin", actingUserId: "u-admin", tenantId: other, name: "other-secret", policy: { llmEnrichment: false }, sources: src("project:other-secret") });

    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: policyStore,
    });
    const put = (tenantId: string, source: string, sourceID: string, containerKey: string, sensitivity: "internal" | "restricted") =>
      ingest.indexDocument({ tenantId, source, sourceID, sourceUrl: null, title: sourceID, content: `content of ${sourceID}`, format: "plaintext", assertedAt: "2026-01-01T00:00:00Z", metadata: {}, containerKey, contextDefaults: { scopes: [], trustTier: 2, sensitivity } });
    await put(mine, "confluence", "wiki-1", "ENG", "internal");
    await put(mine, "confluence", "wiki-2", "ENG", "internal");
    await put(mine, "confluence", "hr-1", "HR-CONFIDENTIAL", "restricted");
    await put(other, "confluence", "theirs-1", "OTHER-TENANT-SPACE", "internal");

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
        sourceCatalog: createSourceCatalog({
          coverage: new PgSourceCoverageReader(pools, tenantResolver),
          health: async () => [],
          instances: async () => [],
          projects: { enabled: true, list: (t) => projectStore.listProjects(t) },
          containerPolicies: { list: (t) => policyStore.list(t) },
        }),
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => mcpServer.server.listen(0, "127.0.0.1", resolve));
    baseUrl = new URL(`http://127.0.0.1:${(mcpServer.server.address() as AddressInfo).port}/mcp`);
  }, 120_000);

  afterAll(async () => {
    await teardownStep("mcpServer.close", () => mcpServer.close());
    await dropModuleSchemas(setupClient);
    await setupClient.query(DROP_TABLES);
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
    rmSync(root, { recursive: true, force: true });
  });

  async function sourcesFor(token: string, args: Record<string, unknown> = {}) {
    const client = new Client({ name: "m37-e2e", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(baseUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const res = await client.callTool({ name: "knowhow_sources", arguments: args });
      return (res.content as { text: string }[])[0]!.text;
    } finally {
      await client.close();
    }
  }
  type Out = { projects_enabled: boolean; projects: { project: string | null; enabled: boolean; sources: { source: string; label: string; documents: number; sync_state: string; last_indexed_at: string | null }[] }[]; totals: { sources: number; documents: number }; truncated: boolean };

  it("shows an internal caller its project, a never-synced source with zero documents and only readable spaces", async () => {
    const text = await sourcesFor(internalToken);
    const out = JSON.parse(text) as Out;
    expect(out.projects_enabled).toBe(true);
    const billing = out.projects.find((g) => g.project === "billing")!;
    expect(billing.sources).toEqual([expect.objectContaining({ source: "code", label: "billing-repo", documents: 0, sync_state: "never_synced", last_indexed_at: null })]);
    const unassigned = out.projects.find((g) => g.project === null)!;
    expect(unassigned.sources).toEqual([expect.objectContaining({ source: "confluence", label: "ENG", documents: 2, sync_state: "undeclared" })]);
    expect(out.totals).toEqual({ sources: 2, documents: 2 });
    expect(out.truncated).toBe(false);
    // nothing of the restricted space or the other tenant, in any field or count
    expect(text).not.toMatch(/HR-CONFIDENTIAL|OTHER-TENANT-SPACE|other-secret|theirs-1/);
  }, 60_000);

  it("shows a restricted caller the restricted space too, and TOON carries the same data", async () => {
    const out = JSON.parse(await sourcesFor(restrictedToken)) as Out;
    const labels = out.projects.flatMap((g) => g.sources.map((s) => s.label)).sort();
    expect(labels).toEqual(["ENG", "HR-CONFIDENTIAL", "billing-repo"]);
    expect(out.totals).toEqual({ sources: 3, documents: 3 });
    expect(await sourcesFor(restrictedToken, { response_format: "toon" })).toContain("HR-CONFIDENTIAL");
  }, 60_000);
});

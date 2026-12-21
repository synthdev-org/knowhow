// The TWENTY-FIFTH system E2E (docs/plans/plan-project-onboarding.md Phase 7): the management path the admin Projects
// wizard drives. An admin (CASL) creates the `chaptered` project with LLM enrichment OFF through the real management
// use cases (CreateAccountProject over ProjectAdminService + CodeSourceDescriptor + PgProjectStore), a sync runs, and the
// source shows in `ListConnectorHealth` (the Connectors screen's read) with ZERO enricher calls.
//
// Scope note: the `/api/accounts/projects*` HTTP layer itself is covered against real Postgres by
// packages/accounts/src/adapters/http/project-handlers.integration.test.ts; this test enters one layer below it
// (the use cases those routes call) so it does not need the full session/CSRF stack. packages/admin has no browser
// harness (plan, Phase 7), so the wizard's own behaviour is covered by its component tests.
//
// Requires the test Postgres + AGE image: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CodeConnector, CodeGitRepoDiscovery, isValidGlobPattern, StaticCodeContainerResolver } from "@knowhow/connectors-code";
import {
  ListConnectorHealth,
  PgSyncStateStore,
  RunDueSyncs,
  StaticConnectorInstanceSource,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  type Connector,
} from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, ProjectAwarePolicyResolver } from "@knowhow/indexing";
import { CreateAccountProject } from "@knowhow/accounts";
import { PgProjectStore, PgProjectTenantIds } from "@knowhow/projects";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { composeProjectsRuntime } from "../projects-runtime/compose-projects-runtime.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const wordCountTokenizer = { countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length };
const fakeEmbedder = (): Embedder => ({ embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" });
let enricherCalls = 0;
const fakeEnricher = (): Enricher => ({
  enrichChunk: async (): Promise<ChunkEnrichment> => (enricherCalls++, { summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => (enricherCalls++, []),
  summarizeCluster: async () => {
    throw new Error("m24: not exercised");
  },
  extractEntities: async (): Promise<EntityExtraction> => (enricherCalls++, { entities: [], relationships: [] }),
  summarizeCommunity: async () => {
    throw new Error("m24: not exercised");
  },
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { cwd, stdio: "pipe" });

describe("M25 project onboarding — an admin-created LLM-off project syncs and appears in connector health with zero LLM calls", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m25-roots-")));
  const repoDir = path.join(root, "chaptered-repo");
  let runDueSyncs: RunDueSyncs;
  let createProject: CreateAccountProject;
  let health: ListConnectorHealth;

  const sourceIds = async () =>
    (await setupClient.query<{ source_id: string }>("SELECT source_id FROM documents WHERE tenant_id = $1 AND source = 'code' ORDER BY source_id", [tenant])).rows.map((r) => r.source_id.replace(/^project-[0-9a-f-]{36}-code:/, "")); // the runtime prefixes each id with its instance key
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 5)); // the container's 1 ms interval must have elapsed
    await runDueSyncs.execute();
  };

  beforeAll(async () => {
    mkdirSync(repoDir);
    git(repoDir, "init", "-b", "main");
    writeFileSync(path.join(repoDir, "first.ts"), "export const first = 1; // the first file of the chaptered repo\n");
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
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M25 Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [tenant, `m25-tenant-${tenant}`]);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: fakeEnricher(),
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore: new AgeGraphStore(pools, tenantResolver),
      // The same composition main.ts uses: the project's own LLM-off decision is what keeps the Enricher unreached.
      containerIndexingPolicyResolver: new ProjectAwarePolicyResolver({
        base: policyStore,
        lookup: { llmOffContainers: (t) => projectStore.llmOffContainers(t), llmOnContainers: (t) => projectStore.llmOnContainers(t), lookup: (t, src, k) => projectStore.policyForContainer(t, src, k) },
        projectSources: new Set(["code"]),
      }),
    });

    const envSource = new StaticConnectorInstanceSource([]);
    const runtime = composeProjectsRuntime({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 }, // only invalidation can make a write visible
      envSource,
      envCodeResolver: new StaticCodeContainerResolver([]),
      envClaims: () => [],
      store: projectStore,
      tenants: new PgProjectTenantIds(pools),
      allowedRoots: (t) => (t === tenant ? [root] : []),
      realpath,
      now: () => Date.now(),
      schedule: { syncIntervalMs: 1, sweepIntervalMs: 365 * 24 * 3_600_000, backfillMaxPagesPerHour: 1_000_000 },
    });
    const syncStateStore = new PgSyncStateStore(pools, tenantResolver);
    health = new ListConnectorHealth({ syncStateStore });
    const management = composeProjectsManagement({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      store: runtime.store,
      containerPolicyAdmin: new PgContainerIndexingPolicyStore(pools, tenantResolver),
      syncState: { forget: async () => undefined },
      purgers: new Map(),
      discovery: new CodeGitRepoDiscovery(),
      allowedRoots: (t) => (t === tenant ? [root] : []),
      realpath,
      isValidGlob: isValidGlobPattern,
      envClaims: () => [],
      isShadowed: () => false,
      health: (tenantId) => health.execute(tenantId),
    })!;
    createProject = management.createAccountProject as CreateAccountProject;

    runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map<string, Connector>([["code", new CodeConnector(runtime.codeResolver)]]),
      syncStateStore: new PgSyncStateStore(pools, tenantResolver),
      documentIngest,
      tenantResolver,
      instanceSource: runtime.instanceSource,
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });
  }, 120_000);

  afterAll(async () => {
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

  it("an admin creates `chaptered` with LLM off, a sync runs, the source is in connector health, and the enricher is never called", async () => {
    await expect(
      createProject.execute({
        actingRole: "member",
        actingUserId: "u-member",
        tenantId: tenant,
        name: "denied",
        policy: { llmEnrichment: false },
        sources: [{ source: "code", config: { path: repoDir }, scopes: [], trustTier: 2, sensitivity: "internal" }],
      }),
    ).rejects.toThrow(); // CASL: only an admin manages projects

    const created = await createProject.execute({
      actingRole: "admin",
      actingUserId: "u-admin",
      tenantId: tenant,
      name: "chaptered",
      policy: { llmEnrichment: false },
      sources: [{ source: "code", config: { path: repoDir }, scopes: ["global"], trustTier: 2, sensitivity: "internal" }],
    });
    expect(created.sources).toHaveLength(1);

    await tick();
    expect(await sourceIds()).toEqual(["chaptered-repo:main:first.ts"]);
    expect((await health.execute(tenant)).map((h) => h.containerKey)).toContain(created.sources[0]!.containerKey);
    expect(enricherCalls).toBe(0);
  }, 120_000);
});

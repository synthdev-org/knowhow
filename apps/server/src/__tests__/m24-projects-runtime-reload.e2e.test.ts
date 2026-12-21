// The TWENTY-FOURTH system E2E (docs/plans/plan-project-onboarding.md Phase 3): a project source created while the
// runtime is up begins syncing on the next tick with no restart, and a disabled project stops.
//
// Real throughout: a git repository in a temp dir, `PgProjectStore` + `PgProjectTenantIds` (RLS, the SECURITY DEFINER
// tenant listing), `composeProjectsRuntime` with PROJECTS_ENABLED on, the real `CodeConnector` resolving through the
// composed resolver (revalidating the path against the tenant's allowed roots), `RunDueSyncs`, `PgSyncStateStore`,
// `DocumentIngestService` over Postgres. Fakes only at ports: the Embedder and the Enricher (never an LLM here).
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

import { CodeConnector, StaticCodeContainerResolver } from "@knowhow/connectors-code";
import {
  PgSyncStateStore,
  RunDueSyncs,
  StaticConnectorInstanceSource,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  type Connector,
} from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore } from "@knowhow/indexing";
import { PgProjectStore, PgProjectTenantIds } from "@knowhow/projects";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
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
const fakeEnricher = (): Enricher => ({
  enrichChunk: async (): Promise<ChunkEnrichment> => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  summarizeCluster: async () => {
    throw new Error("m24: not exercised");
  },
  extractEntities: async (): Promise<EntityExtraction> => ({ entities: [], relationships: [] }),
  summarizeCommunity: async () => {
    throw new Error("m24: not exercised");
  },
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { cwd, stdio: "pipe" });

describe("M24 projects runtime reload — a project source syncs without a restart, and stops when disabled", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m24-roots-")));
  const repoDir = path.join(root, "chaptered-repo");
  let runDueSyncs: RunDueSyncs;
  let runtimeStore: ReturnType<typeof composeProjectsRuntime>["store"];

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
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M24 Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [tenant, `m24-tenant-${tenant}`]);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: fakeEnricher(),
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore: new AgeGraphStore(pools, tenantResolver),
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });

    const envSource = new StaticConnectorInstanceSource([]);
    const runtime = composeProjectsRuntime({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 }, // only invalidation can make a write visible
      envSource,
      envCodeResolver: new StaticCodeContainerResolver([]),
      envClaims: () => [],
      store: new PgProjectStore({ pools, tenantResolver }),
      tenants: new PgProjectTenantIds(pools),
      allowedRoots: (t) => (t === tenant ? [root] : []),
      realpath,
      now: () => Date.now(),
      schedule: { syncIntervalMs: 1, sweepIntervalMs: 365 * 24 * 3_600_000, backfillMaxPagesPerHour: 1_000_000 },
    });
    runtimeStore = runtime.store;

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

  it("syncs a project source created while running, then stops once the project is disabled", async () => {
    await tick(); // the runtime is up and knows no projects
    expect(await sourceIds()).toEqual([]);

    const created = await runtimeStore.createProject({
      tenantId: tenant,
      name: "chaptered",
      policy: { llmEnrichment: false },
      sources: [{ source: "code", containerKey: "chaptered-repo", config: { path: repoDir, repo: "chaptered-repo", branch: "main" }, scopes: ["global"], trustTier: 2, sensitivity: "internal" }],
    });

    await tick(); // no restart, and the 1 h TTL has not elapsed: the write itself invalidated the cache
    const synced = await sourceIds();
    expect(synced).toEqual(["chaptered-repo:main:first.ts"]);

    await runtimeStore.updateProject(tenant, created.project.id, { status: "disabled" });
    writeFileSync(path.join(repoDir, "second.ts"), "export const second = 2; // added after the project was disabled\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "second");

    await tick();
    expect(await sourceIds()).toEqual(synced); // the new commit was not picked up: a disabled project does not sync

    await runtimeStore.updateProject(tenant, created.project.id, { status: "active" });
    await tick(); // and it resumes from where it left off
    expect(await sourceIds()).toEqual(["chaptered-repo:main:first.ts", "chaptered-repo:main:second.ts"]);
  }, 120_000);
});

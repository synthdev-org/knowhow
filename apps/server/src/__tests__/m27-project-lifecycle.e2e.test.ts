// The TWENTY-SEVENTH system E2E (docs/plans/plan-project-onboarding.md Phase 6): two projects each sync a real git repo
// into Postgres. Deleting one WITHOUT purge keeps its documents and chunks and removes only its sync-state row; deleting the
// other WITH purge removes exactly its documents and chunks (nothing is left to retrieve), leaves the first's untouched,
// and a repeat purge is a no-op.
//
// Real throughout: git repositories in a temp dir, `PgProjectStore`, `ProjectAdminService` + `CodeSourceDescriptor` (real
// realpath and git inspection), `composeProjectsRuntime`, `RunDueSyncs`, `PgSyncStateStore` + `ForgetContainerSyncState`,
// `DocumentIngestService`, `DeleteDocument` and `CodeDocumentPurger` over Postgres. Fakes only at ports: Embedder, Enricher.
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
  ForgetContainerSyncState,
  PgSyncStateStore,
  RunDueSyncs,
  StaticConnectorInstanceSource,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  type Connector,
} from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { ChunkEnrichment, EntityExtraction, Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DeleteDocument, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, ProjectAwarePolicyResolver } from "@knowhow/indexing";
import { CodeSourceDescriptor, PgProjectStore, PgProjectTenantIds, ProjectAdminService, projectInstanceKey } from "@knowhow/projects";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { CodeDocumentPurger } from "../projects-runtime/code-document-purger.js";
import { composeProjectsRuntime } from "../projects-runtime/compose-projects-runtime.js";
import { toContainerPolicyClearer } from "../projects-runtime/project-policy-wiring.js";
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
/** Counts EVERY Enricher method: the privacy claim is "zero", so no method may be left out. */
function countingEnricher() {
  const calls = { n: 0 };
  const count = <T,>(value: T) => async (): Promise<T> => {
    calls.n += 1;
    return value;
  };
  const enricher: Enricher = {
    enrichChunk: count<ChunkEnrichment>({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: count([]),
    summarizeCluster: count("cluster"),
    extractEntities: count<EntityExtraction>({ entities: [], relationships: [] }),
    summarizeCommunity: count("community"),
  };
  return { enricher, calls };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { cwd, stdio: "pipe" });

describe("M27 project lifecycle — delete keeps data, purge removes exactly the project's", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m27-roots-")));
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  let runDueSyncs: RunDueSyncs;
  let service: ProjectAdminService;
  let projectA: Awaited<ReturnType<ProjectAdminService["create"]>>;
  let projectB: Awaited<ReturnType<ProjectAdminService["create"]>>;

  const ids = async () => (await setupClient.query<{ source_id: string }>("SELECT source_id FROM documents WHERE tenant_id = $1 AND source = 'code' ORDER BY source_id", [tenant])).rows.map((r) => r.source_id);
  const chunkCount = async (prefix: string) =>
    Number((await setupClient.query("SELECT count(*) AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id LIKE $2", [tenant, `%${prefix}%`])).rows[0].n);
  // The runtime qualifies every source id with its connector instance key ("project-<id>-code:"), so two projects never share ids.
  const qid = (p: { project: { id: string } }, ...rest: string[]) => rest.map((r) => `${projectInstanceKey(p.project.id, "code")}:${r}`);
  const syncRows = async () => (await setupClient.query<{ connector_instance: string }>("SELECT connector_instance FROM connector_sync_state WHERE tenant_id = $1", [tenant])).rows.map((r) => r.connector_instance);
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 5));
    await runDueSyncs.execute();
  };
  const initRepo = (dir: string, files: string[]) => {
    mkdirSync(dir);
    git(dir, "init", "-b", "main");
    for (const file of files) {
      writeFileSync(path.join(dir, file), `export const ${file.replace(/\W/g, "_")} = 1; // ${file}\n`);
      git(dir, "add", "-A");
      git(dir, "commit", "-m", file);
    }
  };
  const source = (p: string) => ({ source: "code", config: { path: p }, scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const });

  beforeAll(async () => {
    initRepo(repoA, ["one.ts", "two.ts"]);
    initRepo(repoB, ["three.ts"]);

    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await runMigrations(setupClient);
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M27 Tenant', 'active') ON CONFLICT (id) DO NOTHING`, [tenant, `m27-tenant-${tenant}`]);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const syncStateStore = new PgSyncStateStore(pools, tenantResolver);
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: countingEnricher().enricher,
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore: new AgeGraphStore(pools, tenantResolver),
      containerIndexingPolicyResolver: policyStore,
    });

    const runtime = composeProjectsRuntime({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      envSource: new StaticConnectorInstanceSource([]),
      envCodeResolver: new StaticCodeContainerResolver([]),
      envClaims: () => [],
      store: projectStore,
      tenants: new PgProjectTenantIds(pools),
      allowedRoots: (t) => (t === tenant ? [root] : []),
      realpath,
      now: () => Date.now(),
      schedule: { syncIntervalMs: 1, sweepIntervalMs: 365 * 24 * 3_600_000, backfillMaxPagesPerHour: 1_000_000 },
    });
    runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map<string, Connector>([["code", new CodeConnector(runtime.codeResolver)]]),
      syncStateStore,
      documentIngest,
      tenantResolver,
      instanceSource: runtime.instanceSource,
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });
    service = new ProjectAdminService({
      store: runtime.store,
      descriptors: new Map([
        ["code", new CodeSourceDescriptor({ allowedRoots: (t) => (t === tenant ? [root] : []), realpath, discovery: new CodeGitRepoDiscovery(), isValidGlob: isValidGlobPattern })],
      ]),
      reservedKeys: { list: async () => [] },
      containerPolicy: toContainerPolicyClearer(policyStore),
      syncState: { forget: (t, i, k) => new ForgetContainerSyncState({ syncStateStore }).execute(t, i, k) },
      purgers: new Map([
        [
          "code",
          new CodeDocumentPurger({
            listFiles: (t, repo, branch) => documentStore.listCodeContainerFiles(t, repo, branch),
            deleteDocument: (t, s, id) => new DeleteDocument({ tenantResolver, documentStore }).execute(t, s, id),
            envShares: () => false,
          }),
        ],
      ]),
    });
    projectA = await service.create({ tenantId: tenant, name: "A", policy: { llmEnrichment: false }, sources: [source(repoA)] });
    projectB = await service.create({ tenantId: tenant, name: "B", policy: { llmEnrichment: false }, sources: [source(repoB)] });
    await tick();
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

  it("both projects synced: their documents are indexed and each has a sync-state row", async () => {
    expect(await ids()).toEqual([...qid(projectA, "repo-a:main:one.ts", "repo-a:main:two.ts"), ...qid(projectB, "repo-b:main:three.ts")].sort());
    expect((await syncRows()).sort()).toEqual([projectInstanceKey(projectA.project.id, "code"), projectInstanceKey(projectB.project.id, "code")].sort());
  });

  it("delete without purge: the project is gone, its documents stay searchable, no sync state lingers, the other project's state stays", async () => {
    await service.delete(tenant, projectA.project.id);

    expect(await service.list(tenant)).toHaveLength(1);
    expect(await ids()).toEqual([...qid(projectA, "repo-a:main:one.ts", "repo-a:main:two.ts"), ...qid(projectB, "repo-b:main:three.ts")].sort());
    expect(await chunkCount("repo-a:")).toBeGreaterThan(0);
    expect(await syncRows()).toEqual([projectInstanceKey(projectB.project.id, "code")]);
  }, 60_000);

  it("delete with purge: exactly that project's documents and chunks are gone; a repeat purge changes nothing", async () => {
    await service.delete(tenant, projectB.project.id, { purge: true });

    expect(await service.list(tenant)).toEqual([]);
    expect(await ids()).toEqual(qid(projectA, "repo-a:main:one.ts", "repo-a:main:two.ts"));
    expect(await chunkCount("repo-b:")).toBe(0);
    expect(await chunkCount("repo-a:")).toBeGreaterThan(0);
    expect(await syncRows()).toEqual([]);
  }, 60_000);

  it("purge alone keeps the project (disabled), is idempotent, and reports what it deleted", async () => {
    const c = await service.create({ tenantId: tenant, name: "C", policy: { llmEnrichment: false }, sources: [source(repoA)] });
    expect(await service.purge(tenant, c.project.id)).toEqual({ documentsDeleted: 2, sourcesSkipped: 0 });
    expect(await service.purge(tenant, c.project.id)).toEqual({ documentsDeleted: 0, sourcesSkipped: 0 });
    expect((await service.get(tenant, c.project.id)).project.status).toBe("disabled");
    expect(await ids()).toEqual([]);
  }, 60_000);
});

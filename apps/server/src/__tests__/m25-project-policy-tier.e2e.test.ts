// The TWENTY-FIFTH system E2E (docs/plans/plan-project-onboarding.md Phase 4): a project with llm_enrichment=off
// syncs a code source and the Enricher receives ZERO calls (every method counted), even over a stale container "on" row;
// flipping the project on makes the calls happen (the zero was the policy, not a broken harness); a failing project
// lookup fails closed to zero calls; and the tier applies with PROJECTS_ENABLED off (the lookup never depends on it).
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
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, ProjectAwarePolicyResolver } from "@knowhow/indexing";
import { PgProjectStore, PgProjectTenantIds, projectInstanceKey } from "@knowhow/projects";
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

describe("M25 project policy tier — a project with LLM off never reaches the Enricher", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const tenant = randomUUID();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m25-roots-")));
  const repoDir = path.join(root, "private-repo");
  const { enricher, calls } = countingEnricher();
  let lookupFails = false;
  let lookupFailures = 0;
  let runDueSyncs: RunDueSyncs;
  let runtimeStore: ReturnType<typeof composeProjectsRuntime>["store"];
  let policyStore: PgContainerIndexingPolicyStore;
  let documentIngest: DocumentIngestService;
  let projectId: string;

  const stamps = async () =>
    (await setupClient.query<{ source_id: string; llm_enrichment: boolean }>("SELECT source_id, llm_enrichment FROM documents WHERE tenant_id = $1 AND source = 'code' ORDER BY source_id", [tenant])).rows;
  // The runtime qualifies every source id with its connector instance key.
  const prefix = () => `${projectInstanceKey(projectId, "code")}:`;
  const chunkCount = async () => Number((await setupClient.query("SELECT count(*) AS n FROM chunks WHERE tenant_id = $1", [tenant])).rows[0].n);
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 5));
    await runDueSyncs.execute();
  };
  const commit = (file: string) => {
    writeFileSync(path.join(repoDir, file), `export const ${file.replace(/\W/g, "_")} = 1; // ${file} of the private repo\n`);
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", file);
  };

  beforeAll(async () => {
    mkdirSync(repoDir);
    git(repoDir, "init", "-b", "main");
    commit("first.ts");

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
    policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver, {
      projectPolicy: { lookup: (t, s, k) => projectStore.policyForContainer(t, s, k), llmOffContainers: (t) => projectStore.llmOffContainers(t), llmOnContainers: (t) => projectStore.llmOnContainers(t) },
    });
    documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore: new AgeGraphStore(pools, tenantResolver),
      // The same composition main.ts uses, with a switch to break the lookup.
      containerIndexingPolicyResolver: new ProjectAwarePolicyResolver({
        base: policyStore,
        lookup: {
          llmOffContainers: (t) => projectStore.llmOffContainers(t), llmOnContainers: (t) => projectStore.llmOnContainers(t),
          lookup: async (t, s, k) => {
            if (lookupFails) throw new Error("projects store unreachable");
            return projectStore.policyForContainer(t, s, k);
          },
        },
        projectSources: new Set(["code"]),
        onLookupFailure: () => void lookupFailures++,
      }),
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

  it("llm off: a full sync indexes the code but makes zero Enricher calls, even over a stale container 'on' row", async () => {
    // A stale override that, under plain Piece 1 semantics, would beat the project (tenant default is on anyway).
    await policyStore.set(tenant, "code", "private-repo", { llmEnrichment: true });
    const created = await runtimeStore.createProject({
      tenantId: tenant,
      name: "private",
      policy: { llmEnrichment: false },
      sources: [{ source: "code", containerKey: "private-repo", config: { path: repoDir, repo: "private-repo", branch: "main" }, scopes: ["global"], trustTier: 2, sensitivity: "internal" }],
    });
    projectId = created.project.id;

    await tick();

    expect(await stamps()).toEqual([{ source_id: `${prefix()}private-repo:main:first.ts`, llm_enrichment: false }]);
    expect(await chunkCount()).toBeGreaterThan(0); // indexed, just not enriched
    expect(calls.n).toBe(0);
  }, 120_000);

  it("a failing project lookup fails closed: new content is indexed with zero Enricher calls", async () => {
    await runtimeStore.updateProject(tenant, projectId, { policy: { llmEnrichment: true } }); // would allow the LLM...
    lookupFails = true; // ...but the lookup cannot say so
    commit("second.ts");

    await tick();

    expect((await stamps()).find((d) => d.source_id.endsWith("second.ts"))).toEqual({ source_id: `${prefix()}private-repo:main:second.ts`, llm_enrichment: false });
    expect(calls.n).toBe(0);
    expect(lookupFailures).toBeGreaterThan(0);
  }, 120_000);

  it("llm on: the same pipeline now calls the Enricher (the zeros above are the policy, not a broken harness)", async () => {
    lookupFails = false;
    await policyStore.delete(tenant, "code", "private-repo"); // drop the stale row so only the project decides
    commit("third.ts");

    await tick();

    expect((await stamps()).find((d) => d.source_id.endsWith("third.ts"))).toEqual({ source_id: `${prefix()}private-repo:main:third.ts`, llm_enrichment: true });
    expect(calls.n).toBeGreaterThan(0);
  }, 120_000);

  it("the tier applies with PROJECTS_ENABLED off: a direct ingest into a project-owned container gets no LLM", async () => {
    await runtimeStore.updateProject(tenant, projectId, { policy: { llmEnrichment: false } });
    const before = calls.n;

    // No runtime/instance source involved at all: this is the reindex / env-declared-instance path.
    await documentIngest.indexDocument({
      tenantId: tenant,
      source: "code",
      sourceID: "private-repo:main:env-declared.ts",
      sourceUrl: null,
      title: null,
      content: "export const viaEnv = 1; // content indexed outside the projects runtime",
      format: "plaintext",
      assertedAt: "2026-01-01T00:00:00Z",
      metadata: {},
      contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containerKey: "private-repo",
    });

    expect(calls.n).toBe(before);
    expect((await stamps()).find((d) => d.source_id.endsWith("env-declared.ts"))?.llm_enrichment).toBe(false);
  }, 120_000);
});

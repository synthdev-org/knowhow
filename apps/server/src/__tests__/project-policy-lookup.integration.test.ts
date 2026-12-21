// Integration (rule 10: test DB only): projects/'s policy reader and the composition adapters over the REAL stores.
import { randomUUID } from "node:crypto";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgContainerIndexingPolicyStore } from "@knowhow/indexing";
import { PgProjectStore, ProjectAdminService } from "@knowhow/projects";
import { PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { toContainerPolicyClearer, toProjectPolicyLookup } from "../projects-runtime/project-policy-wiring.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

describe("project policy lookup and container-policy clearing over real stores", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const [a, b] = [randomUUID(), randomUUID()];
  let projects: PgProjectStore;
  let policies: PgContainerIndexingPolicyStore;
  const source = (key: string) => ({ source: "code", containerKey: key, config: { path: `/srv/${key}` }, scopes: ["x"], trustTier: 2 as const, sensitivity: "internal" as const });

  beforeAll(async () => {
    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);
    for (const t of [a, b]) {
      await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'T', 'active') ON CONFLICT (id) DO NOTHING`, [t, `pp-${t}`]);
    }
    const tenantResolver = new PgTenantResolver(pool);
    projects = new PgProjectStore({ pools: { default: pool }, tenantResolver });
    policies = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver);
  }, 120_000);

  afterAll(async () => {
    await dropModuleSchemas(setupClient);
    // The migrations also create `public` tables dropModuleSchemas does not own; leaving them breaks the next suite.
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;",
    );
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  it("returns the owning project's policy, including layer overrides, and null for an unowned container", async () => {
    await projects.createProject({ tenantId: a, name: "p1", policy: { llmEnrichment: false, layer4Enabled: true }, sources: [source("k1")] });
    expect(await projects.policyForContainer(a, "code", "k1")).toEqual({ llmEnrichment: false, layer4Enabled: true });
    expect(await projects.policyForContainer(a, "code", "unowned")).toBeNull();
    expect(await projects.policyForContainer(a, "confluence", "k1")).toBeNull();
  });

  it("still returns the policy once the project is disabled (a disabled project stays bound)", async () => {
    const { project } = await projects.createProject({ tenantId: a, name: "p2", policy: { llmEnrichment: false }, sources: [source("k2")] });
    await projects.updateProject(a, project.id, { status: "disabled" });
    expect(await projects.policyForContainer(a, "code", "k2")).toEqual({ llmEnrichment: false });
  });

  it("never reveals another tenant's project", async () => {
    await projects.createProject({ tenantId: b, name: "pb", policy: { llmEnrichment: false }, sources: [source("kb")] });
    expect(await projects.policyForContainer(a, "code", "kb")).toBeNull();
  });

  it("the clearer drops a stale container override and is safe to repeat", async () => {
    await policies.set(a, "code", "k1", { llmEnrichment: true });
    expect(await policies.get(a, "code", "k1")).not.toBeNull();
    const clearer = toContainerPolicyClearer(policies);
    await clearer.clear(a, "code", "k1");
    await clearer.clear(a, "code", "k1");
    expect(await policies.get(a, "code", "k1")).toBeNull();
  });

  it("resolves with the project tier: project off beats a tenant default on, and a container 'on' cannot widen it", async () => {
    await policies.set(a, "code", "k1", { llmEnrichment: true });
    const project = await projects.policyForContainer(a, "code", "k1");
    const effective = await policies.resolve({ tenantId: a, source: "code", containerKey: "k1", language: null, project: project! });
    expect(effective.llmEnrichment).toBe(false);
    expect(effective.resolvedFrom.llmEnrichment).toBe("project");
    // control: with no project given, the plain Piece 1 semantics apply
    expect((await policies.resolve({ tenantId: a, source: "code", containerKey: "k1", language: null })).llmEnrichment).toBe(true);
  });

  it("a project policy edit re-stamps its documents, and removing the project never widens them", async () => {
    const t = randomUUID();
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'T', 'active')`, [t, `pp-${t}`]);
    const tenantResolver = new PgTenantResolver(pool);
    const aware = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver, { projectPolicy: toProjectPolicyLookup(projects) });
    const service = new ProjectAdminService({ store: projects, containerPolicy: toContainerPolicyClearer(aware) } as never);
    const { project } = await projects.createProject({ tenantId: t, name: "rs", policy: { llmEnrichment: true }, sources: [source("rk")] });
    for (const n of [1, 2]) {
      await setupClient.query(`INSERT INTO documents (tenant_id, source, source_id, content, container_key, llm_enrichment) VALUES ($1, 'code', $2, 'x', 'rk', true)`, [t, `d${n}`]);
    }
    const stamps = async () => (await setupClient.query<{ v: boolean }>(`SELECT llm_enrichment AS v FROM documents WHERE tenant_id = $1`, [t])).rows.map((r) => r.v);

    await service.update({ tenantId: t, projectId: project.id, policy: { llmEnrichment: false } });
    expect(await stamps()).toEqual([false, false]);
    await service.update({ tenantId: t, projectId: project.id, policy: { llmEnrichment: true } });
    expect(await stamps()).toEqual([true, true]);

    await service.update({ tenantId: t, projectId: project.id, policy: { llmEnrichment: false } });
    await aware.setTenantDefault(t, true);
    await service.delete(t, project.id);
    expect(await stamps()).toEqual([false, false]);
  });

  it("a tenant default flipped off leaves an LLM-on project's documents stamped on", async () => {
    const t = randomUUID();
    await setupClient.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'T', 'active')`, [t, `pd-${t}`]);
    const tenantResolver = new PgTenantResolver(pool);
    const aware = new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver, { projectPolicy: toProjectPolicyLookup(projects) });
    await projects.createProject({ tenantId: t, name: "on", policy: { llmEnrichment: true }, sources: [source("ok")] });
    await setupClient.query(`INSERT INTO documents (tenant_id, source, source_id, content, container_key, llm_enrichment) VALUES ($1, 'code', 'p1', 'x', 'ok', true), ($1, 'code', 'p2', 'x', 'other', true)`, [t]);

    await aware.setTenantDefault(t, false);

    const rows = await setupClient.query<{ k: string; v: boolean }>(`SELECT container_key AS k, llm_enrichment AS v FROM documents WHERE tenant_id = $1 ORDER BY container_key`, [t]);
    expect(rows.rows).toEqual([{ k: "ok", v: true }, { k: "other", v: false }]);
  });
});

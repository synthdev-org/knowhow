// The one per-adapter integration suite for projects/ (spec-projects.md "Testing"). Real Postgres only
// (rule-testing rules 7 and 10: runs only against a dedicated test database, enforced by
// tools/assert-safe-test-postgres.ts). Applies this module's OWN migration verbatim. Two sections like webhook's: the
// real store as the superuser pool (functional behaviour, constraints, concurrency), then RLS via a disposable non-owner
// role, because owners and superusers bypass RLS whatever FORCE says.
//
// Requires the `postgres` compose service: docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ProjectAdminService } from "../../app/project-admin-service.js";
import { codeDescriptorFixture } from "../../app/test-support.js";
import { ProjectNotFoundError, ValidationError } from "../../domain/errors.js";
import type { NewProjectSource } from "../../domain/ports.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";
import { PgProjectStore } from "./pg-project-store.js";
import { PgProjectTenantIds } from "./pg-project-tenant-ids.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(path.join(CURRENT_DIR, "migrations/0001_create_project.sql"), "utf-8");
const TENANT_IDS_FN = readFileSync(path.join(CURRENT_DIR, "migrations/0002_create_project_source_active_tenant_ids_fn.sql"), "utf-8");
const ROLE = "projects_rls_test_role";
const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const SET_TENANT = "SELECT set_config('app.tenant_id', $1, true)";

const source = (key: string, over: Partial<NewProjectSource> = {}): NewProjectSource => ({
  source: "code", containerKey: key, config: { path: `/srv/repos/${key}`, repo: key, branch: "main" }, scopes: ["eng"], trustTier: 2, sensitivity: "internal", ...over,
});
const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

describe("projects adapters/postgres — real Postgres", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const store = new PgProjectStore({ pools: { default: pool as unknown as PgPool } as TenantPoolMap, tenantResolver: resolver });

  const grantToRole = () => setup.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON project, project_source TO ${ROLE};`);

  beforeAll(async () => {
    await setup.connect();
    await setup.query("DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    await setup.query(MIGRATION);
    await setup.query(TENANT_IDS_FN);
    await setup.query(`DROP ROLE IF EXISTS ${ROLE}; CREATE ROLE ${ROLE} NOLOGIN;`);
    await grantToRole();
  });

  afterAll(async () => {
    await pool.end();
    await setup.query("DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    await setup.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setup.end();
  });

  it("enables and forces row level security on both tables", async () => {
    const { rows } = await setup.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('project','project_source') ORDER BY relname",
    );
    expect(rows).toEqual([
      { relname: "project", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "project_source", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("the migration is re-runnable after a clean drop (idempotent bootstrap)", async () => {
    await setup.query("DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    await setup.query(MIGRATION);
    await setup.query("DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    await setup.query(MIGRATION);
    await setup.query(TENANT_IDS_FN);
    await grantToRole(); // the recreated tables lost the RLS role's grants
  });

  it("lists exactly the tenants with an active source of an active project, across RLS", async () => {
    const [on, off, srcOff] = [randomUUID(), randomUUID(), randomUUID()];
    await store.createProject({ tenantId: on, name: "p", policy: { llmEnrichment: false }, sources: [source("k")] });
    const disabled = await store.createProject({ tenantId: off, name: "p", policy: { llmEnrichment: false }, sources: [source("k")] });
    await store.updateProject(off, disabled.project.id, { status: "disabled" });
    const noSource = await store.createProject({ tenantId: srcOff, name: "p", policy: { llmEnrichment: false }, sources: [source("k")] });
    await store.updateSource(srcOff, noSource.project.id, noSource.sources[0]!.id, { status: "disabled" });
    const ids = await new PgProjectTenantIds({ default: pool as unknown as PgPool } as TenantPoolMap).list();
    expect(ids).toContain(on);
    expect(ids).not.toContain(off);
    expect(ids).not.toContain(srcOff);
  });

  it("creates, reads, lists, updates and removes with real constraints", async () => {
    const t = randomUUID();
    const created = await store.createProject({ tenantId: t, name: "chaptered", policy: { llmEnrichment: false, layer4Enabled: true }, sources: [source("a"), source("b")] });
    expect(created.project.policy).toEqual({ llmEnrichment: false, layer4Enabled: true });
    expect(created.sources.map((s) => s.containerKey).sort()).toEqual(["a", "b"]);

    expect((await store.getProject(t, created.project.id))?.sources).toHaveLength(2);
    expect(await store.listContainerKeys(t, "code")).toEqual(expect.arrayContaining(["a", "b"]));
    expect(await store.counts(t)).toEqual({ projects: 1, sources: 2 });

    const renamed = await store.updateProject(t, created.project.id, { name: "renamed", policy: { llmEnrichment: true } });
    expect(renamed).toMatchObject({ name: "renamed", policy: { llmEnrichment: true } });
    const upd = await store.updateSource(t, created.project.id, created.sources[0]!.id, { status: "disabled", config: { path: "/srv/repos/a", repo: "a", branch: "dev" } });
    expect(upd).toMatchObject({ status: "disabled", config: { branch: "dev" }, containerKey: "a" });

    await store.removeSource(t, created.project.id, created.sources[1]!.id);
    expect((await store.getProject(t, created.project.id))?.sources).toHaveLength(1);
  });

  it("rejects a duplicate project name (case-insensitive) and a duplicate container key as clean validation errors", async () => {
    const t = randomUUID();
    await store.createProject({ tenantId: t, name: "Alpha", policy: { llmEnrichment: false }, sources: [source("a")] });
    await expect(store.createProject({ tenantId: t, name: "ALPHA", policy: { llmEnrichment: false }, sources: [source("z")] })).rejects.toMatchObject({ field: "name", reason: "duplicate" });
    await expect(store.createProject({ tenantId: t, name: "Beta", policy: { llmEnrichment: false }, sources: [source("a")] })).rejects.toMatchObject({ field: "containerKey", reason: "duplicate" });
    // the failed create left nothing behind (one transaction)
    expect(await store.counts(t)).toEqual({ projects: 1, sources: 1 });
  });

  it("two simultaneous creates of the same container key: exactly one wins, the other gets a validation error", async () => {
    const t = randomUUID();
    const results = await Promise.allSettled(
      ["p1", "p2", "p3", "p4"].map((name) => store.createProject({ tenantId: t, name, policy: { llmEnrichment: false }, sources: [source("same")] })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x): x is PromiseRejectedResult => x.status === "rejected")) {
      expect(r.reason).toBeInstanceOf(ValidationError);
      expect(r.reason).toMatchObject({ field: "containerKey", reason: "duplicate" });
    }
    expect(await store.counts(t)).toEqual({ projects: 1, sources: 1 });
  });

  it("the same container key is fine for a different tenant or a different source type", async () => {
    const [t1, t2] = [randomUUID(), randomUUID()];
    await store.createProject({ tenantId: t1, name: "p", policy: { llmEnrichment: false }, sources: [source("k"), source("k", { source: "other" })] });
    await store.createProject({ tenantId: t2, name: "p", policy: { llmEnrichment: false }, sources: [source("k")] });
  });

  it("a tenant cannot read, update or remove another tenant's project through the store", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const mine = await store.createProject({ tenantId: a, name: "mine", policy: { llmEnrichment: false }, sources: [source("m")] });
    expect(await store.getProject(b, mine.project.id)).toBeUndefined();
    expect(await store.listProjects(b)).toEqual([]);
    await expect(store.updateProject(b, mine.project.id, { name: "x" })).rejects.toThrow();
    await expect(store.removeSource(b, mine.project.id, mine.sources[0]!.id)).rejects.toThrow();
  });

  it("deleteProject removes the project and its sources only, is tenant-scoped, and answers not-found on a repeat", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const gone = await store.createProject({ tenantId: a, name: "gone", policy: { llmEnrichment: false }, sources: [source("g1"), source("g2")] });
    const kept = await store.createProject({ tenantId: a, name: "kept", policy: { llmEnrichment: false }, sources: [source("k1")] });
    await expect(store.deleteProject(b, gone.project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await store.counts(a)).toEqual({ projects: 2, sources: 3 });
    await store.deleteProject(a, gone.project.id);
    expect(await store.counts(a)).toEqual({ projects: 1, sources: 1 });
    expect((await store.getProject(a, kept.project.id))?.sources).toHaveLength(1);
    expect(await store.listContainerKeys(a, "code")).toEqual(["k1"]);
    await expect(store.deleteProject(a, gone.project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it("the use cases run end to end against it: create over real tables, then a repeat is rejected", async () => {
    const t = randomUUID();
    const service = new ProjectAdminService({
      store,
      descriptors: new Map([["code", codeDescriptorFixture({ roots: { [t]: ["/srv/repos"] } })]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
    });
    const input = { tenantId: t, name: "e2e", policy: { llmEnrichment: false }, sources: [{ source: "code", config: { path: "/srv/repos/a" }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const }] };
    const created = await service.create(input);
    expect(created.sources[0]!.containerKey).toBe("a");
    expect(await service.create({ ...input, name: "e2e-2" })).toMatchObject({ sources: [{ containerKey: "a-2" }] });
  });

  describe("row level security (as a non-owner role)", () => {
    const [a, b] = [randomUUID(), randomUUID()];
    beforeAll(async () => {
      await store.createProject({ tenantId: a, name: "rls-a", policy: { llmEnrichment: false }, sources: [source("rls-a")] });
      await store.createProject({ tenantId: b, name: "rls-b", policy: { llmEnrichment: false }, sources: [source("rls-b")] });
    });

    it("shows a tenant only its own projects and sources", async () => {
      await setup.query("BEGIN");
      try {
        await setup.query(`SET LOCAL ROLE ${ROLE};`);
        await setup.query(SET_TENANT, [a]);
        const projects = await setup.query<{ name: string }>("SELECT name FROM project WHERE name LIKE 'rls-%'");
        const sources = await setup.query<{ container_key: string }>("SELECT container_key FROM project_source WHERE container_key LIKE 'rls-%'");
        expect(projects.rows).toEqual([{ name: "rls-a" }]);
        expect(sources.rows).toEqual([{ container_key: "rls-a" }]);
      } finally {
        await setup.query("COMMIT");
      }
    });

    it("refuses to insert a row for another tenant", async () => {
      await setup.query("BEGIN");
      try {
        await setup.query(`SET LOCAL ROLE ${ROLE};`);
        await setup.query(SET_TENANT, [a]);
        await expect(setup.query("INSERT INTO project (tenant_id, name, llm_enrichment) VALUES ($1, 'sneaky', false)", [b])).rejects.toThrow(/row-level security/);
      } finally {
        await setup.query("ROLLBACK");
      }
    });

    it("fails closed when no tenant is set", async () => {
      await setup.query("BEGIN");
      try {
        await setup.query(`SET LOCAL ROLE ${ROLE};`);
        await expect(setup.query("SELECT name FROM project")).rejects.toThrow();
      } finally {
        await setup.query("ROLLBACK");
      }
    });
  });
});

// Unit tests with a scripted pool (rule-testing rule 4: fakes at the port). The real behaviour (constraints, RLS) is the
// integration suite's job; here: tenant resolution gates every call, SQL always carries the tenant, constraint
// violations map to the clean validation error, rows map to plain DTOs.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError } from "../../domain/errors.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";
import { PgProjectStore } from "./pg-project-store.js";

interface Call {
  sql: string;
  params: unknown[] | undefined;
}

function scriptedPool(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] } | Error) {
  const calls: Call[] = [];
  let released = 0;
  const pool: PgPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { rows: [] };
        const out = handler(sql, params);
        if (out instanceof Error) throw out;
        return out as never;
      },
      release: () => void released++,
    }),
  };
  return { pool, calls, released: () => released };
}

const resolver: TenantResolver = { resolve: async (id) => (id === "gone" ? { ok: false, reason: "suspended" } : { ok: true, dbTarget: null }) };
const storeOver = (pool: PgPool) => new PgProjectStore({ pools: { default: pool } as TenantPoolMap, tenantResolver: resolver });

const projectRow = (over: Record<string, unknown> = {}) => ({
  tenant_id: "t-1", id: "p-1", name: "n", status: "active", llm_enrichment: false, layer2_enabled: null, layer4_enabled: true,
  created_at: new Date("2026-01-01T00:00:00Z"), updated_at: "2026-01-02T00:00:00Z", ...over,
});
const sourceRow = (over: Record<string, unknown> = {}) => ({
  tenant_id: "t-1", id: "s-1", project_id: "p-1", source: "code", container_key: "a", config: { path: "/p" }, scopes: ["x"], trust_tier: 2,
  sensitivity: "internal", status: "active", created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z"), ...over,
});
const uniqueViolation = (constraint: string) => Object.assign(new Error("dup"), { code: "23505", constraint });

describe("PgProjectStore", () => {
  it("sourceIdsWithSecret reads only ids, filtered by tenant, never the sealed value", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [{ source_id: "s-1" }, { source_id: "s-2" }] }));
    expect([...(await storeOver(pool).sourceIdsWithSecret("t-1"))]).toEqual(["s-1", "s-2"]);
    const q = calls.find((c) => c.sql.includes("project_source_secret"))!;
    expect(q.sql).toBe("SELECT source_id FROM project_source_secret WHERE tenant_id = $1");
    expect(q.params).toEqual(["t-1"]);
  });

  it("refuses an unusable tenant before touching a pool", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    await expect(storeOver(pool).listProjects("gone")).rejects.toThrow(/suspended/);
    expect(calls).toEqual([]);
  });

  it("sets the tenant for the transaction and filters every read by it", async () => {
    const { pool, calls } = scriptedPool((sql) => ({ rows: sql.includes("project_source") ? [sourceRow()] : [projectRow()] }));
    await storeOver(pool).listProjects("t-1");
    expect(calls[1]).toEqual({ sql: "SELECT set_config('app.tenant_id', $1, true)", params: ["t-1"] });
    const reads = calls.filter((c) => c.sql.startsWith("SELECT * FROM"));
    expect(reads).toHaveLength(2);
    for (const r of reads) expect(r.params).toEqual(["t-1"]);
  });

  it("maps rows to plain DTOs: ISO dates, inherited layers omitted", async () => {
    const { pool } = scriptedPool((sql) => ({ rows: sql.includes("project_source") ? [sourceRow()] : [projectRow()] }));
    const [one] = await storeOver(pool).listProjects("t-1");
    expect(one!.project).toEqual({
      id: "p-1", tenantId: "t-1", name: "n", status: "active", policy: { llmEnrichment: false, layer4Enabled: true },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(one!.sources[0]).toMatchObject({ projectId: "p-1", containerKey: "a", trustTier: 2, config: { path: "/p" } });
  });

  it("creates the project and its sources in one transaction, committing once", async () => {
    const { pool, calls, released } = scriptedPool((sql) => ({ rows: [sql.startsWith("INSERT INTO project (") ? projectRow() : sourceRow()] }));
    const out = await storeOver(pool).createProject({
      tenantId: "t-1", name: "n", policy: { llmEnrichment: false },
      sources: [{ source: "code", containerKey: "a", config: { path: "/p" }, scopes: ["x"], trustTier: 2, sensitivity: "internal" }],
    });
    expect(out.sources).toHaveLength(1);
    expect(calls.map((c) => c.sql).filter((s) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(s))).toEqual(["BEGIN", "COMMIT"]);
    expect(calls.find((c) => c.sql.startsWith("INSERT INTO project_source"))!.params![4]).toBe('{"path":"/p"}');
    expect(released()).toBe(1);
  });

  it.each([
    ["uq_project_tenant_name", "name"],
    ["uq_project_source_container", "containerKey"],
  ])("turns a %s violation into a duplicate validation error and rolls back", async (constraint, field) => {
    const { pool, calls, released } = scriptedPool(() => uniqueViolation(constraint));
    const error = await storeOver(pool).createProject({ tenantId: "t-1", name: "n", policy: { llmEnrichment: true }, sources: [] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ field, reason: "duplicate" });
    expect(calls.at(-1)!.sql).toBe("ROLLBACK");
    expect(released()).toBe(1);
  });

  it("does not swallow other database errors", async () => {
    const { pool } = scriptedPool(() => new Error("connection reset"));
    await expect(storeOver(pool).addSource("t-1", "p-1", { source: "code", containerKey: "a", config: {}, scopes: ["x"], trustTier: 1, sensitivity: "public" })).rejects.toThrow("connection reset");
  });

  it("reports a missing project or source with typed errors", async () => {
    const { pool } = scriptedPool(() => ({ rows: [] }));
    const store = storeOver(pool);
    await expect(store.updateProject("t-1", "p", { name: "x" })).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(store.addSource("t-1", "p", { source: "code", containerKey: "a", config: {}, scopes: ["x"], trustTier: 1, sensitivity: "public" })).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(store.updateSource("t-1", "p", "s", {})).rejects.toBeInstanceOf(ProjectSourceNotFoundError);
    await expect(store.removeSource("t-1", "p", "s")).rejects.toBeInstanceOf(ProjectSourceNotFoundError);
    await expect(store.getProject("t-1", "p")).resolves.toBeUndefined();
  });

  it("merges a partial update over the current row", async () => {
    const { pool, calls } = scriptedPool((sql) => ({ rows: [sql.startsWith("UPDATE") ? projectRow({ name: "new" }) : projectRow()] }));
    await storeOver(pool).updateProject("t-1", "p-1", { name: "new" });
    expect(calls.find((c) => c.sql.startsWith("UPDATE"))!.params).toEqual(["t-1", "p-1", "new", "active", false, null, true]);
  });

  it("returns integer counts", async () => {
    const { pool } = scriptedPool(() => ({ rows: [{ projects: "3", sources: "7" }] }));
    await expect(storeOver(pool).counts("t-1")).resolves.toEqual({ projects: 3, sources: 7 });
  });

  describe("policyForContainer (the project tier of the privacy guarantee)", () => {
    it("returns the owning project's policy in one tenant-scoped read, ignoring project and source status", async () => {
      const { pool, calls } = scriptedPool(() => ({ rows: [projectRow({ status: "disabled" })] }));
      const policy = await storeOver(pool).policyForContainer("t-1", "code", "a");
      expect(policy).toEqual({ llmEnrichment: false, layer4Enabled: true });
      const read = calls.find((c) => c.sql.includes("FROM project_source"))!;
      expect(read.params).toEqual(["t-1", "code", "a"]);
      expect(read.sql).toContain("s.tenant_id = $1");
      expect(read.sql).not.toMatch(/status/);
    });

    it("returns null when no project owns the container", async () => {
      const { pool } = scriptedPool(() => ({ rows: [] }));
      expect(await storeOver(pool).policyForContainer("t-1", "code", "nope")).toBeNull();
    });

    it("throws (never returns null) when the read fails, so the consumer can fail closed", async () => {
      const { pool, released } = scriptedPool(() => new Error("connection reset"));
      await expect(storeOver(pool).policyForContainer("t-1", "code", "a")).rejects.toThrow("connection reset");
      expect(released()).toBe(1);
    });

    it("throws for an unusable tenant rather than reporting no project", async () => {
      const { pool } = scriptedPool(() => ({ rows: [] }));
      await expect(storeOver(pool).policyForContainer("gone", "code", "a")).rejects.toThrow(/suspended/);
    });
  });
});

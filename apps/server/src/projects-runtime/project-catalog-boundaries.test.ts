// Ordering, caps and truncation edges of the projects catalog adapter (INV-S7, A8).
import type { ProjectWithSources } from "@knowhow/projects";
import { describe, expect, it } from "vitest";

import { createProjectCatalog, MAX_CATALOG_PROJECTS, MAX_CATALOG_TAGS } from "./project-catalog.js";

const row = (id: string, name: string, scopes: string[], status: "active" | "disabled" = "active"): ProjectWithSources => ({
  project: { id, tenantId: "t1", name, status, policy: { llmEnrichment: false }, createdAt: "x", updatedAt: "x" },
  sources: [{ id: `${id}-s`, projectId: id, tenantId: "t1", source: "code", containerKey: "K", config: {}, scopes, trustTier: 2, sensitivity: "internal", status: "active", createdAt: "x", updatedAt: "x" }],
});
const list = async (rows: ProjectWithSources[], extra = {}) => {
  const out = await createProjectCatalog({ enabled: true, admin: { list: async () => rows }, ...extra }).listProjects({ tenantId: "t1" });
  if (out.status !== "ok") throw new Error("expected ok");
  return out;
};
const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${String(i).padStart(3, "0")}`);

describe("project catalog ordering", () => {
  it("sorts names by code unit (uppercase, then underscore, then lowercase), not by locale", async () => {
    const out = await list([row("1", "p0", []), row("2", "P1", []), row("3", "_p", []), row("4", "a", []), row("5", "Z", [])]);
    expect(out.projects.map((p) => p.name)).toEqual(["P1", "Z", "_p", "a", "p0"]);
  });
  it("breaks name ties by id, deterministically", async () => {
    const out = await list([row("b", "same", ["x"]), row("a", "same", ["y"])]);
    expect(out.projects.map((p) => p.scopes[0])).toEqual(["y", "x"]);
  });
  it("sorts the tag set by code unit and de-duplicates across sources", async () => {
    const r = row("1", "p", ["b", "B", "a"]);
    const out = await list([{ ...r, sources: [...r.sources, { ...r.sources[0]!, id: "s2", scopes: ["a", "_"] }] }]);
    expect(out.projects[0]!.scopes).toEqual(["B", "_", "a", "b"]);
  });
});

describe("project catalog caps", () => {
  it("documents the defaults", () => {
    expect(MAX_CATALOG_PROJECTS).toBe(200);
    expect(MAX_CATALOG_TAGS).toBe(20);
  });
  it.each([[19, false, 19], [20, false, 20], [21, true, 20]])("%i tags: truncated %s, %i returned", async (n, truncated, kept) => {
    const out = await list([row("1", "p", tags(n))]);
    expect(out.truncated).toBe(truncated);
    expect(out.projects[0]!.scopes).toEqual(tags(n).slice(0, kept));
  });
  it.each([[2, false], [3, false], [4, true]])("%i projects with a cap of 3: truncated %s", async (n, truncated) => {
    const out = await list(Array.from({ length: n }, (_, i) => row(String(i), `p${i}`, [])), { maxProjects: 3 });
    expect(out.truncated).toBe(truncated);
    expect(out.projects).toHaveLength(Math.min(n, 3));
  });
  it("a tag overflow on a project beyond the project cap does not matter, the project cap already flags truncation", async () => {
    const out = await list([row("1", "a", []), row("2", "b", tags(30))], { maxProjects: 1 });
    expect(out.truncated).toBe(true);
    expect(out.projects).toHaveLength(1);
  });
  it("a tag overflow on a DISABLED project does not truncate (it has no tags)", async () => {
    const out = await list([row("1", "p", tags(30), "disabled")]);
    expect(out.truncated).toBe(false);
    expect(out.projects[0]).toEqual({ name: "p", enabled: false, scopes: [] });
  });
  it("honours a custom tag cap", async () => {
    const out = await list([row("1", "p", tags(5))], { maxTags: 2 });
    expect(out.projects[0]!.scopes).toEqual(["t000", "t001"]);
    expect(out.truncated).toBe(true);
  });
});

describe("project catalog failure states", () => {
  it("never reaches the store when disabled, and slow-but-finishing within the timeout is still ok", async () => {
    let calls = 0;
    const off = await createProjectCatalog({ enabled: false, admin: { list: async () => (calls++, []) } }).listProjects({ tenantId: "t1" });
    expect(off).toEqual({ status: "unavailable", reason: "projects_disabled" });
    expect(calls).toBe(0);
    const slow = await createProjectCatalog({ enabled: true, timeoutMs: 1000, admin: { list: () => new Promise((r) => setTimeout(() => r([row("1", "p", ["x"])]), 20)) } }).listProjects({ tenantId: "t1" });
    expect(slow.status).toBe("ok");
  });
  it("logs a store failure once without the error message", async () => {
    const warns: unknown[] = [];
    const out = await createProjectCatalog({ enabled: true, admin: { list: async () => { throw new Error("password=hunter2"); } }, warn: (e, f) => warns.push([e, f]) }).listProjects({ tenantId: "t1" });
    expect(out).toEqual({ status: "unavailable", reason: "store_error" });
    expect(warns).toEqual([["mcp_projects_catalog_failed", { error: "Error" }]]);
  });
});

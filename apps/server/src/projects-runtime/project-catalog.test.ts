import type { ProjectWithSources } from "@knowhow/projects";
import { describe, expect, it, vi } from "vitest";

import { createProjectCatalog } from "./project-catalog.js";

function row(id: string, name: string, status: "active" | "disabled", sources: { scopes: string[]; status?: "active" | "disabled" }[]): ProjectWithSources {
  return {
    project: { id, tenantId: "t1", name, status, policy: { llmEnrichment: false }, createdAt: "x", updatedAt: "x" },
    sources: sources.map((s, i) => ({
      id: `${id}-s${i}`,
      projectId: id,
      tenantId: "t1",
      source: "code",
      containerKey: "SECRET-REPO-KEY",
      config: { repo: "secret/repo" },
      scopes: s.scopes,
      trustTier: 2,
      sensitivity: "internal",
      status: s.status ?? "active",
      createdAt: "x",
      updatedAt: "x",
    })),
  };
}

const catalog = (rows: ProjectWithSources[], extra: Partial<Parameters<typeof createProjectCatalog>[0]> = {}) =>
  createProjectCatalog({ enabled: true, admin: { list: async () => rows }, ...extra });

describe("createProjectCatalog", () => {
  it("is unavailable/projects_disabled when PROJECTS_ENABLED is off, without reading the store", async () => {
    let called = false;
    const c = createProjectCatalog({ enabled: false, admin: { list: async () => ((called = true), []) } });
    expect(await c.listProjects({ tenantId: "t1" })).toEqual({ status: "unavailable", reason: "projects_disabled" });
    expect(called).toBe(false);
  });

  it("maps to name, enabled and the union of active sources' tags, with nothing else (INV-S7)", async () => {
    const out = await catalog([row("p1", "Billing", "active", [{ scopes: ["project:billing", "group:eng"] }, { scopes: ["project:billing"] }, { scopes: ["project:old"], status: "disabled" }])]).listProjects({ tenantId: "t1" });
    expect(out).toEqual({ status: "ok", truncated: false, projects: [{ name: "Billing", enabled: true, scopes: ["group:eng", "project:billing"] }] });
    expect(JSON.stringify(out)).not.toMatch(/SECRET|containerKey|config|trustTier|secret/i);
  });

  it("gives a disabled project no tags, and an empty store is an honest empty ok", async () => {
    expect(await catalog([row("p1", "Old", "disabled", [{ scopes: ["project:old"] }])]).listProjects({ tenantId: "t1" })).toMatchObject({ projects: [{ enabled: false, scopes: [] }] });
    expect(await catalog([]).listProjects({ tenantId: "t1" })).toEqual({ status: "ok", projects: [], truncated: false });
  });

  it("sets truncated when the project cap or the tag cap cuts data, and keeps a stable order", async () => {
    const rows = [row("p3", "C", "active", []), row("p1", "A", "active", []), row("p2", "B", "active", [])];
    expect(await catalog(rows, { maxProjects: 2 }).listProjects({ tenantId: "t1" })).toMatchObject({ truncated: true, projects: [{ name: "A" }, { name: "B" }] });
    expect(await catalog(rows, { maxProjects: 3 }).listProjects({ tenantId: "t1" })).toMatchObject({ truncated: false });
    const tags = row("p1", "A", "active", [{ scopes: ["a", "b", "c"] }]);
    expect(await catalog([tags], { maxTags: 2 }).listProjects({ tenantId: "t1" })).toMatchObject({ truncated: true, projects: [{ scopes: ["a", "b"] }] });
    expect(await catalog([tags], { maxTags: 3 }).listProjects({ tenantId: "t1" })).toMatchObject({ truncated: false });
  });

  it("is unavailable/store_error on a store error and on a hang, never an empty ok", async () => {
    const failing = createProjectCatalog({ enabled: true, admin: { list: async () => Promise.reject(new Error("boom")) } });
    expect(await failing.listProjects({ tenantId: "t1" })).toEqual({ status: "unavailable", reason: "store_error" });
    const hung = createProjectCatalog({ enabled: true, timeoutMs: 1, admin: { list: () => new Promise(() => undefined) } });
    expect(await hung.listProjects({ tenantId: "t1" })).toEqual({ status: "unavailable", reason: "store_error" });
  });

  it("reports a non-Error rejection as an unknown error name in the warning, never its text", async () => {
    const warn = vi.fn();
    const catalog = createProjectCatalog({ enabled: true, warn, admin: { list: async () => Promise.reject("secret text") } });
    expect(await catalog.listProjects({ tenantId: "t1" })).toEqual({ status: "unavailable", reason: "store_error" });
    expect(warn).toHaveBeenCalledWith("mcp_projects_catalog_failed", { error: "unknown" });
  });

  it("passes the tenant it was given to the store", async () => {
    const seen: string[] = [];
    await createProjectCatalog({ enabled: true, admin: { list: async (t) => (seen.push(t), []) } }).listProjects({ tenantId: "tenant-x" });
    expect(seen).toEqual(["tenant-x"]);
  });
});

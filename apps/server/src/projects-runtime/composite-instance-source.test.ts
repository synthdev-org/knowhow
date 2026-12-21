import { describe, expect, it, vi } from "vitest";
import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";

import { CompositeConnectorInstanceSource } from "./composite-instance-source.js";
import { ProjectsConnectorInstanceSource } from "./projects-instance-source.js";
import { envInstance, projectSource, T1, T2 } from "./test-support.js";

function composite(envInstances: ReturnType<typeof envInstance>[], sources: ReturnType<typeof projectSource>[], claims = envInstances.flatMap((i) => i.containers.map((c) => ({ tenantId: i.tenantId, source: i.source, containerKey: c.containerKey }))), warn = vi.fn()) {
  const projects = new ProjectsConnectorInstanceSource({ listActive: async () => sources, now: () => 0, ttlMs: 1 });
  return { c: new CompositeConnectorInstanceSource({ env: new StaticConnectorInstanceSource(envInstances), projects, envClaims: () => claims, warn }), warn };
}

const flat = (list: Awaited<ReturnType<CompositeConnectorInstanceSource["list"]>>) => list.flatMap((i) => i.containers.map((c) => `${i.connectorInstance}/${c.containerKey}`));

describe("CompositeConnectorInstanceSource", () => {
  it("unions env and project instances", async () => {
    const { c } = composite([envInstance("env-a", "x")], [projectSource({ containerKey: "a" })]);
    expect(flat(await c.list())).toEqual(["env-a/x", "project-p1-code/a"]);
  });

  it("env wins on a (tenant, source, key) collision, dropping only the shadowed container, and warns once", async () => {
    const { c, warn } = composite([envInstance("env-a", "a")], [projectSource({ containerKey: "a" }), projectSource({ containerKey: "b" })]);
    expect(flat(await c.list())).toEqual(["env-a/a", "project-p1-code/b"]);
    await c.list();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("projects_source_shadowed", { tenantId: T1, source: "code", containerKey: "a" });
  });

  it("drops a project instance whose every container is shadowed", async () => {
    const { c } = composite([envInstance("env-a", "a")], [projectSource({ containerKey: "a" })]);
    expect(flat(await c.list())).toEqual(["env-a/a"]);
  });

  it("the same key under another tenant or another source type does not collide", async () => {
    const { c } = composite([envInstance("env-a", "a", "code", T2), envInstance("env-b", "a", "github")], [projectSource({ containerKey: "a" })]);
    expect(flat(await c.list())).toContain("project-p1-code/a");
  });

  it("an env container of a disabled source still shadows (it is absent from the runtime list but its connector resolves it)", async () => {
    const claims = [{ tenantId: T1, source: "code", containerKey: "a" }];
    const { c } = composite([], [projectSource({ containerKey: "a" })], claims);
    expect(flat(await c.list())).toEqual([]);
    expect(c.isShadowed(claims[0]!)).toBe(true);
    expect(c.isShadowed({ ...claims[0]!, containerKey: "zzz" })).toBe(false);
  });

  it("rejects when the project source rejects (the runtime keeps its last good list)", async () => {
    const c = new CompositeConnectorInstanceSource({
      env: new StaticConnectorInstanceSource([]),
      projects: { list: () => Promise.reject(new Error("x")) },
      envClaims: () => [],
    });
    await expect(c.list()).rejects.toThrow("x");
  });
});

describe("CompositeConnectorInstanceSource: case-insensitive containers (Phase 8, A5)", () => {
  it.each([
    ["github", "Acme/Repo", "acme/repo"],
    ["confluence", "dev", "DEV"],
  ])("a %s env claim %s shadows the project's %s", async (source, envKey, projectKey) => {
    const { c } = composite([envInstance("env-a", envKey, source)], [projectSource({ containerKey: projectKey, source })]);
    expect(flat(await c.list())).toEqual([`env-a/${envKey}`]);
  });

  it("slack channel ids and code keys stay case-sensitive", async () => {
    const { c } = composite([envInstance("env-a", "c0123456789", "slack")], [projectSource({ containerKey: "C0123456789", source: "slack" })]);
    expect(flat(await c.list())).toEqual(["env-a/c0123456789", "project-p1-slack/C0123456789"]);
  });

  it("isShadowed uses the same canonical form", () => {
    const { c } = composite([envInstance("env-a", "Acme/Repo", "github")], []);
    expect(c.isShadowed({ tenantId: T1, source: "github", containerKey: "ACME/REPO" })).toBe(true);
    expect(c.isShadowed({ tenantId: T2, source: "github", containerKey: "ACME/REPO" })).toBe(false);
  });
});

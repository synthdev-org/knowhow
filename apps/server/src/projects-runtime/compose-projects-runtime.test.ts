import { StaticCodeContainerResolver } from "@knowhow/connectors-code";
import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { describe, expect, it } from "vitest";


import { composeProjectsRuntime, type ProjectsRuntimeDeps } from "./compose-projects-runtime.js";
import { envInstance, FakeProjectStore, T1 } from "./test-support.js";

const src = (key: string) => ({ source: "code", containerKey: key, config: { path: `/srv/repos/${key}`, repo: key, branch: "main" }, scopes: ["g"], trustTier: 2 as const, sensitivity: "internal" as const });

function deps(enabled: boolean, store = new FakeProjectStore()): ProjectsRuntimeDeps {
  return {
    config: { enabled, instanceCacheTtlMs: 60_000 },
    envSource: new StaticConnectorInstanceSource([envInstance("env-a", "e")]),
    envCodeResolver: new StaticCodeContainerResolver([{ connectorInstance: "env-a", tenantId: T1, containers: [{ key: "e", repo: "e", repoPath: "/e", branch: "main" }] }]),
    envClaims: () => [{ tenantId: T1, source: "code", containerKey: "e" }],
    store,
    tenants: { list: async () => [T1] },
    allowedRoots: () => ["/srv/repos"],
    realpath: async (p) => p,
    now: () => 0,
  };
}

describe("composeProjectsRuntime", () => {
  it("flag off: the runtime gets the env source, resolver and store untouched", async () => {
    const d = deps(false);
    await d.store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: [src("a")] });
    const rt = composeProjectsRuntime(d);
    expect(rt.instanceSource).toBe(d.envSource);
    expect(rt.codeResolver).toBe(d.envCodeResolver);
    expect(rt.store).toBe(d.store);
    expect((await rt.instanceSource.list()).map((i) => i.connectorInstance)).toEqual(["env-a"]);
    expect(await rt.codeResolver.resolve(T1, "a")).toBeUndefined();
  });

  it("flag on: a project written through the returned store syncs on the next read despite a long TTL, with no restart", async () => {
    const rt = composeProjectsRuntime(deps(true));
    expect((await rt.instanceSource.list()).map((i) => i.connectorInstance)).toEqual(["env-a"]);
    await rt.store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: [src("a")] });
    const names = (await rt.instanceSource.list()).map((i) => i.connectorInstance);
    expect(names).toHaveLength(2);
    expect((await rt.codeResolver.resolve(T1, "a"))?.repoPath).toBe("/srv/repos/a");
  });

  it("flag on: disabling a project stops it on the next read", async () => {
    const d = deps(true);
    const rt = composeProjectsRuntime(d);
    const created = await rt.store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: [src("a")] });
    expect(await rt.instanceSource.list()).toHaveLength(2);
    await rt.store.updateProject(T1, created.project.id, { status: "disabled" });
    expect((await rt.instanceSource.list()).map((i) => i.connectorInstance)).toEqual(["env-a"]);
    expect(await rt.codeResolver.resolve(T1, "a")).toBeUndefined();
  });

  it("flag on: an env-shadowed key is reported shadowed and does not run", async () => {
    const d = deps(true);
    const rt = composeProjectsRuntime(d);
    await rt.store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: [src("e")] });
    expect((await rt.instanceSource.list()).map((i) => i.connectorInstance)).toEqual(["env-a"]);
    expect(rt.isShadowed({ tenantId: T1, source: "code", containerKey: "e" })).toBe(true);
    expect((await rt.codeResolver.resolve(T1, "e"))?.repo).toBe("e"); // the env container
  });
});

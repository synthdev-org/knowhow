import { describe, expect, it, vi } from "vitest";

import type { ProjectWithSources } from "../domain/project.js";
import { ListActiveProjectSources } from "./list-active-project-sources.js";
import { InMemoryProjectStore } from "./test-support.js";

const src = (key: string) => ({ source: "code", containerKey: key, config: {}, scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const });

async function seed() {
  const store = new InMemoryProjectStore();
  const a = await store.createProject({ tenantId: "t1", name: "A", policy: { llmEnrichment: false }, sources: [src("a1"), src("a2")] });
  const b = await store.createProject({ tenantId: "t2", name: "B", policy: { llmEnrichment: false }, sources: [src("b1")] });
  return { store, a, b };
}

describe("ListActiveProjectSources", () => {
  it("returns active sources of every tenant, none from disabled projects or sources", async () => {
    const { store, a } = await seed();
    await store.updateSource("t1", a.project.id, a.sources[1]!.id, { status: "disabled" });
    await store.createProject({ tenantId: "t1", name: "Off", policy: { llmEnrichment: false }, sources: [src("o1")] }).then((p) =>
      store.updateProject("t1", p.project.id, { status: "disabled" }),
    );
    const out = await new ListActiveProjectSources({ store, tenants: { list: async () => ["t1", "t2"] } }).execute();
    expect(out.map((s) => s.containerKey).sort()).toEqual(["a1", "b1"]);
  });

  it("only reads the tenants it is given", async () => {
    const { store } = await seed();
    const out = await new ListActiveProjectSources({ store, tenants: { list: async () => ["t2"] } }).execute();
    expect(out.map((s) => s.containerKey)).toEqual(["b1"]);
  });

  it("keeps a failing tenant's last good sources and reports it", async () => {
    const { store } = await seed();
    let down = false;
    const flaky = { listProjects: (t: string): Promise<readonly ProjectWithSources[]> => (down && t === "t1" ? Promise.reject(new Error("db")) : store.listProjects(t)) };
    const onTenantError = vi.fn();
    const uc = new ListActiveProjectSources({ store: flaky, tenants: { list: async () => ["t1", "t2"] }, onTenantError });
    expect((await uc.execute()).length).toBe(3);
    down = true;
    expect((await uc.execute()).map((s) => s.containerKey).sort()).toEqual(["a1", "a2", "b1"]);
    expect(onTenantError).toHaveBeenCalledWith("t1", expect.any(Error));
  });

  it("a tenant failing before any success contributes nothing", async () => {
    const uc = new ListActiveProjectSources({ store: { listProjects: () => Promise.reject(new Error("x")) }, tenants: { list: async () => ["t1"] } });
    expect(await uc.execute()).toEqual([]);
  });

  it("propagates a failing tenant listing", async () => {
    const { store } = await seed();
    const uc = new ListActiveProjectSources({ store, tenants: { list: () => Promise.reject(new Error("no tenants")) } });
    await expect(uc.execute()).rejects.toThrow("no tenants");
  });
});

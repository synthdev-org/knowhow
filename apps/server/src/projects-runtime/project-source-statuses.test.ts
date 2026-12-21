import { describe, expect, it } from "vitest";


import { ListProjectSourceStatuses } from "./project-source-statuses.js";
import { FakeProjectStore, T1 } from "./test-support.js";

const src = (key: string) => ({ source: "code", containerKey: key, config: {}, scopes: ["g"], trustTier: 2 as const, sensitivity: "internal" as const });

async function world() {
  const store = new FakeProjectStore();
  const p = await store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: ["new", "ok", "bad", "shadow", "off"].map(src) });
  const id = (key: string) => p.sources.find((s) => s.containerKey === key)!.id;
  await store.updateSource(T1, p.project.id, id("off"), { status: "disabled" });
  const instance = `project-${p.project.id}-code`;
  const row = (key: string, status: "healthy" | "recent_error", extra = {}) => ({ connectorInstance: instance, containerKey: key, status, cursor: "c", lastIncrementalAt: "2026-01-01T00:00:00Z", ...extra });
  return { store, p, id, row };
}

describe("ListProjectSourceStatuses", () => {
  it("derives every state, joining health on the A3 instance key", async () => {
    const { store, p, id, row } = await world();
    const uc = new ListProjectSourceStatuses({
      store,
      health: async () => [row("ok", "healthy"), row("bad", "recent_error"), row("shadow", "healthy"), { ...row("new", "healthy"), connectorInstance: "someone-elses" }],
      isShadowed: (c) => c.containerKey === "shadow",
      runtimeEnabled: true,
    });
    const out = Object.fromEntries((await uc.execute(T1)).map((r) => [r.sourceId, r.status]));
    expect(out).toEqual({
      [id("new")]: "pending_first_sync", // a row under another instance key is not ours: still pending, never invisible
      [id("ok")]: "healthy",
      [id("bad")]: "failing",
      [id("shadow")]: "shadowed",
      [id("off")]: "runtime_disabled",
    });
    expect((await uc.execute(T1))[0]!.projectId).toBe(p.project.id);
  });

  it("flag off: everything is runtime_disabled", async () => {
    const { store } = await world();
    const uc = new ListProjectSourceStatuses({ store, health: async () => [], isShadowed: () => false, runtimeEnabled: false });
    expect(new Set((await uc.execute(T1)).map((r) => r.status))).toEqual(new Set(["runtime_disabled"]));
  });

  it("another tenant sees nothing", async () => {
    const { store } = await world();
    const uc = new ListProjectSourceStatuses({ store, health: async () => [], isShadowed: () => false, runtimeEnabled: true });
    expect(await uc.execute("other")).toEqual([]);
  });
});

describe("ListProjectSourceStatuses: a source type this process does not run", () => {
  it("shows 'unavailable' (rows kept, nothing runs them), but a disabled project still reads runtime_disabled", async () => {
    const store = new FakeProjectStore();
    const p = await store.createProject({ tenantId: T1, name: "P", policy: { llmEnrichment: false }, sources: [{ ...src("a"), source: "slack" }, src("b")] });
    const uc = new ListProjectSourceStatuses({ store, health: async () => [], isShadowed: () => false, runtimeEnabled: true, isSupported: (s) => s === "code" });
    const out = Object.fromEntries((await uc.execute(T1)).map((r) => [p.sources.find((s) => s.id === r.sourceId)!.containerKey, r.status]));
    expect(out).toEqual({ a: "unavailable", b: "pending_first_sync" });
    await store.updateProject(T1, p.project.id, { status: "disabled" });
    expect((await uc.execute(T1)).map((r) => r.status)).toEqual(["runtime_disabled", "runtime_disabled"]);
  });
});

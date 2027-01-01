import type { ConnectorInstanceConfig } from "@knowhow/connectors-runtime";
import type { SourceCoverageRow } from "@knowhow/indexing";
import type { ProjectWithSources } from "@knowhow/projects";
import { describe, expect, it, vi } from "vitest";

import { createSourceCatalog, declaredContainers, pickHealth, resolveSyncState, syncFields, visible, type Declared, type SourceCatalogDeps } from "./source-catalog.js";

const T = "t1";
type Level = "public" | "internal" | "restricted" | "confidential";
const caller = (accessLevel: Level = "internal") => ({ tenantId: T, accessLevel, viewer: null, viewerGroups: [] });

const cov = (source: string, containerKey: string | null, documentCount: number, over: Partial<SourceCoverageRow> = {}): SourceCoverageRow => ({
  source, containerKey, documentCount, lastIndexedAt: "2026-12-01T00:00:00.000Z", llmEnrichment: "on", ...over,
});
const inst = (connectorInstance: string, source: string, keys: string[], sensitivity: Level = "internal", tenantId = T): ConnectorInstanceConfig => ({
  connectorInstance, tenantId, source,
  defaultContextDefaults: { scopes: [], trustTier: 2, sensitivity },
  containers: keys.map((containerKey) => ({ containerKey, syncIntervalMs: 1, sweepIntervalMs: 1, backfillMaxPagesPerHour: 1, contextDefaultsOverride: {} })),
});
const proj = (name: string, status: "active" | "disabled", sources: { source: string; containerKey: string; sensitivity?: Level; status?: "active" | "disabled" }[]): ProjectWithSources => ({
  project: { id: `id-${name}`, tenantId: T, name, status, policy: { llmEnrichment: true }, createdAt: "x", updatedAt: "x" },
  sources: sources.map((s, i) => ({
    id: `s${i}`, projectId: `id-${name}`, tenantId: T, source: s.source, containerKey: s.containerKey, config: { token: "SECRET", baseUrl: "https://u:p@h" },
    scopes: [], trustTier: 2, sensitivity: s.sensitivity ?? "internal", status: s.status ?? "active", createdAt: "x", updatedAt: "x",
  })),
});
const health = (connectorInstance: string, containerKey: string, status: "healthy" | "recent_error" | "quarantined" | "never_synced", over: Record<string, unknown> = {}) => ({
  connectorInstance, containerKey, status, lastIncrementalAt: "2026-12-02T00:00:00.000Z", lastSweepAt: "2026-12-03T00:00:00.000Z", errorClass: null, ...over,
});

function make(o: { rows?: SourceCoverageRow[]; truncated?: boolean; instances?: ConnectorInstanceConfig[]; health?: ReturnType<typeof health>[]; projects?: ProjectWithSources[]; projectsEnabled?: boolean; policies?: { source: string; containerKey: string }[]; max?: number } = {}) {
  const deps: SourceCatalogDeps = {
    coverage: { list: vi.fn(async () => ({ rows: o.rows ?? [], truncated: o.truncated ?? false })) },
    health: async () => (o.health ?? []) as never,
    instances: async () => o.instances ?? [],
    projects: { enabled: o.projectsEnabled ?? false, list: async () => o.projects ?? [] },
    containerPolicies: { list: async () => o.policies ?? [] },
    ...(o.max ? { maxSources: o.max } : {}),
  };
  return { deps, catalog: createSourceCatalog(deps) };
}

describe("createSourceCatalog", () => {
  it("lists a configured source that has never synced with zero documents, not missing (the coverage gap)", async () => {
    const { catalog } = make({ instances: [inst("gh", "github", ["acme/app"])] });
    const out = await catalog.list(caller());
    expect(out.sources).toEqual([expect.objectContaining({ source: "github", label: "acme/app", documents: 0, syncState: "never_synced", lastIndexedAt: null, lastSyncAt: null })]);
  });

  it("maps connector health to ok, failing and quarantined with the newest sync time and only the error class", async () => {
    const { catalog } = make({
      instances: [inst("c", "code", ["a", "b", "c"])],
      rows: [cov("code", "a", 5), cov("code", "b", 1), cov("code", "c", 0)],
      health: [health("c", "a", "healthy"), health("c", "b", "recent_error", { errorClass: "transient", lastError: "password=hunter2" }), health("c", "c", "quarantined", { errorClass: "auth" })],
    });
    const out = await catalog.list(caller());
    const by = Object.fromEntries(out.sources.map((s) => [s.label, s]));
    expect(by.a).toMatchObject({ syncState: "ok", lastSyncAt: "2026-12-03T00:00:00.000Z", errorClass: null });
    expect(by.b).toMatchObject({ syncState: "failing", errorClass: "transient" });
    expect(by.c).toMatchObject({ syncState: "quarantined", errorClass: "auth" });
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("marks content with no configured container from a push-style source (webhook, notes, beliefs, profiles) as push", async () => {
    const { catalog } = make({ rows: [cov("webhook", "zap", 4), cov("agent-notes", null, 1), cov("agent-beliefs", null, 1), cov("conventions", "r", 1)] });
    const out = (await catalog.list(caller())).sources;
    expect(out).toHaveLength(4);
    for (const s of out) expect(s).toMatchObject({ syncState: "push", enabled: true });
    expect(out.find((s) => s.source === "webhook")).toMatchObject({ policyTier: "tenant_default" });
  });

  it("marks documents of a pull-type source that nothing declares (left behind after a delete) as undeclared, not push", async () => {
    const { catalog } = make({ rows: [cov("confluence", "GONE", 3)] });
    expect((await catalog.list(caller())).sources[0]).toMatchObject({ source: "confluence", syncState: "undeclared", documents: 3 });
  });

  it("reports unknown, not never_synced, for a declared container with documents but no sync record", async () => {
    const { catalog } = make({ instances: [inst("c", "code", ["a", "b"])], rows: [cov("code", "a", 5), cov("code", "b", 2)], health: [health("c", "b", "never_synced")] });
    const by = Object.fromEntries((await catalog.list(caller())).sources.map((s) => [s.label, s.syncState]));
    expect(by).toEqual({ a: "unknown", b: "unknown" });
  });

  it("keeps never_synced for a declared container with a never_synced record and no documents", async () => {
    const { catalog } = make({ instances: [inst("c", "code", ["a"])], health: [health("c", "a", "never_synced")] });
    expect((await catalog.list(caller())).sources[0]).toMatchObject({ syncState: "never_synced", documents: 0 });
  });

  it("picks the same health row whatever the list order: the latest sync wins, then the smaller instance name", async () => {
    const newer = health("b", "x", "quarantined", { lastIncrementalAt: "2026-12-09T00:00:00.000Z", lastSweepAt: null, errorClass: "auth" });
    const older = health("a", "x", "healthy", { lastIncrementalAt: "2026-12-01T00:00:00.000Z", lastSweepAt: null });
    const instances = [inst("a", "code", ["x"]), inst("b", "code", ["x"])];
    for (const h of [[newer, older], [older, newer]]) {
      const { catalog } = make({ instances, rows: [cov("code", "x", 1)], health: h });
      expect((await catalog.list(caller())).sources[0]).toMatchObject({ syncState: "quarantined", errorClass: "auth" });
    }
    const t1 = health("b", "x", "quarantined", { errorClass: "auth" });
    const t2 = health("a", "x", "healthy");
    for (const h of [[t1, t2], [t2, t1]]) {
      const { catalog } = make({ instances, rows: [cov("code", "x", 1)], health: h });
      expect((await catalog.list(caller())).sources[0]).toMatchObject({ syncState: "ok" });
    }
  });

  it("does not attach another instance's sync row to a container with the same key", async () => {
    const { catalog } = make({ instances: [inst("a", "code", ["x"]), inst("b", "confluence", ["x"])], health: [health("b", "x", "quarantined")] });
    const by = Object.fromEntries((await catalog.list(caller())).sources.map((s) => [s.source, s.syncState]));
    expect(by).toEqual({ code: "never_synced", confluence: "quarantined" });
  });

  it("ignores another tenant's instances", async () => {
    const { catalog } = make({ instances: [inst("o", "code", ["other-tenant-repo"], "public", "t2")] });
    expect((await catalog.list(caller())).sources).toEqual([]);
  });

  describe("visibility", () => {
    it("drops a declared container above the caller's access level when nothing in it is readable", async () => {
      const { catalog } = make({ instances: [inst("c", "code", ["secret-repo"], "restricted")] });
      expect((await catalog.list(caller("internal"))).sources).toEqual([]);
      expect((await catalog.list(caller("restricted"))).sources.map((s) => s.label)).toEqual(["secret-repo"]);
    });

    it("drops a restricted project source for a lower caller, and the hidden source changes no total or truncated flag", async () => {
      const projects = [proj("Billing", "active", [{ source: "code", containerKey: "open" }, { source: "code", containerKey: "hidden", sensitivity: "confidential" }])];
      const { catalog } = make({ projectsEnabled: true, projects, rows: [cov("code", "open", 2)], max: 1 });
      const low = await catalog.list(caller("internal"));
      expect(low.sources.map((s) => s.label)).toEqual(["open"]);
      expect(low.truncated).toBe(false);
      const high = await catalog.list(caller("confidential"));
      expect(high.sources.map((s) => s.label)).toEqual(["hidden"]); // the cap of 1 cuts the second readable source
      expect(high.truncated).toBe(true);
    });

    it("shows a source with readable documents even when it is declared above the caller, since readable documents are the proof", async () => {
      const { catalog } = make({ instances: [inst("c", "code", ["mixed"], "confidential")], rows: [cov("code", "mixed", 3)] });
      expect((await catalog.list(caller("public"))).sources[0]).toMatchObject({ label: "mixed", documents: 3 });
    });

    it("hands the caller's level and viewer to the coverage reader unchanged", async () => {
      const { catalog, deps } = make();
      await catalog.list({ tenantId: T, accessLevel: "restricted", viewer: "user:m", viewerGroups: ["g"] });
      expect(deps.coverage.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: T, accessLevel: "restricted", viewer: "user:m", viewerGroups: ["g"] }));
    });
  });

  describe("projects", () => {
    it("groups a project's sources, marks a disabled project or source, and reports projectsEnabled", async () => {
      const projects = [proj("Billing", "active", [{ source: "code", containerKey: "a" }, { source: "slack", containerKey: "#x", status: "disabled" }]), proj("Old", "disabled", [{ source: "code", containerKey: "o" }])];
      const { catalog } = make({ projectsEnabled: true, projects });
      const out = await catalog.list(caller());
      expect(out.projectsEnabled).toBe(true);
      const by = Object.fromEntries(out.sources.map((s) => [s.label, s]));
      expect(by.a).toMatchObject({ project: { name: "Billing", enabled: true }, enabled: true, policyTier: "project" });
      expect(by["#x"]).toMatchObject({ enabled: false, project: { name: "Billing", enabled: true } });
      expect(by.o).toMatchObject({ enabled: false, project: { name: "Old", enabled: false } });
    });

    it("with projects off, never reads the project store and leaves every source unassigned", async () => {
      const list = vi.fn(async () => [proj("Billing", "active", [{ source: "code", containerKey: "a" }])]);
      const { deps } = make();
      const catalog = createSourceCatalog({ ...deps, projects: { enabled: false, list }, instances: async () => [inst("c", "code", ["a"])] });
      const out = await catalog.list(caller());
      expect(list).not.toHaveBeenCalled();
      expect(out.projectsEnabled).toBe(false);
      expect(out.sources[0]!.project).toBeNull();
    });

    it("reports the container policy tier when a container row exists, else the tenant default", async () => {
      const { catalog } = make({ rows: [cov("code", "p", 1), cov("code", "q", 1)], policies: [{ source: "code", containerKey: "p" }] });
      const by = Object.fromEntries((await catalog.list(caller())).sources.map((s) => [s.label, s.policyTier]));
      expect(by).toEqual({ p: "container", q: "tenant_default" });
    });
  });

  it("never emits config, tokens or URLs", async () => {
    const { catalog } = make({ projectsEnabled: true, projects: [proj("Billing", "active", [{ source: "code", containerKey: "a" }])], rows: [cov("code", "a", 1)] });
    expect(JSON.stringify(await catalog.list(caller()))).not.toMatch(/SECRET|u:p@h|baseUrl|token|config/);
  });

  it("caps the list, sorts it stably and flags truncation, including when the reader truncated", async () => {
    const rows = ["c", "a", "b"].map((k) => cov("code", k, 1));
    const cut = await make({ rows, max: 2 }).catalog.list(caller());
    expect(cut.sources.map((s) => s.label)).toEqual(["a", "b"]);
    expect(cut.truncated).toBe(true);
    expect((await make({ rows, max: 3 }).catalog.list(caller())).truncated).toBe(false);
    expect((await make({ rows: [], truncated: true }).catalog.list(caller())).truncated).toBe(true);
  });

  it("labels documents from before container stamping by their source, with no policy tier", async () => {
    const { catalog } = make({ rows: [cov("code", null, 7)] });
    expect((await catalog.list(caller())).sources[0]).toMatchObject({ label: "code", policyTier: null, documents: 7 });
  });

  it("fails as a whole rather than return a partial list when a backing read fails", async () => {
    const { deps } = make();
    const catalog = createSourceCatalog({ ...deps, health: async () => Promise.reject(new Error("db down")) });
    await expect(catalog.list(caller())).rejects.toThrow("db down");
  });
});

describe("source-catalog helpers", () => {
  const h = (connectorInstance: string, over: Record<string, unknown> = {}) => ({ ...health(connectorInstance, "k", "healthy"), ...over }) as never;
  const bySrc = new Map([["a", "github"], ["b", "github"], ["c", "slack"]]);

  it("resolveSyncState maps each health status and falls back to unknown or never_synced by documents", () => {
    const st = (status: string, documents = 0) => resolveSyncState({ health: { status } as never, declared: true, documents, source: "github" });
    expect([st("healthy"), st("recent_error"), st("quarantined")]).toEqual(["ok", "failing", "quarantined"]);
    expect([st("never_synced", 3), st("never_synced", 0)]).toEqual(["unknown", "never_synced"]);
  });

  it("resolveSyncState without a health row: declared is unsynced, undeclared push sources push, others undeclared", () => {
    const st = (declared: boolean, documents: number, source: string) => resolveSyncState({ health: undefined, declared, documents, source });
    expect([st(true, 2, "github"), st(true, 0, "github"), st(false, 2, "webhook"), st(false, 2, "github")]).toEqual(["unknown", "never_synced", "push", "undeclared"]);
  });

  it("pickHealth takes the latest sync, then the smaller instance name, whatever the order, and skips other sources", () => {
    const old = h("a", { lastIncrementalAt: "2026-01-01T00:00:00.000Z", lastSweepAt: null });
    const fresh = h("b", { lastIncrementalAt: "2026-02-01T00:00:00.000Z", lastSweepAt: null });
    expect(pickHealth([old, fresh], bySrc, "github", "k")?.connectorInstance).toBe("b");
    expect(pickHealth([fresh, old], bySrc, "github", "k")?.connectorInstance).toBe("b");
    const tieB = h("b"), tieA = h("a");
    expect(pickHealth([tieB, tieA], bySrc, "github", "k")?.connectorInstance).toBe("a");
    expect(pickHealth([h("c")], bySrc, "github", "k")).toBeUndefined();
    const never = h("a", { lastIncrementalAt: null, lastSweepAt: null });
    expect(pickHealth([never, h("b", { lastIncrementalAt: "2026-01-01T00:00:00.000Z", lastSweepAt: null })], bySrc, "github", "k")?.connectorInstance).toBe("b");
  });

  it("visible hides only an unreadable declared container above the caller's level", () => {
    const decl = (sensitivity: Level) => ({ sensitivity }) as Declared;
    expect([visible("internal", undefined, decl("restricted")), visible("internal", undefined, decl("internal")), visible("internal", cov("s", "k", 1), decl("restricted")), visible("public", cov("s", "k", 1), undefined)]).toEqual([false, true, true, true]);
  });

  it("visible hides an undeclared-row container when either level is unrecognised", () => {
    expect([visible("internal", undefined, { sensitivity: "secret" } as never), visible("bogus" as never, undefined, { sensitivity: "public" } as never)]).toEqual([false, false]);
  });

  it("syncFields reports the error class only for failing or quarantined", () => {
    const row = h("a", { errorClass: "Boom" });
    expect(syncFields(row, "failing").errorClass).toBe("Boom");
    expect(syncFields(row, "ok").errorClass).toBeNull();
    expect(syncFields(undefined, "failing")).toEqual({ lastSyncAt: null, syncState: "failing", errorClass: null });
  });

  it("declaredContainers lets a project row win over the instance, keeping the instance name, and drops other tenants", () => {
    const d = declaredContainers([inst("gh", "github", ["x"]), inst("o", "github", ["y"], "internal", "other")], [proj("P", "active", [{ source: "github", containerKey: "x", sensitivity: "restricted" }])], T);
    expect([...d.keys()]).toEqual(["github\0x"]);
    expect(d.get("github\0x")).toMatchObject({ instance: "gh", sensitivity: "restricted", project: { name: "P", enabled: true } });
  });
});

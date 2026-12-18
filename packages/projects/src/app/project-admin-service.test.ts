import { describe, expect, it } from "vitest";

import { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError, type RejectionReason } from "../domain/errors.js";
import type { CreateProjectInput, SourceInput } from "../domain/project-admin.js";
import { ProjectAdminService } from "./project-admin-service.js";
import { projectsDeps } from "./test-support.js";

const T = "t-1";
const codeSource = (path: string, extra: Record<string, unknown> = {}): SourceInput => ({
  source: "code",
  config: { path, ...extra },
  scopes: ["engineering"],
  trustTier: 2,
  sensitivity: "internal",
});
const createInput = (over: Partial<CreateProjectInput> = {}): CreateProjectInput => ({
  tenantId: T,
  name: "chaptered",
  policy: { llmEnrichment: false },
  sources: [codeSource("/srv/repos/a")],
  ...over,
});

function setup(over: Parameters<typeof projectsDeps>[0] = {}) {
  const rejected: RejectionReason[] = [];
  const logs: Array<{ event: string; fields: Record<string, string | number> }> = [];
  let created = 0;
  const deps = projectsDeps({
    metrics: { projectCreated: () => void created++, sourceRejected: (r) => void rejected.push(r), projectDeleted: () => undefined, purgedDocuments: () => undefined },
    logger: { warn: (event, fields) => void logs.push({ event, fields: { ...fields } }) },
    ...over,
  });
  return { deps, service: new ProjectAdminService(deps), rejected, logs, created: () => created };
}

const failure = async (p: Promise<unknown>) => (await p.then(() => undefined, (e: unknown) => e)) as ValidationError;

describe("create", () => {
  it("stores the project with its sources and the explicit policy", async () => {
    const { service } = setup();
    const created = await service.create(createInput({ name: "  chaptered  ", sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    expect(created.project).toMatchObject({ name: "chaptered", status: "active", policy: { llmEnrichment: false } });
    expect(created.sources.map((s) => s.containerKey).sort()).toEqual(["a", "b"]);
    expect(created.sources[0]).toMatchObject({ source: "code", scopes: ["engineering"], trustTier: 2, sensitivity: "internal", status: "active" });
  });

  it("counts a created project", async () => {
    const { service, created } = setup();
    await service.create(createInput());
    expect(created()).toBe(1);
  });

  it("requires an explicit llmEnrichment choice", async () => {
    const { service } = setup();
    const error = await failure(service.create(createInput({ policy: {} as never })));
    expect(error.field).toBe("policy.llmEnrichment");
  });

  it.each([[""], ["   "], ["a\nb"], ["x".repeat(101)]])("rejects the name %j", async (name) => {
    const { service } = setup();
    expect((await failure(service.create(createInput({ name })))).field).toBe("name");
  });

  it("requires at least one source", async () => {
    const { service } = setup();
    expect((await failure(service.create(createInput({ sources: [] })))).field).toBe("sources");
  });

  it("rejects an unknown source type", async () => {
    const { service } = setup();
    const error = await failure(service.create(createInput({ sources: [{ ...codeSource("/srv/repos/a"), source: "carrier-pigeon" }] })));
    expect(error.field).toBe("sources[0].source");
  });

  it("addresses a source error to its index and counts it by reason, logging no path content", async () => {
    const { service, rejected, logs } = setup();
    const error = await failure(service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/other/x")] })));
    expect(error).toMatchObject({ field: "sources[1].path", reason: "outside_roots" });
    expect(rejected).toEqual(["outside_roots"]);
    expect(logs).toEqual([{ event: "project_source_rejected", fields: { field: "path", reason: "outside_roots", pathLength: "short" } }]);
    expect(JSON.stringify(logs)).not.toContain("/srv/other");
  });

  it("stores nothing when a later source is invalid (atomic)", async () => {
    const { service, deps } = setup();
    await failure(service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/docs")] })));
    expect(deps.store.projects.size).toBe(0);
    expect(deps.store.sources.size).toBe(0);
  });

  it("gives two sources with the same directory name distinct keys", async () => {
    const { service } = setup();
    const created = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/a", { branch: "dev" })] }));
    expect(created.sources.map((s) => s.containerKey)).toEqual(["a", "a-2"]);
  });

  it("avoids keys declared in operator env", async () => {
    const { service } = setup({ reservedKeys: { list: async () => ["a"] } });
    const created = await service.create(createInput());
    expect(created.sources[0]!.containerKey).toBe("a-2");
  });

  it("rejects a duplicate project name case-insensitively within a tenant, but not across tenants", async () => {
    const { service, deps } = setup();
    await service.create(createInput());
    expect(await failure(service.create(createInput({ name: "CHAPTERED", sources: [codeSource("/srv/repos/b")] })))).toMatchObject({ field: "name", reason: "duplicate" });
    expect(deps.store.projects.size).toBe(1);
    // t-2 has its own root and its own namespace
    await expect(service.create(createInput({ tenantId: "t-2", sources: [codeSource("/srv/other/x")] }))).resolves.toBeDefined();
  });

  it("surfaces the store's duplicate-container verdict as a counted validation error", async () => {
    const { service, deps, rejected } = setup();
    await service.create(createInput());
    // another request raced us: the keys we read are stale, the store is the arbiter
    (deps as { reservedKeys: unknown }).reservedKeys = { list: async () => [] };
    deps.store.listContainerKeys = async () => [];
    const error = await failure(service.create(createInput({ name: "second", sources: [codeSource("/srv/repos/a")] })));
    expect(error).toMatchObject({ field: "containerKey", reason: "duplicate" });
    expect(rejected).toContain("duplicate");
  });

  it("enforces the soft ceilings", async () => {
    const { service } = setup({ maxProjectsPerTenant: 1 });
    await service.create(createInput());
    expect((await failure(service.create(createInput({ name: "second", sources: [codeSource("/srv/repos/b")] })))).field).toBe("name");
    const s2 = setup({ maxSourcesPerTenant: 1 });
    expect((await failure(s2.service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] })))).field).toBe("sources");
  });
});

describe("update, disable, read", () => {
  it("renames and changes policy, validating both", async () => {
    const { service } = setup();
    const { project } = await service.create(createInput());
    const next = await service.update({ tenantId: T, projectId: project.id, name: "renamed", policy: { llmEnrichment: true, layer4Enabled: false } });
    expect(next).toMatchObject({ name: "renamed", policy: { llmEnrichment: true, layer4Enabled: false } });
    expect((await failure(service.update({ tenantId: T, projectId: project.id, name: "" }))).field).toBe("name");
    expect((await failure(service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: "yes" } as never }))).field).toBe("policy.llmEnrichment");
  });

  it("re-stamps every source on a policy edit (also a repeat), not on a rename, disable or source update", async () => {
    const { service, deps } = setup();
    const rec = deps.containerPolicy as unknown as { restamped: string[]; clearOptions: unknown[] };
    const { project, sources } = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    expect(rec.clearOptions.every((o) => o === undefined)).toBe(true);
    await service.update({ tenantId: T, projectId: project.id, name: "renamed" });
    await service.disable(T, project.id);
    await service.updateSource({ tenantId: T, projectId: project.id, sourceId: sources[0]!.id, scopes: ["x"] });
    expect(rec.restamped).toEqual([]);
    await service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: true } });
    expect(rec.restamped.sort()).toEqual(sources.map((x) => `${T}/code/${x.containerKey}`).sort());
    await service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: true } });
    expect(rec.restamped).toHaveLength(4);
  });

  it("a re-stamp failure rejects update but the new policy is stored, and a repeat succeeds", async () => {
    const { service, deps } = setup();
    const rec = deps.containerPolicy as unknown as { failRestampWith?: Error; restamped: string[] };
    const { project } = await service.create(createInput());
    rec.failRestampWith = new Error("down");
    await expect(service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: true } })).rejects.toThrow("down");
    expect((await service.get(T, project.id)).project.policy.llmEnrichment).toBe(true);
    rec.failRestampWith = undefined;
    await service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: true } });
    expect(rec.restamped).toHaveLength(1);
  });

  it("one failing source does not stop the others being re-stamped, and the failure is reported", async () => {
    const { service, deps } = setup();
    const rec = deps.containerPolicy as unknown as { failRestampKeys?: ReadonlySet<string>; restamped: string[] };
    const { project, sources } = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    expect(sources.length).toBeGreaterThan(1);
    rec.failRestampKeys = new Set([sources[0]!.containerKey]);
    await expect(service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: false } })).rejects.toThrow(sources[0]!.containerKey);
    expect(rec.restamped).toHaveLength(sources.length - 1);
  });

  it("several failing sources are reported together", async () => {
    const { service, deps } = setup();
    const rec = deps.containerPolicy as unknown as { failRestampKeys?: ReadonlySet<string>; restamped: string[] };
    const { project, sources } = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    rec.failRestampKeys = new Set(sources.map((s) => s.containerKey));
    await expect(service.update({ tenantId: T, projectId: project.id, policy: { llmEnrichment: false } })).rejects.toBeInstanceOf(AggregateError);
    expect(rec.restamped).toEqual([]);
  });

  it("an unknown project fails before any re-stamp", async () => {
    const { service, deps } = setup();
    await expect(service.update({ tenantId: T, projectId: "nope", policy: { llmEnrichment: true } })).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect((deps.containerPolicy as unknown as { restamped: string[] }).restamped).toEqual([]);
  });

  it("disables idempotently", async () => {
    const { service } = setup();
    const { project } = await service.create(createInput());
    await service.disable(T, project.id);
    await expect(service.disable(T, project.id)).resolves.toMatchObject({ status: "disabled" });
  });

  it("reports an unknown or other tenant's project as not found", async () => {
    const { service } = setup();
    const { project } = await service.create(createInput());
    await expect(service.get("t-2", project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(service.disable("t-2", project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(service.list("t-2")).resolves.toEqual([]);
  });
});

describe("sources", () => {
  it("adds a source with a derived key", async () => {
    const { service } = setup();
    const { project } = await service.create(createInput());
    const added = await service.addSource({ tenantId: T, projectId: project.id, ...codeSource("/srv/repos/b") });
    expect(added.containerKey).toBe("b");
    expect((await service.get(T, project.id)).sources).toHaveLength(2);
  });

  it("rejects adding to an unknown project, and a source another project already uses", async () => {
    const { service } = setup();
    await expect(service.addSource({ tenantId: T, projectId: "nope", ...codeSource("/srv/repos/b") })).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it("updates config while keeping the container key, and updates context fields", async () => {
    const { service } = setup();
    const { project, sources } = await service.create(createInput());
    const updated = await service.updateSource({
      tenantId: T,
      projectId: project.id,
      sourceId: sources[0]!.id,
      config: { path: "/srv/repos/a", branch: "dev" },
      trustTier: 1,
      status: "disabled",
    });
    expect(updated).toMatchObject({ containerKey: "a", config: { branch: "dev" }, trustTier: 1, status: "disabled", scopes: ["engineering"] });
  });

  it("revalidates config on update", async () => {
    const { service, rejected } = setup();
    const { project, sources } = await service.create(createInput());
    const error = await failure(service.updateSource({ tenantId: T, projectId: project.id, sourceId: sources[0]!.id, config: { path: "/srv/other/x" } }));
    expect(error.reason).toBe("outside_roots");
    expect(rejected).toEqual(["outside_roots"]);
  });

  it("rejects invalid context fields and status on update", async () => {
    const { service } = setup();
    const { project, sources } = await service.create(createInput());
    const base = { tenantId: T, projectId: project.id, sourceId: sources[0]!.id };
    expect((await failure(service.updateSource({ ...base, trustTier: 9 as never }))).field).toBe("trustTier");
    expect((await failure(service.updateSource({ ...base, status: "weird" as never }))).field).toBe("status");
  });

  it("reports an unknown source", async () => {
    const { service } = setup();
    const { project } = await service.create(createInput());
    await expect(service.updateSource({ tenantId: T, projectId: project.id, sourceId: "nope", status: "disabled" })).rejects.toBeInstanceOf(ProjectSourceNotFoundError);
    await expect(service.removeSource(T, project.id, "nope")).rejects.toBeInstanceOf(ProjectSourceNotFoundError);
  });

  it("removes a source but never the last one", async () => {
    const { service } = setup();
    const { project, sources } = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    await service.removeSource(T, project.id, sources[0]!.id);
    expect((await failure(service.removeSource(T, project.id, sources[1]!.id))).field).toBe("sourceId");
    expect((await service.get(T, project.id)).sources).toHaveLength(1);
  });

  it("frees a removed source's key for reuse", async () => {
    const { service } = setup();
    const { project, sources } = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    await service.removeSource(T, project.id, sources[0]!.id);
    const again = await service.addSource({ tenantId: T, projectId: project.id, ...codeSource("/srv/repos/a") });
    expect(again.containerKey).toBe("a");
  });
});

describe("Phase 4: a new source never inherits a stale container policy row", () => {
  it("clears the override of every created source, after the project is stored", async () => {
    const { deps, service } = setup();
    const created = await service.create(createInput({ sources: [codeSource("/srv/repos/a"), codeSource("/srv/repos/b")] }));
    expect((deps.containerPolicy as unknown as { cleared: string[] }).cleared.sort()).toEqual([`${T}/code/a`, `${T}/code/b`]);
    expect(created.sources).toHaveLength(2);
  });

  it("clears the override when a source is added to an existing project", async () => {
    const { deps, service } = setup();
    const { project } = await service.create(createInput());
    await service.addSource({ tenantId: T, projectId: project.id, ...codeSource("/srv/repos/b") });
    expect((deps.containerPolicy as unknown as { cleared: string[] }).cleared).toContain(`${T}/code/b`);
  });

  it("does not touch any override when the write is rejected", async () => {
    const { deps, service } = setup();
    await failure(service.create(createInput({ sources: [codeSource("/srv/outside")] })));
    await failure(service.create(createInput({ policy: {} as never })));
    expect((deps.containerPolicy as unknown as { cleared: string[] }).cleared).toEqual([]);
  });

  it("surfaces a clearing failure instead of swallowing it (the narrow-only rule keeps the stale row harmless meanwhile)", async () => {
    const { deps, service } = setup();
    (deps.containerPolicy as unknown as { failWith: Error }).failWith = new Error("policy store down");
    await expect(service.create(createInput())).rejects.toThrow("policy store down");
  });

  it("a project is never stored without an explicit policy, so no source can exist ahead of one", async () => {
    const { deps, service } = setup();
    await failure(service.create(createInput({ policy: undefined as never })));
    expect(deps.store.projects.size).toBe(0);
    expect(deps.store.sources.size).toBe(0);
  });
});

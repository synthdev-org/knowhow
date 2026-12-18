// Phase 6: DeleteProject (data retained by default), PurgeProjectData, and the policy/sync-state cleanup on removal.
import { describe, expect, it } from "vitest";

import { ProjectNotFoundError } from "../domain/errors.js";
import type { SourceInput } from "../domain/project-admin.js";
import { projectInstanceKey, type ProjectSource } from "../domain/project.js";
import type { SourceDocumentPurger } from "../domain/ports.js";
import { ProjectAdminService } from "./project-admin-service.js";
import { projectsDeps, RecordingContainerPolicyClearer } from "./test-support.js";

const T = "t-1";
const code = (path: string): SourceInput => ({ source: "code", config: { path }, scopes: ["eng"], trustTier: 2, sensitivity: "internal" });

/** A fake index: documents keyed by container key; the purger deletes those of the source it is handed. */
class FakeIndex implements SourceDocumentPurger {
  docs = new Map<string, Set<string>>();
  purged: string[] = [];
  failOnce = false;
  seed(key: string, n: number) {
    this.docs.set(key, new Set(Array.from({ length: n }, (_, i) => `${key}:${i}`)));
  }
  async purge(source: ProjectSource) {
    const set = this.docs.get(source.containerKey) ?? new Set();
    let deleted = 0;
    for (const id of [...set]) {
      if (this.failOnce && deleted === 1) {
        this.failOnce = false;
        throw new Error("index down");
      }
      set.delete(id);
      deleted++;
    }
    this.purged.push(source.containerKey);
    return { deleted, skippedShared: false };
  }
  count(key: string) {
    return this.docs.get(key)?.size ?? 0;
  }
}

function setup() {
  const index = new FakeIndex();
  const forgotten: string[] = [];
  const events: string[] = [];
  const policy = new RecordingContainerPolicyClearer();
  const deps = projectsDeps({
    containerPolicy: policy,
    syncState: { forget: async (t, i, c) => void forgotten.push(`${t}/${i}/${c}`) },
    purgers: new Map([["code", index]]),
    metrics: {
      projectCreated: () => undefined,
      sourceRejected: () => undefined,
      projectDeleted: (purged) => void events.push(`deleted:${purged}`),
      purgedDocuments: (n) => void events.push(`purged:${n}`),
    },
  });
  return { index, forgotten, events, policy, deps, service: new ProjectAdminService(deps) };
}

const twoProjects = async (s: ReturnType<typeof setup>) => {
  const a = await s.service.create({ tenantId: T, name: "A", policy: { llmEnrichment: false }, sources: [code("/srv/repos/a")] });
  const b = await s.service.create({ tenantId: T, name: "B", policy: { llmEnrichment: false }, sources: [code("/srv/repos/b")] });
  s.index.seed("a", 3);
  s.index.seed("b", 2);
  return { a, b };
};

describe("delete without purge", () => {
  it("removes project, sources, container policy and sync state, and keeps every document", async () => {
    const s = setup();
    const { a } = await twoProjects(s);
    s.policy.cleared.length = 0;
    s.policy.clearOptions.length = 0;
    await s.service.delete(T, a.project.id);
    await expect(s.service.get(T, a.project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(s.policy.cleared).toEqual([`${T}/code/a`]);
    expect(s.policy.clearOptions).toEqual([{ restamp: false }]);
    expect(s.forgotten).toEqual([`${T}/${projectInstanceKey(a.project.id, "code")}/a`]);
    expect(s.index.count("a")).toBe(3);
    expect(s.events).toEqual(["deleted:false"]);
  });

  it("leaves another project and another tenant's project alone", async () => {
    const s = setup();
    const { b } = await twoProjects(s);
    await s.service.delete(T, (await s.service.list(T))[0]!.project.id);
    expect((await s.service.get(T, b.project.id)).sources).toHaveLength(1);
    await expect(s.service.delete("t-2", b.project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
    expect(await s.service.get(T, b.project.id)).toBeDefined();
  });
});

describe("delete with purge / PurgeProjectData", () => {
  it("deletes exactly the project's documents and none of another project's", async () => {
    const s = setup();
    const { a } = await twoProjects(s);
    await s.service.delete(T, a.project.id, { purge: true });
    expect(s.index.count("a")).toBe(0);
    expect(s.index.count("b")).toBe(2);
    expect(s.events).toEqual(["purged:3", "deleted:true"]);
  });

  it("purge alone disables the project, keeps it, and is safe to repeat", async () => {
    const s = setup();
    const { a } = await twoProjects(s);
    expect(await s.service.purge(T, a.project.id)).toEqual({ documentsDeleted: 3, sourcesSkipped: 0 });
    expect(await s.service.purge(T, a.project.id)).toEqual({ documentsDeleted: 0, sourcesSkipped: 0 });
    expect((await s.service.get(T, a.project.id)).project.status).toBe("disabled");
    expect(s.index.count("b")).toBe(2);
  });

  it("resumes after a failure: the project survives, the re-run finishes the job", async () => {
    const s = setup();
    const { a } = await twoProjects(s);
    s.index.failOnce = true;
    await expect(s.service.delete(T, a.project.id, { purge: true })).rejects.toThrow("index down");
    expect((await s.service.get(T, a.project.id)).project.status).toBe("disabled");
    expect(s.index.count("a")).toBe(2);
    await s.service.delete(T, a.project.id, { purge: true });
    expect(s.index.count("a")).toBe(0);
    await expect(s.service.get(T, a.project.id)).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it("skips (and reports) a source type with no purger", async () => {
    const s = setup();
    const svc = new ProjectAdminService({ ...s.deps, purgers: new Map() });
    const { project } = await svc.create({ tenantId: T, name: "C", policy: { llmEnrichment: false }, sources: [code("/srv/repos/a")] });
    expect(await svc.purge(T, project.id)).toEqual({ documentsDeleted: 0, sourcesSkipped: 1 });
  });

  it("hands the purger the other projects' sources of the same type, never its own", async () => {
    const s = setup();
    const seen: string[][] = [];
    const svc = new ProjectAdminService({ ...s.deps, purgers: new Map([["code", { purge: async (_s, others) => (seen.push(others.map((o) => o.containerKey)), { deleted: 0, skippedShared: true }) }]]) });
    const { a } = await twoProjects({ ...s, service: svc });
    expect(await svc.purge(T, a.project.id)).toEqual({ documentsDeleted: 0, sourcesSkipped: 1 });
    expect(seen).toEqual([["b"]]);
  });
});

describe("removeSource cleanup", () => {
  it("drops the removed source's policy row and sync state only", async () => {
    const s = setup();
    const p = await s.service.create({ tenantId: T, name: "A", policy: { llmEnrichment: false }, sources: [code("/srv/repos/a"), code("/srv/repos/b")] });
    s.policy.cleared.length = 0;
    s.policy.clearOptions.length = 0;
    await s.service.removeSource(T, p.project.id, p.sources[0]!.id);
    expect(s.policy.cleared).toEqual([`${T}/code/${p.sources[0]!.containerKey}`]);
    expect(s.policy.clearOptions).toEqual([{ restamp: false }]);
    expect(s.forgotten).toEqual([`${T}/${projectInstanceKey(p.project.id, "code")}/${p.sources[0]!.containerKey}`]);
  });

  it("a failing cleanup is logged, not thrown: the removal stands", async () => {
    const s = setup();
    const warns: string[] = [];
    const svc = new ProjectAdminService({ ...s.deps, logger: { warn: (e) => void warns.push(e) } });
    const p = await svc.create({ tenantId: T, name: "A", policy: { llmEnrichment: false }, sources: [code("/srv/repos/a"), code("/srv/repos/b")] });
    s.policy.failWith = new Error("boom");
    await svc.removeSource(T, p.project.id, p.sources[0]!.id);
    expect((await svc.get(T, p.project.id)).sources).toHaveLength(1);
    expect(warns).toEqual(["project_cleanup_failed"]);
  });
});

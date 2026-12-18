// Phase 6 law (plan-project-onboarding.md "Laws", Phase 6; always runs, no database): a purge deletes that project's
// documents and no others and is safe to repeat; delete without purge removes none; a deleted project leaves no sync
// state behind and touches no other container's. The REAL ProjectAdminService, CodeSourceDescriptor and CodeDocumentPurger
// run over the in-memory project store and a fake index (fakes only at ports: filesystem, git, indexing's list/delete).
//
// Documents are keyed `repo:branch:file` (as connectors/code writes them), so two projects that add the same repo+branch
// SHARE documents: a purge must then leave those alone. Oracle: after a purge of P, the index equals the snapshot minus
// the documents of (tenant, repo, branch) triples that P owns and no other project in that tenant owns. A purge that
// crashes part way may only have removed documents from that same set, and its re-run finishes the job.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { CodeDocumentPurger } from "../apps/server/src/projects-runtime/code-document-purger.ts";
import { CodeSourceDescriptor } from "../packages/projects/src/app/code-source-descriptor.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { fakeDiscovery, fakeRealpath, InMemoryProjectStore } from "../packages/projects/src/app/test-support.ts";
import { projectInstanceKey, type ProjectSource } from "../packages/projects/src/domain/project.ts";

const TENANTS = ["t-0", "t-1"] as const;
const PATHS = [["/srv/repos/a", "/srv/repos/b"], ["/srv/other/a", "/srv/other/x"]] as const;

class ProjectsLifecycleLaw extends Law {
  service!: ProjectAdminService;
  index = new Map<string, Set<string>>();
  syncRows = new Set<string>();
  /** deletions allowed before the fake index "crashes"; -1 = never */
  failAfter = -1;
  problems: string[] = [];

  override async beforeRun() {
    const realpath = fakeRealpath(["/srv/repos", "/srv/repos/a", "/srv/repos/b", "/srv/other", "/srv/other/a", "/srv/other/x"]);
    const roots: Record<string, string[]> = { "t-0": ["/srv/repos"], "t-1": ["/srv/other"] };
    const branches = { branches: ["main", "dev"] };
    const descriptor = new CodeSourceDescriptor({
      allowedRoots: (t) => roots[t] ?? [],
      realpath,
      discovery: fakeDiscovery(Object.fromEntries(PATHS.flat().map((p) => [p, branches]))),
      isValidGlob: () => true,
    });
    const purger = new CodeDocumentPurger({
      listFiles: async (t, repo, branch) => [...(this.index.get(t) ?? [])].filter((id) => id.startsWith(`${repo}:${branch}:`)).map((sourceID) => ({ sourceID })),
      deleteDocument: async (t, _source, id) => {
        if (this.failAfter === 0) throw new Error("index down");
        if (this.failAfter > 0) this.failAfter--;
        this.index.get(t)?.delete(id);
      },
      envShares: () => false,
    });
    this.service = new ProjectAdminService({
      store: new InMemoryProjectStore(),
      descriptors: new Map([["code", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
      syncState: { forget: async (t, i, c) => void this.syncRows.delete(`${t}|${i}|${c}`) },
      purgers: new Map([["code", purger]]),
    });
    this.index = new Map(TENANTS.map((t) => [t, new Set<string>()]));
    this.syncRows = new Set();
    this.failAfter = -1;
    this.problems = [];
  }

  given() {}
  override runs() { return 300; }
  override maxActions() { return 16; }

  private rowsOf(s: ProjectSource) {
    return `${s.tenantId}|${projectInstanceKey(s.projectId, s.source)}|${s.containerKey}`;
  }
  private snapshot() {
    return new Map([...this.index].map(([t, ids]) => [t, new Set(ids)]));
  }
  private async projectAt(t: number, p: number) {
    const all = await this.service.list(TENANTS[t]!);
    return all.length ? all[p % all.length]! : undefined;
  }
  /** Documents (of tenant t) that project `id` owns exclusively: its (repo, branch) triples minus any another project also has. */
  private async exclusiveDocs(t: number, id: string, snapshot: Set<string>) {
    const all = await this.service.list(TENANTS[t]!);
    const triple = (s: ProjectSource) => `${String(s.config.repo)}:${String(s.config.branch)}:`;
    const others = new Set(all.filter((x) => x.project.id !== id).flatMap((x) => x.sources.map(triple)));
    const mine = new Set((all.find((x) => x.project.id === id)?.sources ?? []).map(triple).filter((x) => !others.has(x)));
    return new Set([...snapshot].filter((doc) => [...mine].some((prefix) => doc.startsWith(prefix))));
  }
  private same(a: ReadonlySet<string>, b: ReadonlySet<string>) {
    return a.size === b.size && [...a].every((x) => b.has(x));
  }

  actions() {
    const where = { t: Gen.int(0, 1), p: Gen.int(0, 9) };
    return [
      action("create", { t: Gen.int(0, 1), n: Gen.int(1, 2), r: Gen.int(0, 3), branch: Gen.choice(["main", "dev"]), name: Gen.int(0, 999) }, async ({ t, n, r, branch, name }) => {
        const sources = Array.from({ length: n }, (_, i) => ({ source: "code", config: { path: PATHS[t]![(r + i) % 2]!, branch }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const }));
        const created = await this.service.create({ tenantId: TENANTS[t]!, name: `p${name}`, policy: { llmEnrichment: false }, sources }).catch(() => undefined);
        for (const s of created?.sources ?? []) this.syncRows.add(this.rowsOf(s));
      }),
      action("sync", { ...where, s: Gen.int(0, 9), f: Gen.int(0, 3) }, async ({ t, p, s, f }) => {
        const pr = await this.projectAt(t, p);
        if (!pr) return;
        const src = pr.sources[s % pr.sources.length]!;
        this.index.get(TENANTS[t]!)!.add(`${String(src.config.repo)}:${String(src.config.branch)}:f${f}`);
      }),
      action("deleteKeepData", where, async ({ t, p }) => {
        const pr = await this.projectAt(t, p);
        if (!pr) return;
        const before = this.snapshot();
        await this.service.delete(TENANTS[t]!, pr.project.id);
        for (const [tenant, ids] of before) if (!this.same(ids, this.index.get(tenant)!)) this.problems.push("delete without purge changed the index");
        if ((await this.service.list(TENANTS[t]!)).some((x) => x.project.id === pr.project.id)) this.problems.push("deleted project still listed");
        for (const s of pr.sources) if (this.syncRows.has(this.rowsOf(s))) this.problems.push("sync state lingers after delete");
      }),
      action("purge", { ...where, crashAfter: Gen.int(-1, 3), thenDelete: Gen.bool() }, async ({ t, p, crashAfter, thenDelete }) => {
        const pr = await this.projectAt(t, p);
        if (!pr) return;
        const id = pr.project.id;
        const before = this.snapshot();
        const mine = await this.exclusiveDocs(t, id, before.get(TENANTS[t]!)!);
        const expected = new Map(before);
        expected.set(TENANTS[t]!, new Set([...before.get(TENANTS[t]!)!].filter((d) => !mine.has(d))));
        const run = () => (thenDelete ? this.service.delete(TENANTS[t]!, id, { purge: true }) : this.service.purge(TENANTS[t]!, id));

        this.failAfter = crashAfter;
        const first = await run().then(() => true, () => false);
        this.failAfter = -1;
        if (!first) {
          // a crash may only have removed this project's own exclusive documents, and the project must still exist to resume
          const now = this.index.get(TENANTS[t]!)!;
          if (![...before.get(TENANTS[t]!)!].every((d) => now.has(d) || mine.has(d))) this.problems.push("a crashed purge removed a document that is not the project's");
          if (!(await this.service.list(TENANTS[t]!)).some((x) => x.project.id === id)) this.problems.push("a crashed purge lost the project, so it cannot resume");
          await run();
        }
        for (const [tenant, ids] of expected) if (!this.same(ids, this.index.get(tenant)!)) this.problems.push(`purge left the index wrong for ${tenant}`);
        if (thenDelete) for (const s of pr.sources) if (this.syncRows.has(this.rowsOf(s))) this.problems.push("sync state lingers after delete+purge");

        // safe to repeat (only meaningful while the project still exists)
        if (!thenDelete) {
          const again = this.snapshot();
          await this.service.purge(TENANTS[t]!, id);
          for (const [tenant, ids] of again) if (!this.same(ids, this.index.get(tenant)!)) this.problems.push("a repeated purge changed the index");
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

lawTest(() => new ProjectsLifecycleLaw());

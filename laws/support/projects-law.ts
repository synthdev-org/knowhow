// Shared body of the Phase 2 projects laws (plan-project-onboarding.md "Laws", Phase 2): container keys stay unique per
// tenant under any create, add, update, remove and rename; no tenant ever reads or changes another's project. The REAL
// ProjectAdminService and CodeSourceDescriptor run over whichever ProjectStore the caller supplies: an in-memory fake
// (laws/projects-keys-and-isolation.test.ts, always runs) or the real PgProjectStore (laws/db/projects-store.test.ts,
// only against a dedicated test database). Fakes only at ports: the filesystem and git inspection.
//
// Model: per tenant, a list of projects {id, name, sources:[{id, key, path}]} plus the set of env-reserved keys.
// After every step: the store lists exactly the model; keys are unique per tenant; a tenant lists only its own rows;
// a serial create/add never fails on a duplicate key (derivation must avoid collisions up front); a key assigned after
// an env key was reserved never equals it; renaming to a taken name is rejected and nothing else is; an update keeps
// the key; another tenant's ids always answer "not found" and change nothing.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";

import { CodeSourceDescriptor } from "../../packages/projects/src/app/code-source-descriptor.ts";
import { ProjectAdminService } from "../../packages/projects/src/app/project-admin-service.ts";
import { fakeDiscovery, fakeRealpath } from "../../packages/projects/src/app/test-support.ts";
import { ProjectNotFoundError, ProjectSourceNotFoundError } from "../../packages/projects/src/domain/errors.ts";
import type { ProjectStore } from "../../packages/projects/src/domain/ports.ts";

interface MSource { id: string; key: string; path: string }
interface MProject { id: string; name: string; sources: MSource[] }

const REPOS = [["/srv/repos/a", "/srv/repos/b"], ["/srv/other/x"]] as const;
const NAMES = ["alpha", "Beta", "gamma", "ALPHA"];
const ENV_KEYS = ["a", "b", "x", "a-2"];

export abstract class ProjectsLaw extends Law {
  tenants: string[] = [];
  store!: ProjectStore;
  service!: ProjectAdminService;
  model: MProject[][] = [[], []];
  reserved: Set<string>[] = [new Set(), new Set()];
  problems: string[] = [];

  /** Supplies the store and the two tenant ids (rows for them must be insertable). */
  protected abstract world(): Promise<{ store: ProjectStore; tenants: [string, string] }>;

  override async beforeRun() {
    const { store, tenants } = await this.world();
    this.store = store;
    this.tenants = tenants;
    const roots = { [tenants[0]]: ["/srv/repos"], [tenants[1]]: ["/srv/other"] };
    const realpath = fakeRealpath(["/srv/repos", "/srv/repos/a", "/srv/repos/b", "/srv/other", "/srv/other/x"]);
    const descriptor = new CodeSourceDescriptor({
      allowedRoots: (t) => roots[t] ?? [],
      realpath,
      discovery: fakeDiscovery({ "/srv/repos/a": { branches: ["main", "dev"] }, "/srv/repos/b": {}, "/srv/other/x": {} }),
      isValidGlob: () => true,
    });
    this.service = new ProjectAdminService({
      store,
      descriptors: new Map([["code", descriptor]]),
      reservedKeys: { list: async (t) => [...this.reserved[this.tenants.indexOf(t)]!] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
    });
    this.model = [[], []];
    this.reserved = [new Set(), new Set()];
    this.problems = [];
  }

  given() {}
  override runs() { return 40; }
  override maxActions() { return 16; }

  private src = (path: string) => ({ source: "code", config: { path }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });
  private proj(t: number, i: number): MProject | undefined { return this.model[t]!.length ? this.model[t]![i % this.model[t]!.length] : undefined; }
  private nameTaken = (t: number, name: string, except?: MProject) => this.model[t]!.some((p) => p !== except && p.name.toLowerCase() === name.toLowerCase());
  private async attempt<T>(label: string, run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
    try {
      return { ok: true, value: await run() };
    } catch (e) {
      return { ok: false, error: e as Error };
    }
  }
  private noteKeys(t: number, keys: string[]) {
    for (const k of keys) if (this.reserved[t]!.has(k)) this.problems.push(`key "${k}" assigned although reserved by env for tenant ${t}`);
  }

  actions() {
    const tenant = { t: Gen.int(0, 1) };
    const pick = { p: Gen.int(0, 9) };
    return [
      action("create", { ...tenant, name: Gen.int(0, 3), n: Gen.int(1, 3), r: Gen.int(0, 5) }, async ({ t, name, n, r }) => {
        const repos = REPOS[t]!;
        const sources = Array.from({ length: n }, (_, i) => repos[(r + i) % repos.length]!);
        const taken = this.nameTaken(t, NAMES[name]!);
        const res = await this.attempt("create", () =>
          this.service.create({ tenantId: this.tenants[t]!, name: NAMES[name]!, policy: { llmEnrichment: false }, sources: sources.map(this.src) }),
        );
        if (taken) {
          if (res.ok || (res.error as { field?: string }).field !== "name") this.problems.push("create with a taken name was not rejected on name");
          return;
        }
        if (!res.ok) return void this.problems.push(`create failed: ${res.error.message}`);
        const mp: MProject = { id: res.value.project.id, name: NAMES[name]!, sources: res.value.sources.map((s, i) => ({ id: s.id, key: s.containerKey, path: sources[i]! })) };
        this.noteKeys(t, mp.sources.map((s) => s.key));
        this.model[t]!.push(mp);
      }),
      action("addSource", { ...tenant, ...pick, r: Gen.int(0, 5) }, async ({ t, p, r }) => {
        const mp = this.proj(t, p);
        if (!mp) return;
        const path = REPOS[t]![r % REPOS[t]!.length]!;
        const res = await this.attempt("addSource", () => this.service.addSource({ tenantId: this.tenants[t]!, projectId: mp.id, ...this.src(path) }));
        if (!res.ok) return void this.problems.push(`addSource failed: ${res.error.message}`);
        this.noteKeys(t, [res.value.containerKey]);
        mp.sources.push({ id: res.value.id, key: res.value.containerKey, path });
      }),
      action("removeSource", { ...tenant, ...pick, s: Gen.int(0, 9) }, async ({ t, p, s }) => {
        const mp = this.proj(t, p);
        if (!mp) return;
        const ms = mp.sources[s % mp.sources.length]!;
        const res = await this.attempt("removeSource", () => this.service.removeSource(this.tenants[t]!, mp.id, ms.id));
        const last = mp.sources.length === 1;
        if (last) {
          if (res.ok) this.problems.push("removed a project's last source");
          return;
        }
        if (!res.ok) return void this.problems.push(`removeSource failed: ${res.error.message}`);
        mp.sources = mp.sources.filter((x) => x !== ms);
      }),
      action("updateSource", { ...tenant, ...pick, s: Gen.int(0, 9), branch: Gen.choice(["main", "dev"]) }, async ({ t, p, s, branch }) => {
        const mp = this.proj(t, p);
        if (!mp) return;
        const ms = mp.sources[s % mp.sources.length]!;
        const res = await this.attempt("updateSource", () => this.service.updateSource({ tenantId: this.tenants[t]!, projectId: mp.id, sourceId: ms.id, config: { path: ms.path, branch } }));
        // dev exists only on /srv/repos/a; anything else must be refused, never half-applied
        const valid = branch === "main" || ms.path === "/srv/repos/a";
        if (valid !== res.ok) this.problems.push(`updateSource(${ms.path}, ${branch}) ${res.ok ? "accepted" : "rejected"} wrongly`);
        if (res.ok && res.value.containerKey !== ms.key) this.problems.push("updateSource changed the container key");
      }),
      action("rename", { ...tenant, ...pick, name: Gen.int(0, 3) }, async ({ t, p, name }) => {
        const mp = this.proj(t, p);
        if (!mp) return;
        const taken = this.nameTaken(t, NAMES[name]!, mp);
        const res = await this.attempt("rename", () => this.service.update({ tenantId: this.tenants[t]!, projectId: mp.id, name: NAMES[name]! }));
        if (taken === res.ok) this.problems.push(`rename to "${NAMES[name]}" ${res.ok ? "accepted a taken name" : "rejected a free name"}`);
        if (res.ok) mp.name = NAMES[name]!;
      }),
      action("reserveEnvKey", { ...tenant, k: Gen.int(0, 3) }, ({ t, k }) => {
        this.reserved[t]!.add(ENV_KEYS[k]!);
      }),
      action("otherTenantTouches", { ...tenant, ...pick, s: Gen.int(0, 9), op: Gen.int(0, 4) }, async ({ t, p, s, op }) => {
        const mp = this.proj(t, p);
        if (!mp) return;
        const intruder = this.tenants[1 - t]!;
        const ms = mp.sources[s % mp.sources.length]!;
        const ops = [
          () => this.service.get(intruder, mp.id),
          () => this.service.update({ tenantId: intruder, projectId: mp.id, name: "hijacked" }),
          () => this.service.disable(intruder, mp.id),
          () => this.service.addSource({ tenantId: intruder, projectId: mp.id, ...this.src(REPOS[1 - t]![0]!) }),
          () => this.service.removeSource(intruder, mp.id, ms.id),
        ];
        const res = await this.attempt("intruder", ops[op]!);
        if (res.ok || !(res.error instanceof ProjectNotFoundError || res.error instanceof ProjectSourceNotFoundError)) {
          this.problems.push(`another tenant's op ${op} was not answered "not found": ${res.ok ? "succeeded" : res.error.message}`);
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    for (const t of [0, 1]) {
      const tenantId = this.tenants[t]!;
      const listed = await this.service.list(tenantId);
      c.verify(listed.every((x) => x.project.tenantId === tenantId && x.sources.every((s) => s.tenantId === tenantId)), `tenant ${t} listed a row of another tenant`);
      c.verify(
        listed.map((x) => x.project.id).sort().join() === this.model[t]!.map((p) => p.id).sort().join(),
        `tenant ${t}: stored projects differ from the model`,
      );
      for (const mp of this.model[t]!) {
        const stored = listed.find((x) => x.project.id === mp.id);
        c.verify(stored?.project.name === mp.name, `project ${mp.id}: name differs`);
        c.verify((stored?.sources.map((s) => s.id).sort().join() ?? "") === mp.sources.map((s) => s.id).sort().join(), `project ${mp.id}: sources differ`);
      }
      const keys = listed.flatMap((x) => x.sources.map((s) => `${s.source}/${s.containerKey}`));
      c.verify(new Set(keys).size === keys.length, `tenant ${t} has two sources with one container key: ${keys.join(",")}`);
      c.verify((await this.store.listContainerKeys(tenantId, "code")).length === keys.length, `tenant ${t}: listContainerKeys disagrees with the sources`);
    }
  }
}

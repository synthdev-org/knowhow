// Phase 3 of plan-project-onboarding: what syncs equals the active sources, env winning on a collision; a disabled or
// deleted source does not sync again. The REAL composeProjectsRuntime (composite instance source, TTL cache,
// invalidating store, composite code resolver) feeds the REAL RunDueSyncs. Fakes only at ports: the project store, the
// tenant list, the filesystem and the connector (which records what it was asked to fetch, and only when the composed
// resolver resolves the container, so a source the runtime schedules but cannot resolve counts as not synced).
//
// Model: per project {tenant, active, sources: Map key -> active}. After every tick the set of fetched (tenant, key)
// pairs must equal: the env containers, plus every active source of an active project whose (tenant, "code", key) no env
// container claims. Writes go through the store the runtime hands back (as the management plane will), so the 30 s TTL
// never hides one. A second law runs the same actions with PROJECTS_ENABLED off: only env containers ever sync.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { StaticCodeContainerResolver } from "../packages/connectors/code/src/adapters/static-container-resolver.ts";
import { StaticConnectorInstanceSource } from "../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import type { Connector } from "../packages/connectors/runtime/src/domain/spi.ts";
import { RunDueSyncs } from "../packages/connectors/runtime/src/app/run-due-syncs.ts";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedRandomSource } from "../packages/connectors/runtime/src/app/test-support.ts";
import { composeProjectsRuntime, type ProjectsRuntime } from "../apps/server/src/projects-runtime/compose-projects-runtime.ts";
import { envInstance, FakeProjectStore } from "../apps/server/src/projects-runtime/test-support.ts";

// no sweeps: a sweep re-fetches a container within one tick and would look like a double schedule
const NEVER = 365 * 24 * 3_600_000;
const TENANTS = ["t-1", "t-2"];
const KEYS = ["a", "b", "c", "e1"]; // "e1" collides with the env container below
const ENV = [{ tenantId: "t-1", source: "code", containerKey: "e1" }, { tenantId: "t-2", source: "code", containerKey: "z" }];

interface MProject { id: string; tenant: string; active: boolean; sources: Map<string, boolean> }

abstract class ProjectsRuntimeSyncSetLaw extends Law {
  abstract readonly enabled: boolean;
  t = Date.UTC(2026, 0, 1);
  store!: FakeProjectStore;
  rt!: ProjectsRuntime;
  runDue!: RunDueSyncs;
  model: MProject[] = [];
  fetched = new Set<string>();
  expected: string[] = [];
  scheduled: string[] = [];

  given() {
    this.t = Date.UTC(2026, 0, 1);
    this.store = new FakeProjectStore();
    this.model = [];
    this.fetched = new Set();
    this.expected = [];
    this.scheduled = [];
    const envInstances = [envInstance("env-1", "e1", "code", "t-1", NEVER), envInstance("env-2", "z", "code", "t-2", NEVER)];
    this.rt = composeProjectsRuntime({
      config: { enabled: this.enabled, instanceCacheTtlMs: 3_600_000 /* longer than a tick, so only invalidation can surface a write early */ },
      envSource: new StaticConnectorInstanceSource(envInstances),
      envCodeResolver: new StaticCodeContainerResolver(
        envInstances.map((i) => ({ connectorInstance: i.connectorInstance, tenantId: i.tenantId, containers: i.containers.map((c) => ({ key: c.containerKey, repo: c.containerKey, repoPath: `/env/${c.containerKey}`, branch: "main" })) })),
      ),
      envClaims: () => ENV,
      store: this.store,
      tenants: { list: async () => TENANTS },
      allowedRoots: () => ["/srv/repos"],
      realpath: async (p) => p,
      now: () => this.t,
      schedule: { syncIntervalMs: 60_000, sweepIntervalMs: NEVER, backfillMaxPagesPerHour: 1_000_000 },
    });
    const connector: Connector = {
      descriptor: { source: "code", supportsIncremental: true, supportsDeletionEvents: true, containerNoun: "repository" },
      fetchChanges: (req) => this.fetch(req.tenantId, req.containerKey),
      fetchAll: (req) => this.fetch(req.tenantId, req.containerKey),
    };
    this.runDue = new RunDueSyncs({
      connectorRegistry: new Map([["code", connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: this.rt.instanceSource,
      fallbackInstances: envInstances,
      clock: { now: () => new Date(this.t) },
      randomSource: fixedRandomSource(),
    });
  }

  private async fetch(tenantId: string, containerKey: string) {
    if (await this.rt.codeResolver.resolve(tenantId, containerKey)) this.fetched.add(`${tenantId}/${containerKey}`);
    return { events: [], cursor: "wm", hasMore: false };
  }

  private pick(i: number) {
    return this.model[i % Math.max(this.model.length, 1)];
  }

  actions() {
    return [
      action("create", { tenant: Gen.choice(TENANTS), keys: Gen.choice([["a"], ["a", "b"], ["c", "e1"], ["b", "c"]]) }, async ({ tenant, keys }) => {
        const taken = new Set(this.model.filter((p) => p.tenant === tenant).flatMap((p) => [...p.sources.keys()]));
        if (keys.some((k) => taken.has(k))) return; // the store's uniqueness rule is projects/'s own law
        const made = await this.rt.store.createProject({
          tenantId: tenant,
          name: `p${this.model.length}`,
          policy: { llmEnrichment: false },
          sources: keys.map((k) => ({ source: "code", containerKey: k, config: { path: `/srv/repos/${k}`, repo: k, branch: "main" }, scopes: ["g"], trustTier: 2 as const, sensitivity: "internal" as const })),
        });
        this.model.push({ id: made.project.id, tenant, active: true, sources: new Map(keys.map((k) => [k, true])) });
      }),
      action("setProject", { i: Gen.int(0, 5), active: Gen.bool() }, async ({ i, active }) => {
        const p = this.pick(i);
        if (!p) return;
        await this.rt.store.updateProject(p.tenant, p.id, { status: active ? "active" : "disabled" });
        p.active = active;
      }),
      action("setSource", { i: Gen.int(0, 5), key: Gen.choice(KEYS), active: Gen.bool() }, async ({ i, key, active }) => {
        const p = this.pick(i);
        const row = p && this.store.sources.find((s) => s.projectId === p.id && s.containerKey === key);
        if (!p || !row) return;
        await this.rt.store.updateSource(p.tenant, p.id, row.id, { status: active ? "active" : "disabled" });
        p.sources.set(key, active);
      }),
      action("removeSource", { i: Gen.int(0, 5), key: Gen.choice(KEYS) }, async ({ i, key }) => {
        const p = this.pick(i);
        const row = p && this.store.sources.find((s) => s.projectId === p.id && s.containerKey === key);
        if (!p || !row) return;
        await this.rt.store.removeSource(p.tenant, p.id, row.id);
        p.sources.delete(key);
      }),
      action("tick", {}, async () => {
        this.t += 16 * 60_000; // past every container's sync interval, so each runnable container is due
        this.fetched = new Set();
        const shadowed = new Set(ENV.map((e) => `${e.tenantId}/${e.containerKey}`));
        const expected = new Set(shadowed); // exactly the env containers, plus the active unshadowed project ones
        if (this.enabled) {
          for (const p of this.model) {
            if (!p.active) continue;
            for (const [key, active] of p.sources) if (active && !shadowed.has(`${p.tenant}/${key}`)) expected.add(`${p.tenant}/${key}`);
          }
        }
        this.expected = [...expected];
        this.scheduled = (await this.rt.instanceSource.list()).flatMap((i) => i.containers.map((c) => `${i.tenantId}/${c.containerKey}`));
        await this.runDue.execute();
      }),
    ];
  }

  check(c: C) {
    c.verify(
      new Set(this.scheduled).size === this.scheduled.length,
      `the runtime schedules [${this.scheduled.sort()}]: a container is scheduled twice, so env did not win`,
    );
    c.verify(
      [...this.fetched].sort().join() === [...this.expected].sort().join(),
      `synced [${[...this.fetched].sort()}] but the active sources are [${[...this.expected].sort()}] (projects ${this.enabled ? "on" : "off"})`,
    );
  }
}

class ProjectsRuntimeSyncSetOn extends ProjectsRuntimeSyncSetLaw { readonly enabled = true; }
class ProjectsRuntimeSyncSetOff extends ProjectsRuntimeSyncSetLaw { readonly enabled = false; }

lawTest(() => new ProjectsRuntimeSyncSetOn());
lawTest(() => new ProjectsRuntimeSyncSetOff());

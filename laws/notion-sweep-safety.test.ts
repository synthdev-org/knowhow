// N4: through the real runtime (RunDueSyncs: first sync, then incremental fetches and whole-source sweeps) a sweep
// never deletes a live page; after a clean sweep the index equals the live set at its latest content; `fetchChanges`
// emits nothing. Fakes only at the runtime's ports. The world changes between ticks, never during a walk.
import { StaticConnectorInstanceSource } from "../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { RunDueSyncs } from "../packages/connectors/runtime/src/app/run-due-syncs.ts";
import type { Connector } from "../packages/connectors/runtime/src/domain/spi.ts";
import type { SyncState, SyncStateStore } from "../packages/connectors/runtime/src/domain/sync-state.ts";
import { Notion, rootConfig, rootOf, seed, sorted, TENANT, TOKEN, worldActions, type FaultType } from "./support/notion-world.ts";

const SYNC_MS = 60_000;
const SWEEP_MS = 300_000;

class Harness {
  s = seed();
  notion = new Notion(new Map([[TOKEN, this.s.world]]));
  rows = new Map<string, SyncState>();
  index = new Map<string, { title: string | null; content: string }>();
  violations: string[] = [];
  /** true right after a sweep that enumerated every container without a failure */
  clean = false;

  private readonly store: SyncStateStore = {
    get: async (_t, i, c) => this.rows.get(`${i}|${c}`) ?? null,
    upsert: async (w) => { this.rows.set(`${w.connectorInstance}|${w.containerKey}`, { ...w, updatedAt: new Date(this.notion.clock.t).toISOString() }); },
    listByInstance: async (_t, i) => [...this.rows.values()].filter((r) => r.connectorInstance === i),
    listByTenant: async () => [...this.rows.values()],
    delete: async (_t, i, c) => { this.rows.delete(`${i}|${c}`); },
  };

  private live(): string[] {
    return ["page", "ds"].flatMap((key) => this.s.world.live(rootOf(this.s, key))).map((id) => `i:${id}`);
  }

  private readonly ingest = {
    indexDocument: async (d: { sourceID: string; title: string | null; content: string }) => { this.index.set(d.sourceID, d); return {} as never; },
    deleteDocument: async (_t: string, _s: string, sourceID: string) => {
      if (this.live().includes(sourceID)) this.violations.push(`sweep deleted live ${sourceID}`);
      this.index.delete(sourceID);
    },
    listDocumentRefs: async () => [...this.index.keys()].map((sourceID) => ({ sourceID })),
  };

  private readonly real = this.notion.connector([{ tenantId: TENANT, connectorInstance: "i", apiToken: TOKEN, containers: rootConfig(this.s) }]);
  private readonly connector: Connector = {
    descriptor: this.real.descriptor,
    fetchAll: (req) => this.real.fetchAll(req),
    fetchChanges: async (req) => {
      const response = await this.real.fetchChanges(req);
      if (response.events.length > 0 || response.hasMore) this.violations.push(`fetchChanges emitted ${response.events.length}`);
      return response;
    },
  };

  private readonly runDue = new RunDueSyncs({
    connectorRegistry: new Map([["notion", this.connector]]),
    syncStateStore: this.store,
    documentIngest: this.ingest as never,
    tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) },
    instanceSource: new StaticConnectorInstanceSource([{
      connectorInstance: "i",
      tenantId: TENANT,
      source: "notion",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } as never,
      containers: ["page", "ds"].map((containerKey) => ({ containerKey, syncIntervalMs: SYNC_MS, sweepIntervalMs: SWEEP_MS, backfillMaxPagesPerHour: 1000, contextDefaultsOverride: {} })),
    }]),
    clock: { now: () => new Date(this.notion.clock.t) },
    randomSource: { next: () => 0.5 },
    pageLimit: 3,
  });

  async tick(): Promise<void> {
    const sweptBefore = ["page", "ds"].map((c) => this.rows.get(`i|${c}`)?.lastSweepAt);
    const err = console.error;
    console.error = () => {};
    try { await this.runDue.execute(); } finally { console.error = err; this.notion.fault = null; }
    this.clean = ["page", "ds"].every((c, i) => {
      const row = this.rows.get(`i|${c}`);
      return !!row?.lastSweepAt && row.lastSweepAt !== sweptBefore[i] && row.lastError === null && row.consecutiveFailures === 0;
    });
    if (this.clean) this.verifyIndex();
  }

  private verifyIndex(): void {
    const live = this.live();
    if (sorted([...this.index.keys()]) !== sorted(live)) {
      this.violations.push(`after a clean sweep indexed=${this.index.size} live=${live.length}: ${sorted([...this.index.keys()])} vs ${sorted(live)}`);
    }
    for (const id of live) {
      const doc = this.index.get(id);
      const node = this.s.world.get(id.slice(2))!;
      if (!doc) continue;
      if (doc.title !== node.title || this.s.world.tokens(node).some((t) => !doc.content.includes(t))) this.violations.push(`stale content for ${node.title}`);
    }
  }
}

class NotionSweepSafetyLaw extends Law {
  h = new Harness();

  given() {
    this.h = new Harness();
  }

  override runs() {
    return 200;
  }

  actions() {
    const h = () => this.h;
    return [
      ...worldActions(this.h.s),
      action("tick", {}, () => h().tick()),
      action("faultyTick", { type: Gen.choice<FaultType>(["429", "500", "403", "timeout", "truncated"]), at: Gen.int(0, 40) }, ({ type, at }) => {
        h().notion.fault = { at, type };
        return h().tick();
      }),
      action("advance", { ms: Gen.choice([SYNC_MS, SWEEP_MS, 3_600_000, 86_400_000]) }, ({ ms }) => { h().notion.clock.t += ms; }),
      // an admin retry: without it one auth failure ends every later sweep
      action("clearQuarantine", {}, () => { h().rows.forEach((row, key) => h().rows.set(key, { ...row, quarantined: false, nextAttemptAt: null, consecutiveFailures: 0, lastError: null })); }),
      // the usual life of a container: a change, a while later the next sweep
      action("laterTick", {}, () => { h().notion.clock.t += SWEEP_MS; return h().tick(); }),
    ];
  }

  check(c: C) {
    c.verify(this.h.violations.length === 0, this.h.violations.join("; "));
  }
}

lawTest(() => new NotionSweepSafetyLaw());

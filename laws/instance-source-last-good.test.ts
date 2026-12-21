// Phase 1 of plan-project-onboarding: a failing connector instance source never removes an instance that was
// running. Through the real RunDueSyncs: whatever order of source edits, outages and ticks, a tick on a healthy
// source syncs exactly the source's list; a tick on a failing source syncs exactly the last list that was read
// successfully (before any success: the env fallback), never fewer. Fakes only at ports.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { ConnectorInstanceSource } from "../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import type { Connector } from "../packages/connectors/runtime/src/domain/spi.ts";
import { RunDueSyncs } from "../packages/connectors/runtime/src/app/run-due-syncs.ts";
import type { ConnectorInstanceConfig } from "../packages/connectors/runtime/src/app/types.ts";
import { fakeDocumentIngest, fakeSyncStateStore, fakeTenantResolver, fixedRandomSource } from "../packages/connectors/runtime/src/app/test-support.ts";

const TENANT = "t-1";
const POOL = ["i0", "i1", "i2", "i3"];
const instanceOf = (connectorInstance: string): ConnectorInstanceConfig => ({
  connectorInstance,
  tenantId: TENANT,
  source: "code",
  defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } as never,
  containers: [{ containerKey: connectorInstance, syncIntervalMs: 1_000, sweepIntervalMs: 1_000, backfillMaxPagesPerHour: 1000, contextDefaultsOverride: {} }],
});
/** What the runtime is booted with: the env instances, used until the source has been read once. */
const ENV = ["i0"];

class InstanceSourceLastGoodLaw extends Law {
  t = Date.UTC(2026, 0, 1);
  desired = new Set<string>(ENV);
  down = false;
  /** the oracle's model of the runtime's view: last list a tick read successfully */
  lastGood: string[] | null = null;
  fetched = new Set<string>();
  expected: string[] = [];
  runDue!: RunDueSyncs;

  given() {
    this.t = Date.UTC(2026, 0, 1);
    this.desired = new Set(ENV);
    this.down = false;
    this.lastGood = null;
    this.fetched = new Set();
    this.expected = [];
    const source: ConnectorInstanceSource = {
      list: async () => {
        if (this.down) throw new Error("source down");
        return [...this.desired].map(instanceOf);
      },
    };
    const connector: Connector = {
      descriptor: { source: "code", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "repository" },
      // containerKey is the instance name (see instanceOf), so a fetch identifies the instance that ran
      fetchChanges: async (req) => (this.fetched.add(req.containerKey), { events: [], cursor: "wm", hasMore: false }),
      fetchAll: async (req) => (this.fetched.add(req.containerKey), { events: [], cursor: "wm", hasMore: false }),
    };
    this.runDue = new RunDueSyncs({
      connectorRegistry: new Map([["code", connector]]),
      syncStateStore: fakeSyncStateStore().store,
      documentIngest: fakeDocumentIngest(),
      tenantResolver: fakeTenantResolver(),
      instanceSource: source,
      fallbackInstances: ENV.map(instanceOf),
      clock: { now: () => new Date(this.t) },
      randomSource: fixedRandomSource(),
    });
  }

  actions() {
    return [
      action("toggle", { i: Gen.choice(POOL) }, ({ i }) => { this.desired.has(i) ? this.desired.delete(i) : this.desired.add(i); }),
      action("outage", { on: Gen.bool() }, ({ on }) => { this.down = on; }),
      action("tick", {}, async () => {
        this.t += 5_000;
        this.fetched = new Set();
        this.expected = this.down ? (this.lastGood ?? ENV) : [...this.desired];
        if (!this.down) this.lastGood = [...this.desired];
        await this.runDue.execute();
      }),
    ];
  }

  check(c: C) {
    c.verify(
      [...this.fetched].sort().join() === [...this.expected].sort().join(),
      `synced [${[...this.fetched].sort()}] but the runtime's view should be [${[...this.expected].sort()}] (source ${this.down ? "down" : "up"})`,
    );
  }
}

lawTest(() => new InstanceSourceLastGoodLaw());

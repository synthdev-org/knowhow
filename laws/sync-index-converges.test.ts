// L6c: scheduling gate + sweep-delete safety + convergence for RunDueSyncs/runWholeSourceSweep.
//  - a quarantined or backoff-pending container is never fetched
//  - sweep deletes only ids absent from every container's live set, and never while any container is excluded
//    or any fault fired in the tick
//  - after a clean all-ok sweep, indexed ids/versions equal the world's live set
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { CONTAINERS, qid, SyncHarness, type Fault } from "./support/sync-harness.ts";

const KINDS = ["plain", "transient", "rate_limited", "auth", "permanent"] as const;

class SyncIndexConvergesLaw extends Law {
  h = new SyncHarness();
  /** verdict of the last tick, evaluated in check() */
  swept = false;
  sweptAtMutation = 0;

  given() {
    this.h = new SyncHarness();
    this.swept = false;
  }

  actions() {
    const cont = Gen.choice([...CONTAINERS]);
    return [
      action("addDoc", { c: cont, n: Gen.int(0, 4) }, ({ c, n }) => this.h.put(c, `${c}-${n}`)),
      action("removeDoc", { c: cont, n: Gen.int(0, 4), reported: Gen.bool() }, ({ c, n, reported }) => this.h.remove(c, `${c}-${n}`, reported)),
      action("setFault", { c: cont, kind: Gen.choice([...KINDS]), page: Gen.int(0, 2) }, ({ c, kind, page }) => {
        this.h.faults.set(c, { kind, atPage: page } as Fault);
      }),
      action("clearFault", { c: cont }, ({ c }) => { this.h.faults.delete(c); }),
      action("failIndexing", { c: cont, n: Gen.int(0, 4), on: Gen.bool() }, ({ c, n, on }) => {
        if (on) this.h.failIndexIds.add(`${c}-${n}`); else this.h.failIndexIds.delete(`${c}-${n}`);
      }),
      action("advance", { ms: Gen.choice([30_000, 120_000, 600_000, 7_200_000, 86_400_000]) }, ({ ms }) => { this.h.now += ms; }),
      action("tick", {}, async () => {
        const before = new Map(CONTAINERS.map((c) => [c, this.h.rowOf(c)?.lastSweepAt ?? null]));
        await this.h.tick();
        // clean all-ok sweep = every container stamped lastSweepAt this tick and nothing failed in it
        const nowIso = new Date(this.h.now).toISOString();
        this.sweptAtMutation = this.h.mutations;
        this.swept = this.h.faultsFired === 0 && CONTAINERS.every((c) => this.h.rowOf(c)?.lastSweepAt === nowIso && before.get(c) !== nowIso);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.h.excludedFetches.length === 0, `fetched an excluded container: ${this.h.excludedFetches.join("; ")}`);
    c.verify(this.h.deleteViolations.length === 0, `unsafe sweep delete: ${this.h.deleteViolations.join("; ")}`);
    if (this.swept && this.sweptAtMutation === this.h.mutations) {
      const live = new Map<string, number>();
      for (const container of CONTAINERS) for (const [id, v] of this.h.world.get(container)!) live.set(qid(container, id), v);
      const indexed = [...this.h.index.keys()].sort().join(",");
      c.verify(indexed === [...live.keys()].sort().join(","), `after a clean sweep indexed=[${indexed}] but live=[${[...live.keys()].sort().join(",")}]`);
      for (const [k, v] of live) c.verify(this.h.index.get(k) === v, `${k} indexed at version ${this.h.index.get(k)} but world has ${v}`);
    }
  }
}

lawTest(() => new SyncIndexConvergesLaw());

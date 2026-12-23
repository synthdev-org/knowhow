import { describe, expect, it } from "vitest";

import type { SyncRunStart } from "../../domain/sync-activity.js";
import { InMemorySyncActivity } from "./in-memory-sync-activity.js";

const T0 = "2026-07-24T00:00:00.000Z";
const now = new Date(T0);

function run(over: Partial<SyncRunStart> = {}): SyncRunStart {
  return {
    tenantId: "t1",
    connectorInstance: "inst",
    containerKey: "A",
    source: "confluence",
    mode: "incremental",
    cadence: "fetch",
    startedAt: T0,
    ...over,
  };
}

function make(staleAfterMs?: number, clock?: () => number) {
  let n = 0;
  return new InMemorySyncActivity(() => `run-${++n}`, staleAfterMs, clock);
}

describe("InMemorySyncActivity", () => {
  it("lists a run from begin with zero pages and no tenantId", () => {
    const a = make();
    a.begin(run());
    expect(a.listInFlight("t1", now)).toEqual([
      {
        connectorInstance: "inst",
        containerKey: "A",
        source: "confluence",
        mode: "incremental",
        cadence: "fetch",
        startedAt: T0,
        pagesDeliveredThisRun: 0,
        documentsDelivered: 0,
        documentsFailed: 0,
        lastProgressAt: T0,
      },
    ]);
  });

  it("counts delivered and failed documents and moves lastProgressAt to the clock", () => {
    const t1 = Date.parse(T0) + 90_000;
    const a = make(undefined, () => t1);
    const id = a.begin(run());
    a.documentProcessed(id, "delivered");
    a.documentProcessed(id, "delivered");
    a.documentProcessed(id, "failed");
    a.documentProcessed("nope", "delivered");
    expect(a.listInFlight("t1", now)[0]).toMatchObject({
      documentsDelivered: 2,
      documentsFailed: 1,
      lastProgressAt: new Date(t1).toISOString(),
    });
  });

  it("document progress keeps a run alive past staleAfterMs measured from start; a run with no activity is evicted", () => {
    const stale = 10 * 60_000;
    let clockMs = Date.parse(T0);
    const a = make(stale, () => clockMs);
    const busy = a.begin(run({ containerKey: "busy" }));
    a.begin(run({ containerKey: "idle" }));
    clockMs += stale - 1_000;
    a.documentProcessed(busy, "delivered");
    const later = new Date(Date.parse(T0) + stale + 5_000);
    expect(a.listInFlight("t1", later).map((e) => e.containerKey)).toEqual(["busy"]);
  });

  it("counts delivered pages and ignores unknown run ids", () => {
    const a = make();
    const id = a.begin(run());
    a.pageDelivered(id);
    a.pageDelivered(id);
    a.pageDelivered("nope");
    expect(a.listInFlight("t1", now)[0]?.pagesDeliveredThisRun).toBe(2);
  });

  it("end removes the run and is idempotent", () => {
    const a = make();
    const id = a.begin(run());
    a.end(id);
    a.end(id);
    expect(a.listInFlight("t1", now)).toEqual([]);
  });

  it("only returns the asked tenant's runs", () => {
    const a = make();
    a.begin(run({ tenantId: "t1" }));
    a.begin(run({ tenantId: "t2", containerKey: "B" }));
    expect(a.listInFlight("t2", now).map((e) => e.containerKey)).toEqual(["B"]);
    expect(a.listInFlight("t3", now)).toEqual([]);
  });

  it("tracks two concurrent runs separately, sorted by startedAt then instance then container", () => {
    const a = make();
    const first = a.begin(run({ containerKey: "B", startedAt: "2026-07-24T00:00:05.000Z" }));
    a.begin(run({ containerKey: "A" }));
    a.pageDelivered(first);
    const list = a.listInFlight("t1", new Date("2026-07-24T00:00:10.000Z"));
    expect(list.map((e) => [e.containerKey, e.pagesDeliveredThisRun])).toEqual([
      ["A", 0],
      ["B", 1],
    ]);
  });

  it("drops runs older than staleAfterMs on read", () => {
    const a = make(1000);
    a.begin(run());
    expect(a.listInFlight("t1", new Date("2026-07-24T00:00:01.000Z"))).toHaveLength(1);
    expect(a.listInFlight("t1", new Date("2026-07-24T00:00:01.001Z"))).toEqual([]);
  });

  it("measures staleness from the last delivered page, so a long but progressing sync stays listed", () => {
    let clockMs = Date.parse(T0);
    const a = make(1000, () => clockMs);
    const id = a.begin(run());
    clockMs = Date.parse(T0) + 1500;
    a.pageDelivered(id);
    expect(a.listInFlight("t1", new Date(Date.parse(T0) + 2000))).toHaveLength(1);
    expect(a.listInFlight("t1", new Date(Date.parse(T0) + 2501))).toEqual([]);
  });

  it("evicts the oldest entry past the 2000 cap", () => {
    const a = make();
    for (let i = 0; i < 2001; i++) a.begin(run({ containerKey: `c${i}` }));
    const keys = a.listInFlight("t1", now).map((e) => e.containerKey);
    expect(keys).toHaveLength(2000);
    expect(keys).not.toContain("c0");
  });
});

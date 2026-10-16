import { describe, expect, it } from "vitest";

import {
  createQueryOutcomeRecorder,
  recordClassifiedRoute,
  recordQueryArms,
  recordQueryDurations,
  recordRewriteYield,
} from "./search-query-duration-observability.js";

function fakeRecorder() {
  const calls: Array<{ value: number; attributes: Record<string, string> }> = [];
  return { calls, record: (value: number, attributes: Record<string, string>) => void calls.push({ value, attributes }) };
}

describe("recordQueryDurations", () => {
  it("keeps the legacy series' labels unchanged regardless of route", () => {
    for (const route of [undefined, "lookup", "complex"]) {
      const legacy = fakeRecorder();
      recordQueryDurations(
        { legacy, byRoute: fakeRecorder() },
        { durationMs: 12, hydeFallback: true, tenantId: "t1", route },
      );
      expect(legacy.calls).toEqual([{ value: 12, attributes: { hyde: "hyde_fallback", "knowhow.tenant_id": "t1" } }]);
    }
  });

  it("labels the legacy series raw when HyDE did not fall back", () => {
    const legacy = fakeRecorder();
    recordQueryDurations({ legacy, byRoute: fakeRecorder() }, { durationMs: 1, hydeFallback: false, tenantId: "t" });
    expect(legacy.calls[0]?.attributes.hyde).toBe("raw");
  });

  it("records the same duration on the route series, defaulting the route to off", () => {
    const byRoute = fakeRecorder();
    recordQueryDurations({ legacy: fakeRecorder(), byRoute }, { durationMs: 7, hydeFallback: false, tenantId: "t" });
    recordQueryDurations({ legacy: fakeRecorder(), byRoute }, { durationMs: 9, hydeFallback: false, tenantId: "t", route: "lookup" });
    expect(byRoute.calls).toEqual([
      { value: 7, attributes: { route: "off" } },
      { value: 9, attributes: { route: "lookup" } },
    ]);
  });
});

describe("recordQueryArms", () => {
  function setup() {
    const arms = fakeRecorder();
    const dropped = fakeRecorder();
    return { arms, dropped, instruments: { arms, dropped: { add: dropped.record } } };
  }

  it("records arms used with tenant-only attributes and no drop when all arms were used", () => {
    const { arms, dropped, instruments } = setup();
    recordQueryArms(instruments, { queryArms: 3, droppedEmbedArms: 0, droppedRetrievalArms: 0, tenantId: "t1" });
    expect(arms.calls).toEqual([{ value: 3, attributes: { "knowhow.tenant_id": "t1" } }]);
    expect(dropped.calls).toEqual([]);
  });

  it("counts dropped arms per reason, only when positive", () => {
    const { arms, dropped, instruments } = setup();
    recordQueryArms(instruments, { queryArms: 1, droppedEmbedArms: 1, droppedRetrievalArms: 2, tenantId: "t1" });
    expect(arms.calls[0]?.value).toBe(1);
    expect(dropped.calls).toEqual([
      { value: 1, attributes: { "knowhow.tenant_id": "t1", reason: "embed" } },
      { value: 2, attributes: { "knowhow.tenant_id": "t1", reason: "retrieval" } },
    ]);
  });

  it("treats missing drop counts as nothing dropped, and records nothing without queryArms", () => {
    const { arms, dropped, instruments } = setup();
    recordQueryArms(instruments, { queryArms: 2, tenantId: "t" });
    recordQueryArms(instruments, { tenantId: "t" });
    expect(arms.calls).toHaveLength(1);
    expect(dropped.calls).toEqual([]);
  });
});

describe("createQueryOutcomeRecorder", () => {
  it("registers search_route_query_duration_ms beside search_query_duration_ms and records into all instruments", () => {
    const records: Array<[string, number, Record<string, string>]> = [];
    const names: string[] = [];
    const rec = (n: string) => ({
      record: (v: number, a: Record<string, string>) => void records.push([n, v, a]),
      add: (v: number, a: Record<string, string>) => void records.push([n, v, a]),
    });
    const meter = {
      createHistogram: (n: string) => (names.push(n), rec(n)),
      createCounter: (n: string) => (names.push(n), rec(n)),
    };
    const record = createQueryOutcomeRecorder(meter);
    expect(names).toEqual([
      "search_query_duration_ms",
      "search_route_query_duration_ms",
      "search_query_arms",
      "search_query_arms_dropped_total",
      "search_rewrite_yield_total",
      "search_route_classified_total",
    ]);
    record({
      durationMs: 5,
      hydeFallback: false,
      tenantId: "t",
      route: "lookup",
      queryArms: 1,
      droppedRetrievalArms: 1,
      rewriteYield: "partial",
      classifiedRoute: "lookup",
      isFirstPage: true,
    });
    expect(records.map((r) => r[0])).toEqual([
      "search_query_duration_ms",
      "search_route_query_duration_ms",
      "search_query_arms",
      "search_query_arms_dropped_total",
      "search_rewrite_yield_total",
      "search_route_classified_total",
    ]);
    expect(records[1]).toEqual(["search_route_query_duration_ms", 5, { route: "lookup" }]);
  });
});

describe("recordRewriteYield / recordClassifiedRoute", () => {
  it("records yield with the result and tenant, and nothing when multi-query did not run", () => {
    const c = fakeRecorder();
    recordRewriteYield({ add: c.record }, { rewriteYield: "none", tenantId: "t" });
    recordRewriteYield({ add: c.record }, { tenantId: "t" });
    expect(c.calls).toEqual([{ value: 1, attributes: { result: "none", "knowhow.tenant_id": "t" } }]);
  });

  it("records the classified route, route-only attributes, and nothing without one", () => {
    const c = fakeRecorder();
    recordClassifiedRoute({ add: c.record }, { classifiedRoute: "complex" });
    recordClassifiedRoute({ add: c.record }, {});
    expect(c.calls).toEqual([{ value: 1, attributes: { route: "complex" } }]);
  });

  it("does not count the classified route on continuation pages", () => {
    const calls: string[] = [];
    const meter = {
      createHistogram: () => ({ record: () => undefined }),
      createCounter: (n: string) => ({ add: () => void calls.push(n) }),
    };
    createQueryOutcomeRecorder(meter)({ durationMs: 1, hydeFallback: false, tenantId: "t", classifiedRoute: "lookup", isFirstPage: false });
    expect(calls).toEqual([]);
  });
});

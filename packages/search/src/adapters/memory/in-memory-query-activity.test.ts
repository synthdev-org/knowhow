import { describe, expect, it } from "vitest";
import { InMemoryQueryActivity } from "./in-memory-query-activity.js";

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
function setup(maxTenants?: number) {
  let t = T0;
  const a = new InMemoryQueryActivity({ now: () => new Date(t) }, maxTenants);
  return { a, advance: (ms: number) => void (t += ms), now: () => new Date(t) };
}
const ok = (tenantId: string, durationMs = 20) => ({ tenantId, durationMs, failed: false });

describe("InMemoryQueryActivity", () => {
  it("returns zeros and null percentiles when empty", () => {
    const { a, now } = setup();
    expect(a.snapshot("t", now())).toEqual({ lastMinute: 0, lastHour: 0, errorsLastHour: 0, p50Ms: null, p95Ms: null });
  });

  it("lastMinute is the previous full minute; lastHour includes the current one", () => {
    const { a, advance, now } = setup();
    a.record(ok("t"));
    a.record(ok("t"));
    expect(a.snapshot("t", now())).toMatchObject({ lastMinute: 0, lastHour: 2 });
    advance(60_000);
    a.record(ok("t"));
    expect(a.snapshot("t", now())).toMatchObject({ lastMinute: 2, lastHour: 3 });
    advance(60_000);
    expect(a.snapshot("t", now())).toMatchObject({ lastMinute: 1, lastHour: 3 });
  });

  it("counts errors", () => {
    const { a, now } = setup();
    a.record({ tenantId: "t", durationMs: 1, failed: true });
    a.record(ok("t"));
    expect(a.snapshot("t", now()).errorsLastHour).toBe(1);
  });

  it("expires buckets after an hour and reuses ring slots without leaking old counts", () => {
    const { a, advance, now } = setup();
    a.record(ok("t"));
    advance(59 * 60_000);
    expect(a.snapshot("t", now()).lastHour).toBe(1);
    advance(60_000);
    expect(a.snapshot("t", now()).lastHour).toBe(0);
    a.record(ok("t")); // same ring slot as the first record
    expect(a.snapshot("t", now()).lastHour).toBe(1);
  });

  it("computes p50/p95 as histogram bucket upper bounds", () => {
    const { a, now } = setup();
    for (let i = 0; i < 90; i++) a.record(ok("t", 20)); // <=25
    for (let i = 0; i < 10; i++) a.record(ok("t", 800)); // <=1000
    expect(a.snapshot("t", now())).toMatchObject({ p50Ms: 25, p95Ms: 1000 });
  });

  it("caps overflow latencies at the largest finite bound", () => {
    const { a, now } = setup();
    a.record(ok("t", 60_000));
    expect(a.snapshot("t", now()).p95Ms).toBe(10000);
  });

  it("isolates tenants", () => {
    const { a, now } = setup();
    a.record(ok("a"));
    expect(a.snapshot("b", now()).lastHour).toBe(0);
    expect(a.snapshot("a", now()).lastHour).toBe(1);
  });

  it("evicts the least recently used tenant past the cap", () => {
    const { a, now } = setup(2);
    a.record(ok("a"));
    a.record(ok("b"));
    a.record(ok("a")); // a is now most recent
    a.record(ok("c")); // evicts b
    expect(a.snapshot("b", now()).lastHour).toBe(0);
    expect(a.snapshot("a", now()).lastHour).toBe(2);
    expect(a.snapshot("c", now()).lastHour).toBe(1);
  });
});

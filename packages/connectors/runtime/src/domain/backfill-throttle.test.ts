// Unit tests for InMemoryBackfillThrottle (docs/plans/plan-phase-3.md
// "Scheduler as a swappable adapter" — "the budget stays per-container even
// inside a source-level sweep: ... each contributing container's fetchAll
// draws on its own (tenant, instance, container) budget"). Pure in-memory
// state, no I/O — a unit test.

import { describe, expect, it } from "vitest";

import { InMemoryBackfillThrottle } from "./backfill-throttle.js";

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";

describe("InMemoryBackfillThrottle", () => {
  it("allows up to maxPagesPerHour pages, then denies the next one within the same hour", () => {
    const throttle = new InMemoryBackfillThrottle();
    const key = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "ARCH" };
    const now = new Date("2026-07-24T00:00:00.000Z");

    expect(throttle.tryConsumePage(key, 2, now)).toBe(true);
    expect(throttle.tryConsumePage(key, 2, now)).toBe(true);
    expect(throttle.tryConsumePage(key, 2, now)).toBe(false);
  });

  it("tracks two containers of the same (tenant, instance) independently — one exhausting its budget never affects the other", () => {
    const throttle = new InMemoryBackfillThrottle();
    const archKey = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "ARCH" };
    const pricingKey = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "PRICING" };
    const now = new Date("2026-07-24T00:00:00.000Z");

    // Exhaust ARCH's budget of 1 page/hour.
    expect(throttle.tryConsumePage(archKey, 1, now)).toBe(true);
    expect(throttle.tryConsumePage(archKey, 1, now)).toBe(false);

    // PRICING, a different container of the SAME instance, still has its
    // own full budget — no shared/aggregate bucket.
    expect(throttle.tryConsumePage(pricingKey, 1, now)).toBe(true);
    expect(throttle.tryConsumePage(pricingKey, 1, now)).toBe(false);
  });

  it("tracks two tenants independently even when connectorInstance and containerKey happen to match", () => {
    const throttle = new InMemoryBackfillThrottle();
    const keyA = { tenantId: TENANT_A, connectorInstance: "shared-instance", containerKey: "SPACE" };
    const keyB = { tenantId: TENANT_B, connectorInstance: "shared-instance", containerKey: "SPACE" };
    const now = new Date("2026-07-24T00:00:00.000Z");

    expect(throttle.tryConsumePage(keyA, 1, now)).toBe(true);
    expect(throttle.tryConsumePage(keyA, 1, now)).toBe(false);

    expect(throttle.tryConsumePage(keyB, 1, now)).toBe(true);
  });

  it("a denied attempt does not itself consume budget — the next allowed attempt still succeeds once the window rolls over", () => {
    const throttle = new InMemoryBackfillThrottle();
    const key = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "ARCH" };
    const t0 = new Date("2026-07-24T00:00:00.000Z");

    expect(throttle.tryConsumePage(key, 1, t0)).toBe(true);
    expect(throttle.tryConsumePage(key, 1, t0)).toBe(false); // denied, budget still just the one page
    expect(throttle.tryConsumePage(key, 1, t0)).toBe(false); // still denied — repeated denial doesn't compound

    // Just over an hour later, the earlier page has rolled out of the
    // window — one more page is allowed.
    const t1 = new Date(t0.getTime() + 60 * 60 * 1000 + 1);
    expect(throttle.tryConsumePage(key, 1, t1)).toBe(true);
    expect(throttle.tryConsumePage(key, 1, t1)).toBe(false);
  });

  it("still counts a page consumed 59 minutes ago against the budget — the window is a full hour, not a few milliseconds", () => {
    const throttle = new InMemoryBackfillThrottle();
    const key = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "ARCH" };
    const t0 = new Date("2026-07-24T00:00:00.000Z");

    expect(throttle.tryConsumePage(key, 1, t0)).toBe(true);

    // 59 minutes later is still inside a genuine one-hour window, so the
    // single-page budget is still exhausted.
    const fiftyNineMinutesLater = new Date(t0.getTime() + 59 * 60 * 1000);
    expect(throttle.tryConsumePage(key, 1, fiftyNineMinutesLater)).toBe(false);
  });

  it("treats a page timestamp exactly one hour old as still inside the window (inclusive lower bound)", () => {
    const throttle = new InMemoryBackfillThrottle();
    const key = { tenantId: TENANT_A, connectorInstance: "acme-confluence", containerKey: "ARCH" };
    const t0 = new Date("2026-07-24T00:00:00.000Z");

    expect(throttle.tryConsumePage(key, 1, t0)).toBe(true);

    // Exactly one hour later, the earlier timestamp equals windowStartMs —
    // the boundary is inclusive, so it still counts against the budget.
    const exactlyOneHourLater = new Date(t0.getTime() + 60 * 60 * 1000);
    expect(throttle.tryConsumePage(key, 1, exactlyOneHourLater)).toBe(false);

    // One millisecond past that, the earlier timestamp is now strictly
    // older than the window and finally rolls out.
    const oneHourAndOneMs = new Date(t0.getTime() + 60 * 60 * 1000 + 1);
    expect(throttle.tryConsumePage(key, 1, oneHourAndOneMs)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";

import { noopNotesMetrics } from "./notes-metrics.js";

describe("noopNotesMetrics", () => {
  it("accepts every callback without throwing or returning a value", () => {
    const m = noopNotesMetrics;
    const results = [
      m.accepted("private"), m.forgotten("unknown"), m.rejected("validation"), m.shared("share", "applied"), m.rateLimited("ip"), m.limitReached("tenant"), m.inboxBacklog(),
      m.secretRejected(), m.captureAccepted(), m.captureSettingFailed(), m.pushError(), m.disputesWritten(), m.anchoredWritten(), m.tenantSeen("t"),
      m.forgetAll("ok", "user"), m.expirySweepRun("ok"), m.expirySweepDuration(0.1), m.expired("org"),
      m.forgetAllRequested(1), m.forgetAllPendingDropped(1), m.ttlApplied("none"), m.ttlFallback("error"), m.expiryTick("ok"), m.expiryTickError("list"), m.expiryLastTick(1), m.expiryDeferred("batch_cap"), m.expiryError("push"),
    ];
    expect(results.every((r) => r === undefined)).toBe(true);
  });

  it("is complete: every callback of the interface has a noop, and only callbacks (a new metric cannot be forgotten)", () => {
    expect(Object.keys(noopNotesMetrics).sort()).toEqual(
      ["accepted", "anchoredWritten", "captureAccepted", "captureSettingFailed", "disputesWritten", "expired", "expiryDeferred", "expiryError", "expiryLastTick", "expirySweepDuration", "expirySweepRun", "expiryTick", "expiryTickError", "forgetAll", "forgetAllPendingDropped", "forgetAllRequested", "forgotten", "inboxBacklog", "limitReached", "pushError", "rateLimited", "rejected", "secretRejected", "shared", "tenantSeen", "ttlApplied", "ttlFallback"],
    );
    for (const fn of Object.values(noopNotesMetrics)) expect(typeof fn).toBe("function");
  });
});

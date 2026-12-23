import { describe, expect, it } from "vitest";

import { noopNotesMetrics } from "./notes-metrics.js";

describe("noopNotesMetrics", () => {
  it("accepts every callback without throwing or returning a value", () => {
    const m = noopNotesMetrics;
    const results = [
      m.accepted(), m.forgotten(), m.rejected("validation"), m.rateLimited("ip"), m.limitReached("tenant"), m.inboxBacklog(),
      m.secretRejected(), m.pushError(), m.disputesWritten(), m.anchoredWritten(), m.tenantSeen("t"),
    ];
    expect(results.every((r) => r === undefined)).toBe(true);
  });
});

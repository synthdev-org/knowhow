import { describe, expect, it } from "vitest";

import { ARM_CONCURRENCY, runArms } from "./arms.js";

describe("runArms", () => {
  it("never has more than ARM_CONCURRENCY arms in flight and preserves index order", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await runArms(4, async (i) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight--;
      return i;
    });
    expect(peak).toBeLessThanOrEqual(ARM_CONCURRENCY);
    expect(out.map((o) => (o.status === "fulfilled" ? o.value : -1))).toEqual([0, 1, 2, 3]);
  });

  it("settles a rejecting arm without disturbing siblings", async () => {
    const out = await runArms(3, async (i) => {
      if (i === 1) throw new Error("boom");
      return i;
    });
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

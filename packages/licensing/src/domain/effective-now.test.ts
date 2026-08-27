import { describe, expect, it } from "vitest";

import { effectiveNow } from "./effective-now.js";

describe("effectiveNow", () => {
  it("returns the system clock when it is ahead of the watermark", () => {
    const watermark = new Date("2026-08-01T00:00:00.000Z");
    const systemNow = new Date("2026-08-04T00:00:00.000Z");
    expect(effectiveNow(systemNow, watermark)).toEqual(systemNow);
  });

  it("returns the watermark when the system clock has been rolled back behind it", () => {
    const watermark = new Date("2026-08-04T00:00:00.000Z");
    const rolledBackSystemNow = new Date("2026-07-01T00:00:00.000Z");
    expect(effectiveNow(rolledBackSystemNow, watermark)).toEqual(watermark);
  });

  it("effective now never decreases across a simulated rollback sequence", () => {
    let watermark = new Date("2026-08-04T00:00:00.000Z");
    const readings = [new Date("2026-08-05T00:00:00.000Z"), new Date("2026-06-01T00:00:00.000Z"), new Date("2026-08-06T00:00:00.000Z")];
    let previous = watermark;
    for (const reading of readings) {
      const next = effectiveNow(reading, watermark);
      expect(next.getTime()).toBeGreaterThanOrEqual(previous.getTime());
      watermark = next;
      previous = next;
    }
  });

  it("returns either value when they are equal (boundary)", () => {
    const t = new Date("2026-08-04T00:00:00.000Z");
    expect(effectiveNow(t, t)).toEqual(t);
  });
});

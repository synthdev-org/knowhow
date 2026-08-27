// Unit tests for SingleFlightGuard (rule-testing rule 1). Pure in-memory
// state, no I/O — a unit test.

import { describe, expect, it } from "vitest";

import { SingleFlightGuard } from "./single-flight-guard.js";

describe("SingleFlightGuard", () => {
  it("claims a free key and denies a second concurrent claim for the same key", () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-07-24T00:00:00.000Z");

    expect(guard.tryClaim("k1", now)).toBe(true);
    expect(guard.tryClaim("k1", now)).toBe(false);
  });

  it("tracks two keys independently — claiming one never affects the other", () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-07-24T00:00:00.000Z");

    expect(guard.tryClaim("k1", now)).toBe(true);
    expect(guard.tryClaim("k2", now)).toBe(true);
  });

  it("allows a new claim once the key has been released", () => {
    const guard = new SingleFlightGuard();
    const now = new Date("2026-07-24T00:00:00.000Z");

    expect(guard.tryClaim("k1", now)).toBe(true);
    guard.release("k1");
    expect(guard.tryClaim("k1", now)).toBe(true);
  });

  it("denies a claim still within the stale deadline", () => {
    const guard = new SingleFlightGuard({ staleAfterMs: 60_000 });
    const claimedAt = new Date("2026-07-24T00:00:00.000Z");
    const stillHeld = new Date("2026-07-24T00:00:59.000Z");

    expect(guard.tryClaim("k1", claimedAt)).toBe(true);
    expect(guard.tryClaim("k1", stillHeld)).toBe(false);
  });

  it("lets a fresh claim through once a prior claim is older than the stale deadline, without requiring release()", () => {
    const guard = new SingleFlightGuard({ staleAfterMs: 60_000 });
    const claimedAt = new Date("2026-07-24T00:00:00.000Z");
    const afterDeadline = new Date("2026-07-24T00:01:01.000Z");

    expect(guard.tryClaim("k1", claimedAt)).toBe(true);
    expect(guard.tryClaim("k1", afterDeadline)).toBe(true);
  });
});

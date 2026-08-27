// Unit test for deriveConnectorStatus (rule-testing rule 1). Covers Decision
// 5's exact predicate precedence — quarantined/recent_error take priority
// over never_synced, per this file's own header comment — and every
// individual branch.

import { describe, expect, it } from "vitest";

import { deriveConnectorStatus } from "./connector-health-status.js";

const BASE = {
  cursor: "some-cursor",
  lastIncrementalAt: "2026-08-01T00:00:00.000Z",
  lastSweepAt: null,
  quarantined: false,
  lastError: null,
};

describe("deriveConnectorStatus", () => {
  it("maps a container with cursor IS NULL and no timestamps to never_synced, not needs-attention", () => {
    expect(
      deriveConnectorStatus({
        cursor: null,
        lastIncrementalAt: null,
        lastSweepAt: null,
        quarantined: false,
        lastError: null,
      }),
    ).toBe("never_synced");
  });

  it("maps to recent_error, not never_synced, when lastError is set on a row with no cursor/timestamps", () => {
    // A first-ever sync attempt can fail (setting lastError) before any
    // cursor/timestamp is ever persisted — recent_error must win so the
    // failure isn't hidden behind a neutral never_synced badge.
    expect(
      deriveConnectorStatus({
        cursor: null,
        lastIncrementalAt: null,
        lastSweepAt: null,
        quarantined: false,
        lastError: "connection refused",
      }),
    ).toBe("recent_error");
  });

  it("maps to quarantined, not never_synced, when a container is quarantined before its first sync ever completes", () => {
    // retry-policy.ts's decideOutcomeForError quarantines unconditionally on
    // an auth/permanent error kind, even on a container's very first sync
    // attempt, before cursor/lastIncrementalAt/lastSweepAt are ever set.
    expect(
      deriveConnectorStatus({
        cursor: null,
        lastIncrementalAt: null,
        lastSweepAt: null,
        quarantined: true,
        lastError: "401 unauthorized",
      }),
    ).toBe("quarantined");
  });

  it("maps a healthy container (no error, not quarantined, has synced) to healthy", () => {
    expect(deriveConnectorStatus(BASE)).toBe("healthy");
  });

  it("maps a container with a non-null lastError but not quarantined to recent_error", () => {
    expect(deriveConnectorStatus({ ...BASE, lastError: "429 rate limited" })).toBe("recent_error");
  });

  it("maps a quarantined container to quarantined, even without a lastError", () => {
    expect(deriveConnectorStatus({ ...BASE, quarantined: true, lastError: null })).toBe("quarantined");
  });

  it("prioritizes quarantined over recent_error when both are true", () => {
    expect(deriveConnectorStatus({ ...BASE, quarantined: true, lastError: "still broken" })).toBe("quarantined");
  });

  it("treats a container with a cursor but no incremental/sweep timestamps as having synced (lastSweepAt alone is enough)", () => {
    expect(
      deriveConnectorStatus({
        cursor: null,
        lastIncrementalAt: null,
        lastSweepAt: "2026-08-01T00:00:00.000Z",
        quarantined: false,
        lastError: null,
      }),
    ).toBe("healthy");
  });
});

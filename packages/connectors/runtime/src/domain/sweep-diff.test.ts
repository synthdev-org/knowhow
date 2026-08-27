// Unit tests for sweep-diff.ts (docs/plans/plan-phase-3.md "Sweep-diff
// deletion"; the phase brief's testing requirement: "various live-set/
// indexed-set combinations; at least one case per contributor-outcome
// combination proving the skip guard suppresses ALL deletes when ANY
// contributor is non-ok").

import { describe, expect, it } from "vitest";

import {
  canProceedWithSweepDeletes,
  type ContainerFetchOutcome,
  diffSweepDeletes,
  planSweepDeletes,
} from "./sweep-diff.js";

describe("diffSweepDeletes", () => {
  it("returns indexed ids no longer present in the live set", () => {
    expect(diffSweepDeletes(["a", "b"], ["a", "b", "c"])).toEqual(["c"]);
  });

  it("returns nothing when every indexed id is still live", () => {
    expect(diffSweepDeletes(["a", "b", "c"], ["a", "b"])).toEqual([]);
  });

  it("returns every indexed id when the live set is empty", () => {
    expect(diffSweepDeletes([], ["a", "b"])).toEqual(["a", "b"]);
  });

  it("returns nothing when the indexed set is empty", () => {
    expect(diffSweepDeletes(["a", "b"], [])).toEqual([]);
  });
});

describe("canProceedWithSweepDeletes", () => {
  it("allows deletes when every contributing container is 'ok'", () => {
    expect(canProceedWithSweepDeletes(["ok", "ok", "ok"])).toBe(true);
  });

  it("is vacuously true for an empty contributor list", () => {
    expect(canProceedWithSweepDeletes([])).toBe(true);
  });

  const nonOkCombos: Array<{ name: string; outcomes: ContainerFetchOutcome[] }> = [
    { name: "a single quarantined contributor among otherwise-ok ones", outcomes: ["ok", "quarantined", "ok"] },
    { name: "a single errored contributor among otherwise-ok ones", outcomes: ["ok", "ok", "errored"] },
    { name: "a single deferred contributor among otherwise-ok ones", outcomes: ["ok", "ok", "deferred"] },
    { name: "every contributor quarantined", outcomes: ["quarantined", "quarantined"] },
    { name: "every contributor deferred", outcomes: ["deferred", "deferred"] },
    { name: "a mix of quarantined and errored contributors", outcomes: ["quarantined", "errored"] },
    { name: "a mix of quarantined, errored, and deferred contributors", outcomes: ["quarantined", "errored", "deferred"] },
  ];

  it.each(nonOkCombos)("suppresses deletes given $name", ({ outcomes }) => {
    expect(canProceedWithSweepDeletes(outcomes)).toBe(false);
  });
});

describe("planSweepDeletes", () => {
  it("diffs and allows deletes when every contributor is ok", () => {
    const plan = planSweepDeletes(["a"], ["a", "b"], ["ok", "ok"]);

    expect(plan).toEqual({ toDelete: ["b"], skipped: false });
  });

  it("suppresses ALL deletes for the whole source when any single contributor is quarantined", () => {
    const plan = planSweepDeletes(["a"], ["a", "b", "c"], ["ok", "quarantined"]);

    expect(plan.skipped).toBe(true);
    expect(plan.toDelete).toEqual([]);
  });

  it("suppresses ALL deletes for the whole source when any single contributor errored", () => {
    const plan = planSweepDeletes(["a"], ["a", "b", "c"], ["errored", "ok", "ok"]);

    expect(plan.skipped).toBe(true);
    expect(plan.toDelete).toEqual([]);
  });

  it("suppresses ALL deletes for the whole source when any single contributor is deferred (backoff-pending, never attempted)", () => {
    const plan = planSweepDeletes(["a"], ["a", "b", "c"], ["deferred", "ok", "ok"]);

    expect(plan.skipped).toBe(true);
    expect(plan.toDelete).toEqual([]);
  });

  it("never issues a partial delete list based on partial knowledge — skip suppresses the entire phase, not just the unknown ids", () => {
    // Even though "a" and "b" are known-live and only "c"'s contributing
    // container is broken, the guard is evaluated over the WHOLE union —
    // nothing is deleted this cycle, not just the ids the broken container
    // might have owned.
    const plan = planSweepDeletes(["a", "b"], ["a", "b", "c", "d"], ["ok", "errored"]);

    expect(plan.toDelete).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";

import {
  baseScoreFromCosineDistance,
  decodeListCursor,
  encodeListCursor,
  filterEntitiesBySensitivity,
  isSensitivityWithinAccess,
  isWithinRecurringWindow,
  isWithinTemporalWindow,
  paginateRows,
  passesEntitySensitivity,
  qualifiesForStrictScope,
  readSummary,
  selectSupportedSourceTypes,
  sensitivityRank,
} from "./index-query-filters.js";
import type { ResolvedEntity, Sensitivity } from "./dtos.js";
import { RECURRING_WINDOW_FIXTURES } from "./recurring-window-fixtures.js";

const LEVELS: Sensitivity[] = ["public", "internal", "restricted", "confidential"];

describe("sensitivityRank", () => {
  it("orders public < internal < restricted < confidential", () => {
    expect(LEVELS.map(sensitivityRank)).toEqual([0, 1, 2, 3]);
  });
});

describe("isSensitivityWithinAccess — narrow-only hard filter", () => {
  it("allows a row exactly as sensitive as the caller's access level", () => {
    for (const level of LEVELS) {
      expect(isSensitivityWithinAccess(level, level)).toBe(true);
    }
  });

  it("allows a row LESS sensitive than the caller's access level (widening the caller's view is fine)", () => {
    expect(isSensitivityWithinAccess("public", "confidential")).toBe(true);
    expect(isSensitivityWithinAccess("internal", "restricted")).toBe(true);
  });

  it("blocks a row MORE sensitive than the caller's access level — never widens", () => {
    expect(isSensitivityWithinAccess("confidential", "public")).toBe(false);
    expect(isSensitivityWithinAccess("restricted", "internal")).toBe(false);
  });
});

// docs/plans/plan-code-ast-analysis.md Phase 3, "Entity sensitivity
// enforcement" — the query-independent half of the fix: given a fake
// ResolvedEntity array with varying metadata.sourceSensitivity values, the
// JS-side filter keeps/drops correctly per accessLevel. The real Postgres
// write->read round-trip lives in pg-index-query.integration.test.ts.
function entityWithSensitivity(id: string, sourceSensitivity?: Sensitivity): ResolvedEntity {
  return {
    id,
    name: `entity-${id}`,
    type: "symbol",
    metadata: sourceSensitivity === undefined ? {} : { sourceSensitivity },
  };
}

describe("passesEntitySensitivity — direct-entity-ref sensitivity hard filter", () => {
  it("allows an entity whose metadata.sourceSensitivity is exactly the caller's access level", () => {
    for (const level of LEVELS) {
      expect(passesEntitySensitivity(entityWithSensitivity("e1", level), level)).toBe(true);
    }
  });

  it("allows an entity LESS sensitive than the caller's access level", () => {
    expect(passesEntitySensitivity(entityWithSensitivity("e1", "public"), "confidential")).toBe(true);
    expect(passesEntitySensitivity(entityWithSensitivity("e1", "internal"), "restricted")).toBe(true);
  });

  it("blocks an entity MORE sensitive than the caller's access level", () => {
    expect(passesEntitySensitivity(entityWithSensitivity("e1", "confidential"), "public")).toBe(false);
    expect(passesEntitySensitivity(entityWithSensitivity("e1", "restricted"), "internal")).toBe(false);
  });

  it("NEVER filters an entity with no sourceSensitivity key — backward-compatible by construction, for every access level", () => {
    for (const level of LEVELS) {
      expect(passesEntitySensitivity(entityWithSensitivity("e1", undefined), level)).toBe(true);
    }
  });
});

describe("filterEntitiesBySensitivity — applied across a whole resolveEntity result array", () => {
  it("keeps entities within access, drops entities more sensitive than access, keeps entities with no sourceSensitivity", () => {
    const entities: ResolvedEntity[] = [
      entityWithSensitivity("public-entity", "public"),
      entityWithSensitivity("restricted-entity", "restricted"),
      entityWithSensitivity("confidential-entity", "confidential"),
      entityWithSensitivity("legacy-entity", undefined),
    ];

    const result = filterEntitiesBySensitivity(entities, "internal");

    expect(result.map((e) => e.id)).toEqual(["public-entity", "legacy-entity"]);
  });

  it("returns every entity unchanged when accessLevel is confidential (the widest level)", () => {
    const entities: ResolvedEntity[] = [
      entityWithSensitivity("e1", "public"),
      entityWithSensitivity("e2", "restricted"),
      entityWithSensitivity("e3", "confidential"),
    ];

    expect(filterEntitiesBySensitivity(entities, "confidential")).toEqual(entities);
  });

  it("returns an empty array for an empty input", () => {
    expect(filterEntitiesBySensitivity([], "confidential")).toEqual([]);
  });
});

describe("isWithinTemporalWindow", () => {
  const ASOF = "2026-06-01T00:00:00Z";

  it("is within an unbounded window (both null)", () => {
    expect(isWithinTemporalWindow(ASOF, null, null, false)).toBe(true);
  });

  it("excludes a fact whose effectiveFrom is after asOf", () => {
    expect(isWithinTemporalWindow(ASOF, "2999-01-01T00:00:00Z", null, false)).toBe(false);
  });

  it("excludes a fact whose effectiveUntil is before asOf", () => {
    expect(isWithinTemporalWindow(ASOF, null, "2020-01-01T00:00:00Z", false)).toBe(false);
  });

  it("includes a fact whose window straddles asOf", () => {
    expect(isWithinTemporalWindow(ASOF, "2020-01-01T00:00:00Z", "2999-01-01T00:00:00Z", false)).toBe(true);
  });

  it("includeExpired overrides the window check entirely, even for a far-future effectiveFrom", () => {
    expect(isWithinTemporalWindow(ASOF, "2999-01-01T00:00:00Z", "2020-01-01T00:00:00Z", true)).toBe(true);
  });

  it("null recurrence delegates to plain fixed-window semantics unchanged (flag-off / non-recurring)", () => {
    expect(isWithinTemporalWindow(ASOF, "2020-01-01T00:00:00Z", "2999-01-01T00:00:00Z", false, null)).toBe(true);
    expect(isWithinTemporalWindow(ASOF, "2999-01-01T00:00:00Z", null, false, null)).toBe(false);
  });
});

// Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md;
// Assumption A7): the JS/SQL parity integration suite
// (pg-index-query.integration.test.ts) drives the SAME fixture list.
describe("isWithinRecurringWindow — Decision D1 (shared fixture table, Assumption A7)", () => {
  it.each(RECURRING_WINDOW_FIXTURES.map((f) => [f.label, f] as const))("%s", (_label, fixture) => {
    expect(isWithinRecurringWindow(fixture.asOf, fixture.effectiveFrom, fixture.effectiveUntil)).toBe(
      fixture.expected,
    );
  });
});

describe("isWithinTemporalWindow — recurrence delegation (Decision D1)", () => {
  const DEC_ANCHOR_FROM = "2026-12-01T00:00:00Z";
  const DEC_ANCHOR_UNTIL = "2026-12-26T00:00:00Z";

  it("excludes an out-of-season recurring fact at July asOf, in ANY year", () => {
    expect(isWithinTemporalWindow("2030-07-15T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, "annual")).toBe(
      false,
    );
    expect(isWithinTemporalWindow("2040-07-15T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, "annual")).toBe(
      false,
    );
  });

  it("includes an in-season recurring fact at December asOf, in ANY year", () => {
    expect(isWithinTemporalWindow("2030-12-10T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, "annual")).toBe(
      true,
    );
    expect(isWithinTemporalWindow("2099-12-10T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, "annual")).toBe(
      true,
    );
  });

  it("is reachable out of season via includeExpired (full bypass, unchanged semantics)", () => {
    expect(
      isWithinTemporalWindow("2030-07-15T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, true, "annual"),
    ).toBe(true);
  });

  it("is reachable out of season via includePastExpired (A8.1 — recurring 'past-expired' is simply out-of-season)", () => {
    expect(
      isWithinTemporalWindow("2030-07-15T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, "annual", true),
    ).toBe(true);
  });

  it("flag-off fallback: passing recurrence=null reproduces pre-D1 fixed-window behavior even though the anchor 'would' match in-season", () => {
    // The caller (adapter) is responsible for nulling `recurrence` when
    // INDEXING_RECURRING_WINDOWS is off (A9) — this function itself takes no
    // flag. Simulated here by passing `null` directly: the anchor dates are
    // treated as a plain one-time window, so December 2026 itself is in
    // range, but December of any OTHER year is excluded (pre-D1 behavior:
    // "out-of-season AND out-of-year excluded").
    expect(isWithinTemporalWindow("2026-12-10T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, null)).toBe(
      true,
    );
    expect(isWithinTemporalWindow("2030-12-10T00:00:00Z", DEC_ANCHOR_FROM, DEC_ANCHOR_UNTIL, false, null)).toBe(
      false,
    );
  });

  it("does not delegate to the recurring check when either anchor bound is null, even if recurrence is 'annual' — falls back to the plain fixed-window check instead (defensive; the DB CHECK is what actually forecloses this combination at write time)", () => {
    // effectiveFrom null, only effectiveUntil set: plain-window rule excludes
    // once asOf passes effectiveUntil — the recurring in-season/out-of-season
    // reading never applies since one bound is missing.
    expect(isWithinTemporalWindow("2030-07-15T00:00:00Z", null, DEC_ANCHOR_UNTIL, false, "annual")).toBe(false);
    // effectiveUntil null, only effectiveFrom set: plain-window rule has no
    // upper bound to exclude on, so any asOf on/after effectiveFrom is "in".
    expect(isWithinTemporalWindow("2030-01-01T00:00:00Z", DEC_ANCHOR_FROM, null, false, "annual")).toBe(true);
  });
});

describe("isWithinTemporalWindow — past-only widening bound (Assumption A8.1)", () => {
  it("includePastExpired admits a fact whose plain window already ended", () => {
    expect(isWithinTemporalWindow("2030-06-01T00:00:00Z", null, "2020-01-01T00:00:00Z", false, null, true)).toBe(
      true,
    );
  });

  it("includePastExpired NEVER admits a fact that isn't yet effective (the bound includeExpired alone can bypass)", () => {
    expect(isWithinTemporalWindow("2020-01-01T00:00:00Z", "2999-01-01T00:00:00Z", null, false, null, true)).toBe(
      false,
    );
  });
});

describe("selectSupportedSourceTypes", () => {
  it("keeps only the requested types this phase's schema backs", () => {
    expect(selectSupportedSourceTypes(["chunk", "proposition"], ["chunk"])).toEqual(["chunk"]);
  });

  it("returns empty (not an error) when nothing requested is backed yet", () => {
    expect(selectSupportedSourceTypes(["proposition", "summary", "community"], ["chunk"])).toEqual([]);
  });

  it("preserves the requested order and drops duplicated non-matches independently", () => {
    expect(selectSupportedSourceTypes(["summary", "chunk", "community"], ["chunk"])).toEqual(["chunk"]);
  });
});

describe("baseScoreFromCosineDistance — monotonicity property", () => {
  it("is monotonically decreasing as cosine distance increases", () => {
    const distances = [0, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2];
    const scores = distances.map(baseScoreFromCosineDistance);

    for (let i = 1; i < scores.length; i++) {
      expect(scores[i]).toBeLessThan(scores[i - 1]!);
    }
  });

  it("scores the minimum possible distance (0 — identical vectors) at the maximum possible score", () => {
    expect(baseScoreFromCosineDistance(0)).toBe(1);
  });
});

describe("readSummary", () => {
  it("returns the summary string when present", () => {
    expect(readSummary({ summary: "a summary" })).toBe("a summary");
  });

  it("returns null when metadata is null", () => {
    expect(readSummary(null)).toBeNull();
  });

  it("returns null when metadata has no summary key", () => {
    expect(readSummary({})).toBeNull();
  });

  it("returns null when summary is present but not a string", () => {
    expect(readSummary({ summary: 123 })).toBeNull();
    expect(readSummary({ summary: null })).toBeNull();
    expect(readSummary({ summary: { nested: true } })).toBeNull();
  });
});

describe("encodeListCursor / decodeListCursor — inventory arm's opaque keyset cursor", () => {
  it("round-trips an id through encode then decode", () => {
    const id = "11111111-1111-1111-1111-111111111111";
    expect(decodeListCursor(encodeListCursor(id))).toBe(id);
  });

  it("encodes to a non-plaintext (base64) string — opaque per Page<T>'s contract", () => {
    const id = "22222222-2222-2222-2222-222222222222";
    expect(encodeListCursor(id)).not.toBe(id);
  });
});

describe("paginateRows — inventory arm's keyset pagination trick", () => {
  interface FakeRow {
    id: string;
    value: string;
  }

  const rows: FakeRow[] = [
    { id: "a", value: "A" },
    { id: "b", value: "B" },
    { id: "c", value: "C" },
  ];

  it("returns every row and no nextCursor when the overfetched set is within the limit", () => {
    const page = paginateRows(rows, 3, (r) => r.value);
    expect(page).toEqual({ items: ["A", "B", "C"] });
    expect(page.nextCursor).toBeUndefined();
  });

  it("trims to `limit` and mints nextCursor from the last KEPT row's id when there's an extra overfetched row", () => {
    const page = paginateRows(rows, 2, (r) => r.value);
    expect(page.items).toEqual(["A", "B"]);
    expect(page.nextCursor).toBe(encodeListCursor("b"));
  });

  it("returns an empty page with no nextCursor for an empty input", () => {
    const page = paginateRows([], 10, (r: FakeRow) => r.value);
    expect(page).toEqual({ items: [] });
  });

  it("maps every row through mapRow, not just the ids", () => {
    const page = paginateRows(rows, 10, (r) => ({ id: r.id, upper: r.value.toUpperCase() }));
    expect(page.items).toEqual([
      { id: "a", upper: "A" },
      { id: "b", upper: "B" },
      { id: "c", upper: "C" },
    ]);
  });
});

describe("qualifiesForStrictScope (plan-rag-gaps-2026-12.md Phase 2, INV-S5)", () => {
  const caller = ["project:a", "group:g", "note:r", "note:_"];
  it.each([
    [null, true, "untagged (no fact_context row)"],
    [[], true, "untagged (empty scopes)"],
    [["global"], true, "global"],
    [["project:a"], true, "caller-held project"],
    [["project:b"], false, "foreign project"],
    [["group:g"], true, "caller-held group"],
    [["group:h"], false, "group the caller does not hold"],
    [["project:b", "project:a"], true, "any caller-held project suffices"],
    [["env:prod"], false, "unknown tag kinds do not qualify"],
    [["env:prod", "project:a"], true, "mixed with a held project"],
    [["note:r"], true, "same-repo note"],
    [["note:s"], false, "other-repo note"],
    [["note:_"], false, "the reserved note tag never matches, even when the caller carries it"],
    [["note:s", "project:a"], false, "a note never falls through to project tiers"],
    [["note:s", "global"], false, "a note never falls through to global"],
    [["note:r", "project:b"], true, "held note wins"],
  ] as const)("%j -> %s (%s)", (hit, expected, _why) => {
    expect(qualifiesForStrictScope(hit as string[] | null, caller)).toBe(expected);
  });
});

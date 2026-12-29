import { describe, expect, it } from "vitest";

import { viewerFilterSql, viewerGroupsParam } from "./viewer-filter.js";

const G1 = "11111111-1111-1111-1111-111111111111";
const G2 = "22222222-2222-2222-2222-222222222222";

describe("viewerGroupsParam (plan-memory-groups.md D1)", () => {
  it("no viewer means no groups, whatever the caller passed (a forged set never widens)", () => {
    expect(viewerGroupsParam(null, [G1, G2])).toEqual([]);
  });

  it("sorts, deduplicates and lower-cases the set", () => {
    expect(viewerGroupsParam("user:a", [G2, G1.toUpperCase(), G2])).toEqual([G1, G2]);
  });

  it.each([["not-a-uuid"], [""], [`${G1}'; DROP TABLE documents; --`], [`${G1} `], ["{" + G1 + "}"]])("drops the malformed id %j instead of casting it", (bad) => {
    expect(viewerGroupsParam("user:a", [bad, G1])).toEqual([G1]);
  });

  it("an empty set stays empty", () => {
    expect(viewerGroupsParam("user:a", [])).toEqual([]);
  });
});

describe("viewerFilterSql group arm", () => {
  const sql = viewerFilterSql("d", "$13", "$14");
  it("the group arm needs BOTH visibility = 'group' AND membership of the bound set", () => {
    expect(sql).toContain("(d.visibility = 'group' AND d.group_id = ANY($14::uuid[]))");
  });
  it("never widens on a missing value: no IS NULL / COALESCE / IS NOT DISTINCT FROM on a viewer column line", () => {
    for (const line of sql.split("\n").filter((l) => /owner_subject|\.visibility|group_id/.test(l))) expect(line).not.toMatch(/IS\s+(NOT\s+)?NULL|COALESCE|IS NOT DISTINCT FROM/i);
  });
});

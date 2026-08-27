import { describe, expect, it } from "vitest";

import type { EntityDescriptor } from "./community-store.js";
import { describeEntity, memberSummariesForLevel, type PersistedCommunityRecord } from "./community-assembly.js";

describe("describeEntity", () => {
  it("formats an entity as '<name> (<type>)'", () => {
    expect(describeEntity({ id: "e1", type: "service", name: "billing-api" })).toBe("billing-api (service)");
  });
});

describe("memberSummariesForLevel — level 0", () => {
  const entities = new Map<string, EntityDescriptor>([
    ["e1", { id: "e1", type: "service", name: "billing-api" }],
    ["e2", { id: "e2", type: "person", name: "Ada" }],
  ]);

  it("describes every member entity, in the given entityIds order", () => {
    const result = memberSummariesForLevel(0, ["e1", "e2"], entities, []);
    expect(result).toEqual(["billing-api (service)", "Ada (person)"]);
  });

  it("skips an id with no matching entity rather than throwing", () => {
    const result = memberSummariesForLevel(0, ["e1", "missing"], entities, []);
    expect(result).toEqual(["billing-api (service)"]);
  });

  it("returns [] for an empty entityIds list", () => {
    expect(memberSummariesForLevel(0, [], entities, [])).toEqual([]);
  });

  it("ignores priorLevelRecords entirely at level 0", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [{ entityIds: ["e1"], content: "should be ignored" }];
    const result = memberSummariesForLevel(0, ["e1"], entities, priorLevelRecords);
    expect(result).toEqual(["billing-api (service)"]);
  });
});

describe("memberSummariesForLevel — level 1+", () => {
  it("returns the content of every prior-level record whose entityIds is a subset of this community's", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [
      { entityIds: ["e1", "e2"], content: "child community A" },
      { entityIds: ["e3"], content: "child community B" },
      { entityIds: ["e4"], content: "unrelated community" },
    ];

    const result = memberSummariesForLevel(1, ["e1", "e2", "e3"], new Map(), priorLevelRecords);

    expect(result).toEqual(["child community A", "child community B"]);
  });

  it("returns [] when no prior-level record's entityIds is a subset", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [{ entityIds: ["e9"], content: "unrelated" }];
    const result = memberSummariesForLevel(1, ["e1", "e2"], new Map(), priorLevelRecords);
    expect(result).toEqual([]);
  });

  it("excludes a prior-level record with an empty entityIds list, never treating it as a vacuous subset", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [{ entityIds: [], content: "degenerate" }];
    const result = memberSummariesForLevel(1, ["e1"], new Map(), priorLevelRecords);
    expect(result).toEqual([]);
  });

  it("excludes a prior-level record that only PARTIALLY overlaps this community's entityIds", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [{ entityIds: ["e1", "e9"], content: "partial overlap" }];
    const result = memberSummariesForLevel(1, ["e1", "e2"], new Map(), priorLevelRecords);
    expect(result).toEqual([]);
  });

  it("works at level 2+ the same way as level 1 (any level >= 1 uses the subset rule)", () => {
    const priorLevelRecords: PersistedCommunityRecord[] = [{ entityIds: ["e1"], content: "level-1 community" }];
    const result = memberSummariesForLevel(2, ["e1", "e2"], new Map(), priorLevelRecords);
    expect(result).toEqual(["level-1 community"]);
  });
});

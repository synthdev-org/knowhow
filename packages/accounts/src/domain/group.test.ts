import { describe, expect, it } from "vitest";

import { ValidationError } from "./errors.js";
import { DEFAULT_MAX_GROUPS_PER_MEMBER, HARD_MAX_GROUPS_PER_MEMBER, MAX_GROUP_NAME_LENGTH, normalizeGroupName, resolveMaxGroupsPerMember } from "./group.js";

describe("normalizeGroupName", () => {
  it("trims surrounding whitespace", () => {
    expect(normalizeGroupName("  platform-infra  ")).toBe("platform-infra");
  });

  it("accepts exactly the maximum length and refuses one more", () => {
    expect(normalizeGroupName("a".repeat(MAX_GROUP_NAME_LENGTH))).toHaveLength(MAX_GROUP_NAME_LENGTH);
    expect(() => normalizeGroupName("a".repeat(MAX_GROUP_NAME_LENGTH + 1))).toThrow(ValidationError);
  });

  it.each(["", "   ", "a\nb", "tab\there", "nul\u0000", "del\u007f"])("refuses %j", (raw) => {
    expect(() => normalizeGroupName(raw)).toThrow(ValidationError);
  });

  it.each([undefined, null, 5, {}])("refuses a non-string %j with field name", (raw) => {
    expect(() => normalizeGroupName(raw)).toThrow(expect.objectContaining({ field: "name" }));
  });
});

describe("resolveMaxGroupsPerMember", () => {
  it("defaults to 50 when unset or invalid", () => {
    expect(resolveMaxGroupsPerMember(undefined)).toBe(DEFAULT_MAX_GROUPS_PER_MEMBER);
    expect(resolveMaxGroupsPerMember(0)).toBe(DEFAULT_MAX_GROUPS_PER_MEMBER);
    expect(resolveMaxGroupsPerMember(1.5)).toBe(DEFAULT_MAX_GROUPS_PER_MEMBER);
    expect(resolveMaxGroupsPerMember(Number.NaN)).toBe(DEFAULT_MAX_GROUPS_PER_MEMBER);
  });

  it("clamps to the hard maximum of 200", () => {
    expect(resolveMaxGroupsPerMember(10)).toBe(10);
    expect(resolveMaxGroupsPerMember(200)).toBe(200);
    expect(resolveMaxGroupsPerMember(5000)).toBe(HARD_MAX_GROUPS_PER_MEMBER);
  });
});

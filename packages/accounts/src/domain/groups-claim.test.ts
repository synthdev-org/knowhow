import { describe, expect, it } from "vitest";

import { isValidGroupsClaim } from "./groups-claim.js";

// Keep equal to the enterprise plugin's src/sso/groups-claim.test.ts table.
describe("isValidGroupsClaim", () => {
  it.each(["groups", "roles.v2", "https://x/groups", "urn:a:b", "a-b_c", "a", "x".repeat(64)])("accepts %j", (v) => {
    expect(isValidGroupsClaim(v)).toBe(true);
  });

  it.each(["", "x".repeat(65), "has space", "tab\there", "new\nline", 'quo"te', "it's", "gr\u00f6ups", "\u7ec4", "a@b", "groups "])("rejects %j", (v) => {
    expect(isValidGroupsClaim(v)).toBe(false);
  });
});

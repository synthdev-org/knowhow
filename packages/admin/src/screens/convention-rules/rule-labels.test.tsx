import { describe, expect, it } from "vitest";

import { firstWords, formatLocation, hasNonAscii, isConfigClass } from "./rule-labels";

describe("rule-labels", () => {
  it.each([
    ["eslint", true],
    ["ci", true],
    ["agent-doc", false],
    ["contributor-doc", false],
    ["adr", false],
    ["unknown-class", false],
  ])("isConfigClass(%s) = %s (bulk approval is config-only)", (c, expected) => expect(isConfigClass(c)).toBe(expected));

  it("formats locations and words", () => {
    expect(formatLocation({ path: "a.md", startLine: 3, endLine: 3 })).toBe("a.md:L3");
    expect(formatLocation({ path: "a.md", startLine: 3, endLine: 5 })).toBe("a.md:L3-5");
    expect(firstWords("one two three four five six seven")).toBe("one two three four five six");
    expect(hasNonAscii("caf\u00e9")).toBe(true);
    expect(hasNonAscii("cafe")).toBe(false);
  });
});

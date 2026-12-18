import { describe, expect, it } from "vitest";

import { branchNameProblem } from "./branch-name.js";

describe("branchNameProblem", () => {
  it.each(["main", "feature/login", "release-1.2", "a", "user/x/y_z", "v1.0.0"])("accepts %s", (name) => {
    expect(branchNameProblem(name)).toBeUndefined();
  });

  it.each([
    ["empty", ""],
    ["leading dash", "-main"],
    ["option injection", "--output=/tmp/x"],
    ["config injection", "-c core.pager=x"],
    ["space", "my branch"],
    ["tab", "a\tb"],
    ["newline", "a\nb"],
    ["NUL", "a\0b"],
    ["DEL", "a\u007fb"],
    ["double dot", "a..b"],
    ["reflog syntax", "a@{1}"],
    ["lone @", "@"],
    ["tilde", "a~1"],
    ["caret", "a^"],
    ["colon", "a:b"],
    ["question", "a?"],
    ["star", "a*"],
    ["bracket", "a[b"],
    ["backslash", "a\\b"],
    ["leading slash", "/a"],
    ["trailing slash", "a/"],
    ["double slash", "a//b"],
    ["trailing dot", "a."],
    ["component starting with dot", "a/.b"],
    ["lock suffix", "a.lock"],
    ["not a string", 42],
    ["too long", "a".repeat(256)],
  ])("rejects %s", (_label, name) => {
    expect(branchNameProblem(name)).toEqual(expect.any(String));
  });
});

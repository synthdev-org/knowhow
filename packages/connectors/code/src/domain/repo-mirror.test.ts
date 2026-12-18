import { describe, expect, it } from "vitest";

import { githubRepoUrl, isSafeBranch, isUuid } from "./repo-mirror.js";

const O = "https://github.com";

describe("githubRepoUrl", () => {
  it("builds https://github.com/<owner>/<repo>.git from validated parts", () => {
    expect(githubRepoUrl(O, "acme", "widgets")).toBe("https://github.com/acme/widgets.git");
    expect(githubRepoUrl(O, "Acme-Co", "my.repo_1-x")).toBe("https://github.com/Acme-Co/my.repo_1-x.git");
  });

  it.each([
    ["userinfo in owner", "user:pw@evil.example", "r"],
    ["slash in owner", "a/b", "r"],
    ["port in owner", "a:80", "r"],
    ["traversal repo", "acme", ".."],
    ["dot repo", "acme", "."],
    ["slash repo", "acme", "a/b"],
    ["query repo", "acme", "r?x=1"],
    ["fragment repo", "acme", "r#x"],
    ["backslash repo", "acme", "r\\x"],
    ["already .git", "acme", "r.git"],
    ["empty repo", "acme", ""],
    ["empty owner", "", "r"],
    ["double hyphen owner", "a--b", "r"],
    ["leading hyphen owner", "-a", "r"],
    ["unicode owner", "acmé", "r"],
    ["newline repo", "acme", "r\nx"],
  ])("rejects %s", (_name, owner, repo) => {
    expect(githubRepoUrl(O, owner, repo)).toBeUndefined();
  });

  it("rejects non-strings", () => {
    expect(githubRepoUrl(O, 1, "r")).toBeUndefined();
    expect(githubRepoUrl(O, "a", undefined)).toBeUndefined();
  });
});

describe("isSafeBranch", () => {
  it.each(["main", "feature/x-1", "release_1.2", "v1.0.0"])("accepts %s", (b) => expect(isSafeBranch(b)).toBe(true));
  it.each(["", "-x", "--output=x", "a..b", "a//b", "/a", "a/", "a.lock", "a b", "a;b", "a$(x)", "a\nb", "a.", "x".repeat(201)])("rejects %j", (b) => expect(isSafeBranch(b)).toBe(false));
});

describe("isUuid", () => {
  it("accepts a UUID and nothing path-like", () => {
    expect(isUuid("11111111-1111-4111-8111-111111111111")).toBe(true);
    for (const bad of ["../x", "", "11111111", "11111111-1111-4111-8111-11111111111/", 1, undefined]) expect(isUuid(bad)).toBe(false);
  });
});

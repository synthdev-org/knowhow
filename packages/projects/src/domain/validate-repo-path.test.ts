import { describe, expect, it } from "vitest";

import { fakeRealpath } from "../app/test-support.js";
import { isInsideRoot, MAX_REPO_PATH_LENGTH, validateRepoPath } from "./validate-repo-path.js";

const realpath = fakeRealpath(
  ["/", "/srv", "/srv/repos", "/srv/repos/a", "/srv/repos/a/sub", "/srv/repos2", "/srv/repos2/b", "/srv/elsewhere", "/srv/elsewhere/c", "/real-root", "/real-root/d"],
  { "/srv/repos/out": "/srv/elsewhere/c", "/srv/repos/in": "/srv/repos/a", "/link-root": "/real-root" },
);
const ROOTS = ["/srv/repos"];

describe("validateRepoPath", () => {
  it.each([
    ["a repo under the root", "/srv/repos/a", "/srv/repos/a"],
    ["a nested directory", "/srv/repos/a/sub", "/srv/repos/a/sub"],
    ["the root itself", "/srv/repos", "/srv/repos"],
    ["a trailing slash", "/srv/repos/a/", "/srv/repos/a"],
    ["doubled slashes", "/srv//repos//a", "/srv/repos/a"],
    ["a symlink that stays inside the root", "/srv/repos/in", "/srv/repos/a"],
    ["a .. that stays inside the root", "/srv/repos/a/sub/../../a", "/srv/repos/a"],
  ])("accepts %s", async (_label, candidate, canonical) => {
    await expect(validateRepoPath(candidate, ROOTS, realpath)).resolves.toEqual({ ok: true, path: canonical });
  });

  it.each([
    ["a sibling sharing the root's prefix", "/srv/repos2/b"],
    ["a symlink that escapes the root", "/srv/repos/out"],
    ["a .. that escapes the root", "/srv/repos/a/../../elsewhere/c"],
    ["a parent of the root", "/srv"],
    ["the filesystem root", "/"],
  ])("rejects %s as outside the roots", async (_label, candidate) => {
    await expect(validateRepoPath(candidate, ROOTS, realpath)).resolves.toEqual({ ok: false, reason: "outside_roots" });
  });

  it.each([
    ["empty", ""],
    ["not a string", undefined],
    ["a number", 5],
    ["relative", "srv/repos/a"],
    ["dot-relative", "./a"],
    ["a NUL byte", "/srv/repos/a\0/etc"],
    ["over-long", `/${"a".repeat(MAX_REPO_PATH_LENGTH)}`],
    ["a missing path", "/srv/repos/missing"],
  ])("rejects %s as an invalid path", async (_label, candidate) => {
    await expect(validateRepoPath(candidate, ROOTS, realpath)).resolves.toEqual({ ok: false, reason: "invalid_path" });
  });

  it("compares case-sensitively", async () => {
    await expect(validateRepoPath("/SRV/repos/a", ROOTS, realpath)).resolves.toMatchObject({ ok: false });
  });

  it("canonicalises a symlinked root so paths through either spelling match", async () => {
    await expect(validateRepoPath("/real-root/d", ["/link-root"], realpath)).resolves.toEqual({ ok: true, path: "/real-root/d" });
  });

  it("admits nothing from a root that does not resolve", async () => {
    await expect(validateRepoPath("/srv/repos/a", ["/gone"], realpath)).resolves.toEqual({ ok: false, reason: "outside_roots" });
  });

  it("admits nothing when the tenant has no roots", async () => {
    await expect(validateRepoPath("/srv/repos/a", [], realpath)).resolves.toEqual({ ok: false, reason: "outside_roots" });
  });

  it("never lets the error carry the candidate", async () => {
    const result = await validateRepoPath("/srv/repos2/b", ROOTS, realpath);
    expect(JSON.stringify(result)).not.toContain("repos2");
  });
});

describe("isInsideRoot", () => {
  it("treats a root of / as containing everything", () => {
    expect(isInsideRoot("/anything", "/")).toBe(true);
  });
  it("ignores a trailing slash on the root", () => {
    expect(isInsideRoot("/srv/repos/a", "/srv/repos/")).toBe(true);
  });
});

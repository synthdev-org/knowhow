import { describe, expect, it } from "vitest";

import { ValidationError } from "../domain/errors.js";
import { codeDescriptorFixture } from "./test-support.js";

const descriptor = codeDescriptorFixture();
const ctx = (over: Partial<{ tenantId: string; takenKeys: ReadonlySet<string>; currentKey: string }> = {}) => ({
  tenantId: "t-1",
  takenKeys: new Set<string>(),
  ...over,
});

async function rejection(config: Record<string, unknown>, c = ctx()): Promise<ValidationError> {
  const error = await descriptor.validate(config, c).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  return error as ValidationError;
}

describe("CodeSourceDescriptor", () => {
  it("canonicalises the path, defaults the branch to HEAD's and derives the key from the directory name", async () => {
    await expect(descriptor.validate({ path: "/srv/repos/a/" }, ctx())).resolves.toEqual({
      containerKey: "a",
      config: { path: "/srv/repos/a", repo: "a", branch: "main" },
    });
  });

  it("keeps a chosen branch, label, globs and default-exclude flag", async () => {
    const out = await descriptor.validate(
      { path: "/srv/repos/a", branch: "dev", repo: "Chaptered", include: ["src/**"], exclude: ["**/*.snap"], defaultExcludes: false },
      ctx(),
    );
    expect(out.config).toEqual({ path: "/srv/repos/a", repo: "Chaptered", branch: "dev", include: ["src/**"], exclude: ["**/*.snap"], defaultExcludes: false });
  });

  it("suffixes the key when the name is taken, including by an env-declared key", async () => {
    const out = await descriptor.validate({ path: "/srv/repos/a" }, ctx({ takenKeys: new Set(["a"]) }));
    expect(out.containerKey).toBe("a-2");
  });

  it("keeps the current key on update", async () => {
    const out = await descriptor.validate({ path: "/srv/repos/a" }, ctx({ currentKey: "legacy-key", takenKeys: new Set(["a"]) }));
    expect(out.containerKey).toBe("legacy-key");
  });

  it("rejects a tenant with no allowed roots as outside_roots", async () => {
    const error = await rejection({ path: "/srv/repos/a" }, ctx({ tenantId: "t-3" }));
    expect(error).toMatchObject({ field: "path", reason: "outside_roots" });
  });

  it("never lets one tenant use another tenant's root", async () => {
    expect(await rejection({ path: "/srv/other/x" }, ctx({ tenantId: "t-1" }))).toMatchObject({ reason: "outside_roots" });
    expect(await rejection({ path: "/srv/repos/a" }, ctx({ tenantId: "t-2" }))).toMatchObject({ reason: "outside_roots" });
  });

  it("rejects a symlink escape and a sibling-prefix path", async () => {
    expect(await rejection({ path: "/srv/repos/escape" })).toMatchObject({ reason: "outside_roots" });
    expect(await rejection({ path: "/srv/repos2/y" })).toMatchObject({ reason: "outside_roots" });
  });

  it("rejects an unusable path as invalid_path", async () => {
    expect(await rejection({ path: "relative/path" })).toMatchObject({ field: "path", reason: "invalid_path" });
    expect(await rejection({})).toMatchObject({ field: "path", reason: "invalid_path" });
  });

  it("rejects a directory that is not a git repo as not_git", async () => {
    expect(await rejection({ path: "/srv/repos/docs" })).toMatchObject({ field: "path", reason: "not_git" });
  });

  it.each([["--output=/tmp/x"], ["-c core.pager=x"], ["a b"], ["../x"], [""], [7]])("rejects the hostile branch %j", async (branch) => {
    expect(await rejection({ path: "/srv/repos/a", branch })).toMatchObject({ field: "branch" });
  });

  it("rejects a well-formed branch the repo does not have", async () => {
    expect(await rejection({ path: "/srv/repos/a", branch: "nope" })).toMatchObject({ field: "branch" });
  });

  it("rejects bad globs, labels and flags with the offending field", async () => {
    expect(await rejection({ path: "/srv/repos/a", include: ["[[bad"] })).toMatchObject({ field: "include" });
    expect(await rejection({ path: "/srv/repos/a", exclude: "src" })).toMatchObject({ field: "exclude" });
    expect(await rejection({ path: "/srv/repos/a", repo: "bad\nlabel" })).toMatchObject({ field: "repo" });
    expect(await rejection({ path: "/srv/repos/a", defaultExcludes: "yes" })).toMatchObject({ field: "defaultExcludes" });
  });

  it("puts no filesystem detail in any rejection message", async () => {
    const error = await rejection({ path: "/srv/repos2/y" });
    expect(error.message).not.toContain("repos2");
  });
});

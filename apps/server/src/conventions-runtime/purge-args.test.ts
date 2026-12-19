import { describe, expect, it } from "vitest";

import { parsePurgeArgs } from "./purge-args.js";

describe("parsePurgeArgs", () => {
  it("no arguments means every profile of every tenant, for real", () => {
    expect(parsePurgeArgs([])).toEqual({ dryRun: false });
  });

  it("reads tenants (repeatable), a container and --dry-run", () => {
    expect(parsePurgeArgs(["--dry-run", "--tenant", "a", "--tenant", "b", "--repo", "acme/app", "--branch", "main"])).toEqual({
      dryRun: true,
      tenantIds: ["a", "b"],
      container: { repo: "acme/app", branch: "main" },
    });
  });

  it.each([
    [["--bogus"], "unknown argument"],
    [["--tenant"], "needs a value"],
    [["--tenant", "--dry-run"], "needs a value"],
    [["--repo", "x"], "together"],
    [["--repo", "x", "--branch", "y"], "at least one --tenant"],
  ])("rejects %j", (argv, message) => {
    expect(parsePurgeArgs(argv)).toEqual({ error: expect.stringContaining(message) });
  });
});

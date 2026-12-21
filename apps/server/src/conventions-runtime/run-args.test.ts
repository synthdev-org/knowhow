import { describe, expect, it } from "vitest";

import { parseRunArgs } from "./run-args.js";

describe("parseRunArgs", () => {
  it.each<[string, string[], unknown]>([
    ["one tenant", ["--tenant", "t1"], { tenantIds: ["t1"], all: false, excludePathRegexes: [], dryRun: false, includeExperimental: false }],
    ["two tenants and dry run", ["--tenant", "a", "--tenant", "b", "--dry-run"], { tenantIds: ["a", "b"], all: false, excludePathRegexes: [], dryRun: true, includeExperimental: false }],
    ["all", ["--all"], { tenantIds: [], all: true, excludePathRegexes: [], dryRun: false, includeExperimental: false }],
    ["one container with excludes", ["--tenant", "t", "--repo", "acme/app", "--branch", "main", "--exclude", "^vendor/", "--exclude", "\\.min\\.js$"], { tenantIds: ["t"], all: false, container: { repo: "acme/app", branch: "main" }, excludePathRegexes: ["^vendor/", "\\.min\\.js$"], dryRun: false, includeExperimental: false }],
    ["include-experimental with a dry run", ["--tenant", "t", "--dry-run", "--include-experimental"], { tenantIds: ["t"], all: false, excludePathRegexes: [], dryRun: true, includeExperimental: true }],
  ])("parses %s", (_n, argv, expected) => {
    expect(parseRunArgs(argv)).toEqual(expected);
  });

  it.each<[string, string[], string]>([
    ["nothing", [], "give --tenant"],
    ["all and tenant", ["--all", "--tenant", "t"], "exclusive"],
    ["a missing value", ["--tenant"], "needs a value"],
    ["a flag as a value", ["--tenant", "--dry-run"], "needs a value"],
    ["repo without branch", ["--tenant", "t", "--repo", "r"], "together"],
    ["a container without exactly one tenant", ["--all", "--repo", "r", "--branch", "b"], "exactly one --tenant"],
    ["two tenants with a container", ["--tenant", "a", "--tenant", "b", "--repo", "r", "--branch", "b"], "exactly one --tenant"],
    ["a bad regex", ["--tenant", "t", "--exclude", "("], "valid regex"],
    ["experimental items outside a dry run (they are never published)", ["--tenant", "t", "--include-experimental"], "needs --dry-run"],
    ["an unknown flag", ["--tenant", "t", "--force"], "unknown argument"],
  ])("rejects %s", (_n, argv, message) => {
    expect(parseRunArgs(argv)).toEqual({ error: expect.stringContaining(message) });
  });
});

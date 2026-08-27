// Direct unit tests for GitCli (architecture rule 2's "only piece of literal
// infrastructure" in this module) — exercised here with a scripted `GitExec`
// (rule-testing rule 4: fakes/mocks only at ports; `GitExec` is this file's
// own injectable seam, see git-cli.ts's header comment). `classifyGitError`'s
// OWN branch coverage lives in classify-error.test.ts — this file only proves
// `run()` actually calls it and throws its result, not every classification
// branch again.
import { describe, expect, it } from "vitest";

import { GitCli } from "./git-cli.js";
import { scriptedGitExec } from "./code-test-support.js";

describe("GitCli", () => {
  it("resolveRef trims the resolved sha", async () => {
    const cli = new GitCli(scriptedGitExec({ "rev-parse --verify main": "  shaHEAD\n" }));

    await expect(cli.resolveRef("/repo", "main")).resolves.toBe("shaHEAD");
  });

  it("listTree parses ls-tree output into blob-only entries", async () => {
    const cli = new GitCli(
      scriptedGitExec({
        "ls-tree -r shaHEAD": "100644 blob aaa\tREADME.md\n040000 tree bbb\tsrc\n100644 blob ccc\tsrc/index.ts\n",
      }),
    );

    await expect(cli.listTree("/repo", "shaHEAD")).resolves.toEqual([{ path: "README.md" }, { path: "src/index.ts" }]);
  });

  it("diffNameStatus parses A/M/D lines with --no-renames, --name-status", async () => {
    const cli = new GitCli(
      scriptedGitExec({
        "diff --no-renames --name-status shaOld shaNew": "A\tsrc/new.ts\nM\tREADME.md\nD\told.ts\n",
      }),
    );

    await expect(cli.diffNameStatus("/repo", "shaOld", "shaNew")).resolves.toEqual([
      { status: "A", path: "src/new.ts" },
      { status: "M", path: "README.md" },
      { status: "D", path: "old.ts" },
    ]);
  });

  it("readFile returns the raw blob content untrimmed", async () => {
    const cli = new GitCli(scriptedGitExec({ "show shaHEAD:README.md": "# hi\n\n" }));

    await expect(cli.readFile("/repo", "shaHEAD", "README.md")).resolves.toBe("# hi\n\n");
  });

  it("lastAuthorDate trims the ISO-8601 author date", async () => {
    const cli = new GitCli(scriptedGitExec({ "log -1 --format=%aI shaHEAD -- README.md": "2026-06-01T10:00:00.000Z\n" }));

    await expect(cli.lastAuthorDate("/repo", "shaHEAD", "README.md")).resolves.toBe("2026-06-01T10:00:00.000Z");
  });

  it("passes repoPath as cwd and the exact argv to the injected exec", async () => {
    const calls: Array<{ args: readonly string[]; cwd: string }> = [];
    const cli = new GitCli(async (args, cwd) => {
      calls.push({ args, cwd });
      return "shaHEAD\n";
    });

    await cli.resolveRef("/repos/backend", "main");

    expect(calls).toEqual([{ args: ["rev-parse", "--verify", "main"], cwd: "/repos/backend" }]);
  });

  it("wraps a permission failure from exec into a ConnectorError kind 'auth'", async () => {
    const cli = new GitCli(scriptedGitExec({ "rev-parse --verify main": { throws: { code: "EACCES" } } }));

    await expect(cli.resolveRef("/repo", "main")).rejects.toMatchObject({ name: "ConnectorError", kind: "auth" });
  });

  it("wraps an unresolvable-ref failure from exec into a ConnectorError kind 'permanent'", async () => {
    const cli = new GitCli(
      scriptedGitExec({
        "rev-parse --verify missing": { throws: { stderr: "fatal: ambiguous argument 'missing': unknown revision or path not in the working tree." } },
      }),
    );

    await expect(cli.resolveRef("/repo", "missing")).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });

  it("wraps an unrecognized exec failure into a ConnectorError kind 'transient'", async () => {
    const cli = new GitCli(scriptedGitExec({ "ls-tree -r shaHEAD": { throws: { stderr: "fatal: unable to read tree (disk I/O error)" } } }));

    await expect(cli.listTree("/repo", "shaHEAD")).rejects.toMatchObject({ name: "ConnectorError", kind: "transient" });
  });

  it("classifies a failure on diffNameStatus the same way as any other method (run() is shared)", async () => {
    const cli = new GitCli(scriptedGitExec({ "diff --no-renames --name-status a b": { throws: { code: "ENOENT" } } }));

    await expect(cli.diffNameStatus("/repo", "a", "b")).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });

  it("classifies a failure on readFile the same way as any other method (run() is shared)", async () => {
    const cli = new GitCli(scriptedGitExec({ "show shaHEAD:missing.ts": { throws: { code: "ENOENT" } } }));

    await expect(cli.readFile("/repo", "shaHEAD", "missing.ts")).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });

  it("classifies a failure on lastAuthorDate the same way as any other method (run() is shared)", async () => {
    const cli = new GitCli(scriptedGitExec({ "log -1 --format=%aI shaHEAD -- missing.ts": { throws: { code: "ENOENT" } } }));

    await expect(cli.lastAuthorDate("/repo", "shaHEAD", "missing.ts")).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });
});

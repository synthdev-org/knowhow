// S2 / S10 unit tests: what the real exec passes to git, and that a hostile ref never reaches argv.
import { describe, expect, it } from "vitest";

import { GIT_HARDENING_ARGS, GIT_HARDENING_ENV, GitCli } from "./git-cli.js";

describe("git hardening constants", () => {
  it("pin every repo-config command-execution vector off on the command line", () => {
    const pairs = GIT_HARDENING_ARGS.filter((_, i) => i % 2 === 1);
    expect(GIT_HARDENING_ARGS.filter((_, i) => i % 2 === 0).every((flag) => flag === "-c")).toBe(true);
    expect(pairs).toEqual(expect.arrayContaining(["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.pager=cat", "protocol.allow=never"]));
  });

  it("stops git prompting or taking optional locks", () => {
    expect(GIT_HARDENING_ENV).toEqual({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
  });
});

describe("GitCli.resolveRef option-injection guard", () => {
  it.each([["--output=/tmp/pwn"], ["-c"], ["-"], ["--upload-pack=x"]])("refuses %s without running git", async (ref) => {
    let ran = false;
    const cli = new GitCli(async () => ((ran = true), "sha"));
    await expect(cli.resolveRef("/repo", ref)).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
    expect(ran).toBe(false);
  });
});

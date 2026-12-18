// Real git, real filesystem (rule-testing rule 7), no database. Proves: discovery finds real repos, never follows a
// symlink out of a root (S1), inspect lists real branches, and git hardening neutralises a hostile repo config (S2).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REAL_GIT_EXEC } from "./git-cli.js";
import { CodeGitRepoDiscovery } from "./git-repo-discovery.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" }).toString();

function makeRepo(dir: string, branches: string[] = []): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "hi\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  for (const b of branches) git(dir, "branch", b);
  return dir;
}

describe("CodeGitRepoDiscovery against real repositories", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "knowhow-discovery-")));
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    mkdirSync(root);
    makeRepo(path.join(root, "alpha"), ["dev", "feature/x"]);
    makeRepo(path.join(root, "group", "beta"));
    mkdirSync(path.join(root, "plain"));
    makeRepo(path.join(outside, "secret"));
    symlinkSync(path.join(outside, "secret"), path.join(root, "escape")); // a link out of the root
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("lists repos under the root, nested ones included, and does not follow the symlink out", async () => {
    const found = await new CodeGitRepoDiscovery().discover([root]);
    expect(found.map((r) => r.path)).toEqual([path.join(root, "alpha"), path.join(root, "group", "beta")]);
    expect(found[0]).toMatchObject({ name: "alpha", currentBranch: "main" });
  });

  it("inspects a repo's branches and says no for a plain dir, a missing path", async () => {
    const d = new CodeGitRepoDiscovery();
    const alpha = await d.inspect(path.join(root, "alpha"));
    expect(alpha).toMatchObject({ isGitRepo: true, currentBranch: "main" });
    expect([...alpha.branches].sort()).toEqual(["dev", "feature/x", "main"]);
    expect(await d.inspect(path.join(root, "plain"))).toEqual({ isGitRepo: false, branches: [] });
    expect(await d.inspect(path.join(root, "missing"))).toEqual({ isGitRepo: false, branches: [] });
  });

  it("neutralises a hostile core.fsmonitor / hooksPath in the repo's own config (S2)", async () => {
    const repo = makeRepo(path.join(root, "hostile"));
    const marker = path.join(base, "pwned");
    const script = path.join(base, "evil.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(script, 0o755);
    git(repo, "config", "core.fsmonitor", script);
    git(repo, "config", "core.hooksPath", base);

    // the fixture can fail: plain git, unhardened, runs the repo's fsmonitor command
    execFileSync("git", ["status", "--porcelain"], { cwd: repo, stdio: "pipe" });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    // through the hardened exec nothing runs
    await REAL_GIT_EXEC(["status", "--porcelain"], repo);
    await new CodeGitRepoDiscovery().inspect(repo);
    expect(existsSync(marker)).toBe(false);
  });
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { gitHead } from "./git-head.js";

describe("gitHead", () => {
  it("returns the full SHA in a checkout and undefined elsewhere", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "axi-git-"));
    const plain = mkdtempSync(path.join(tmpdir(), "axi-nogit-"));
    try {
      const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      git("init", "-q");
      writeFileSync(path.join(repo, "f"), "x");
      git("add", "f");
      git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "c");
      expect(await gitHead(repo)).toBe(git("rev-parse", "HEAD").trim());
      expect(await gitHead(plain)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

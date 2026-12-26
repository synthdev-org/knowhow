import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { gitRemote } from "./git-remote.js";

describe("gitRemote", () => {
  it("returns origin's url, and undefined without origin or outside a checkout", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "axi-remote-"));
    const plain = mkdtempSync(path.join(tmpdir(), "axi-noremote-"));
    try {
      const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      git("init", "-q");
      expect(await gitRemote(repo)).toBeUndefined();
      git("remote", "add", "origin", "git@github.com:acme/payments.git");
      expect(await gitRemote(repo)).toBe("git@github.com:acme/payments.git");
      expect(await gitRemote(plain)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

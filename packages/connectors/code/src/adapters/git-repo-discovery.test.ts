import { describe, expect, it } from "vitest";

import { scriptedGitExec } from "./code-test-support.js";
import { CodeGitRepoDiscovery, type DirEntry, type DiscoveryFs } from "./git-repo-discovery.js";

/** tree: dir -> entries. A dir listed with kind "dir" must itself appear as a key to be readable. */
function fakeFs(tree: Record<string, Record<string, string>>, links: Record<string, string> = {}): DiscoveryFs {
  return {
    realpath: async (p) => links[p] ?? p,
    readdir: async (p) => {
      const dir = tree[p];
      if (!dir) throw new Error("ENOENT");
      return Object.entries(dir).map(([name, kind]) => ({ name, kind: kind as DirEntry["kind"] }));
    },
  };
}
const exec = scriptedGitExec({ "symbolic-ref --short -q HEAD": "main\n" });

describe("discover", () => {
  const tree = {
    "/r": { a: "dir", b: "dir", ".hidden": "dir", node_modules: "dir", link: "other", file: "file" },
    "/r/a": { ".git": "dir", src: "dir" },
    "/r/a/src": { ".git": "dir" }, // would be found only by descending into a repo
    "/r/b": { deep: "dir" },
    "/r/b/deep": { x: "dir" },
    "/r/b/deep/x": { y: "dir" },
    "/r/b/deep/x/y": { ".git": "dir" },
    "/r/.hidden": { ".git": "dir" },
    "/r/node_modules": { ".git": "dir" },
    "/r/link": { ".git": "dir" },
  };

  it("finds repos, never descends into one, skips hidden/node_modules dirs and symlinks", async () => {
    const found = await new CodeGitRepoDiscovery({ fs: fakeFs(tree), exec }).discover(["/r"], { maxDepth: 5 });
    expect(found.map((r) => r.path)).toEqual(["/r/a", "/r/b/deep/x/y"]);
    expect(found[0]).toEqual({ path: "/r/a", name: "a", currentBranch: "main" });
  });

  it("stops at the depth cap", async () => {
    const found = await new CodeGitRepoDiscovery({ fs: fakeFs(tree), exec }).discover(["/r"], { maxDepth: 2 });
    expect(found.map((r) => r.path)).toEqual(["/r/a"]);
  });

  it("stops at the repo-count cap", async () => {
    const many = { "/r": { a: "dir", b: "dir", c: "dir" }, "/r/a": { ".git": "dir" }, "/r/b": { ".git": "dir" }, "/r/c": { ".git": "dir" } };
    const found = await new CodeGitRepoDiscovery({ fs: fakeFs(many), exec }).discover(["/r"], { maxRepos: 2 });
    expect(found).toHaveLength(2);
  });

  it("stops at the time cap", async () => {
    let t = 0;
    const slowFs: DiscoveryFs = { ...fakeFs(tree), readdir: async (p) => ((t += 100), fakeFs(tree).readdir(p)) };
    const found = await new CodeGitRepoDiscovery({ fs: slowFs, exec, now: () => t }).discover(["/r"], { timeoutMs: 150, maxDepth: 5 });
    expect(found.length).toBeLessThan(2);
  });

  it("treats a .git file (worktree) as a repo and a .git symlink as nothing", async () => {
    const fs = fakeFs({ "/r": { wt: "dir", sl: "dir" }, "/r/wt": { ".git": "file" }, "/r/sl": { ".git": "other" } });
    const found = await new CodeGitRepoDiscovery({ fs, exec }).discover(["/r"]);
    expect(found.map((r) => r.path)).toEqual(["/r/wt"]);
  });

  it("canonicalises roots, skips unresolvable or unreadable ones, and deduplicates", async () => {
    const fs = fakeFs({ "/real": { a: "dir" }, "/real/a": { ".git": "dir" } }, { "/link": "/real" });
    const failing: DiscoveryFs = { ...fs, realpath: async (p) => (p === "/gone" ? Promise.reject(new Error("ENOENT")) : fs.realpath(p)) };
    const found = await new CodeGitRepoDiscovery({ fs: failing, exec }).discover(["/gone", "/link", "/real", "/unreadable"]);
    expect(found.map((r) => r.path)).toEqual(["/real/a"]);
  });

  it("leaves currentBranch out for a detached HEAD", async () => {
    const detached = scriptedGitExec({ "symbolic-ref --short -q HEAD": { throws: { code: 1 as never } } });
    const found = await new CodeGitRepoDiscovery({ fs: fakeFs({ "/r": { a: "dir" }, "/r/a": { ".git": "dir" } }), exec: detached }).discover(["/r"]);
    expect(found[0]!.currentBranch).toBeUndefined();
  });
});

describe("inspect", () => {
  const repoFs = fakeFs({ "/r/a": { ".git": "dir" }, "/r/plain": { x: "file" }, "/r/linked": { ".git": "other" } });
  const script = {
    "rev-parse --is-inside-work-tree": "true\n",
    "for-each-ref --format=%(refname) refs/heads": "refs/heads/main\nrefs/heads/feature/x\n\n",
    "symbolic-ref --short -q HEAD": "main\n",
  };

  it("reports branches stripped of their prefix and the current branch", async () => {
    await expect(new CodeGitRepoDiscovery({ fs: repoFs, exec: scriptedGitExec(script) }).inspect("/r/a")).resolves.toEqual({
      isGitRepo: true,
      currentBranch: "main",
      branches: ["main", "feature/x"],
    });
  });

  it.each([["/r/plain"], ["/r/linked"], ["/missing"]])("says %s is not a repo, without throwing", async (p) => {
    await expect(new CodeGitRepoDiscovery({ fs: repoFs, exec: scriptedGitExec(script) }).inspect(p)).resolves.toEqual({ isGitRepo: false, branches: [] });
  });

  it("says not a repo when git refuses (dubious ownership, corruption)", async () => {
    const refusing = scriptedGitExec({ "rev-parse --is-inside-work-tree": { throws: { stderr: "fatal: detected dubious ownership" } } });
    await expect(new CodeGitRepoDiscovery({ fs: repoFs, exec: refusing }).inspect("/r/a")).resolves.toMatchObject({ isGitRepo: false });
  });

  it("says not a repo when git is not inside a work tree", async () => {
    const bare = scriptedGitExec({ ...script, "rev-parse --is-inside-work-tree": "false\n" });
    await expect(new CodeGitRepoDiscovery({ fs: repoFs, exec: bare }).inspect("/r/a")).resolves.toMatchObject({ isGitRepo: false });
  });
});

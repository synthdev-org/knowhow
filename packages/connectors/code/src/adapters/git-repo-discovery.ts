// Lists and inspects git repos on the operator's disks for the projects/ wizard. Implements projects/'s `GitRepoDiscovery`
// port structurally (this module cannot import projects/; only plain data crosses). Bounded by depth, repo count and time
// (S7), never follows symlinks (so a link under a root cannot lead the walk outside it, S1), and runs git through the same
// hardened exec as the connector (S2).
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { REAL_GIT_EXEC, type GitExec } from "./git-cli.js";

export interface DiscoveredRepo {
  readonly path: string;
  readonly name: string;
  readonly currentBranch?: string;
}

export interface RepoInspection {
  readonly isGitRepo: boolean;
  readonly currentBranch?: string;
  readonly branches: readonly string[];
}

export interface DiscoveryLimits {
  readonly maxDepth: number;
  readonly maxRepos: number;
  readonly timeoutMs: number;
}

export const DEFAULT_DISCOVERY_LIMITS: DiscoveryLimits = { maxDepth: 3, maxRepos: 200, timeoutMs: 5_000 };
const MAX_BRANCHES = 1000;
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules"]);

export interface DirEntry {
  readonly name: string;
  readonly kind: "dir" | "file" | "other";
}

/** Injectable seam so the walk is unit-testable; the default is the real filesystem. */
export interface DiscoveryFs {
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<readonly DirEntry[]>;
}

const REAL_FS: DiscoveryFs = {
  realpath: (p) => realpath(p),
  async readdir(p) {
    const entries = await readdir(p, { withFileTypes: true });
    // A symlink is neither isDirectory() nor isFile() here: it is "other" and never followed.
    return entries.map((e) => ({ name: e.name, kind: e.isDirectory() ? "dir" : e.isFile() ? "file" : "other" }) as DirEntry);
  },
};

function hasGitEntry(entries: readonly DirEntry[]): boolean {
  return entries.some((e) => e.name === ".git" && e.kind !== "other");
}

function enqueueChildren(queue: Array<{ dir: string; depth: number }>, dir: string, depth: number, entries: readonly DirEntry[]): void {
  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.kind === "dir" && !e.name.startsWith(".") && !SKIPPED_DIRS.has(e.name)) queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
  }
}

export interface CodeGitRepoDiscoveryDeps {
  readonly exec?: GitExec;
  readonly fs?: DiscoveryFs;
  readonly now?: () => number;
}

export class CodeGitRepoDiscovery {
  private readonly exec: GitExec;
  private readonly fs: DiscoveryFs;
  private readonly now: () => number;

  constructor(deps: CodeGitRepoDiscoveryDeps = {}) {
    this.exec = deps.exec ?? REAL_GIT_EXEC;
    this.fs = deps.fs ?? REAL_FS;
    this.now = deps.now ?? Date.now;
  }

  async discover(roots: readonly string[], limits: Partial<DiscoveryLimits> = {}): Promise<readonly DiscoveredRepo[]> {
    const { maxDepth, maxRepos, timeoutMs } = { ...DEFAULT_DISCOVERY_LIMITS, ...limits };
    const deadline = this.now() + timeoutMs;
    const found: DiscoveredRepo[] = [];
    const seen = new Set<string>();
    const queue = await this.resolveRoots(roots);

    while (queue.length > 0 && found.length < maxRepos && this.now() < deadline) {
      const { dir, depth } = queue.shift()!;
      if (seen.has(dir)) continue;
      seen.add(dir);
      const entries = await this.tryReaddir(dir);
      if (entries === undefined) continue; // unreadable directory: skip, never fail the listing
      if (hasGitEntry(entries)) {
        found.push({ path: dir, name: path.basename(dir), currentBranch: await this.currentBranch(dir) });
        continue; // a repo's subdirectories are not separate repos
      }
      if (depth < maxDepth) enqueueChildren(queue, dir, depth, entries);
    }
    return found;
  }

  private async resolveRoots(roots: readonly string[]): Promise<Array<{ dir: string; depth: number }>> {
    const queue: Array<{ dir: string; depth: number }> = [];
    for (const root of roots) {
      try {
        queue.push({ dir: await this.fs.realpath(root), depth: 0 });
      } catch {
        // an unresolvable root contributes nothing
      }
    }
    return queue;
  }

  private async tryReaddir(dir: string): Promise<readonly DirEntry[] | undefined> {
    try {
      return await this.fs.readdir(dir);
    } catch {
      return undefined;
    }
  }

  async inspect(canonicalPath: string): Promise<RepoInspection> {
    const none: RepoInspection = { isGitRepo: false, branches: [] };
    try {
      const entries = await this.fs.readdir(canonicalPath);
      if (!hasGitEntry(entries)) return none;
      const inside = await this.exec(["rev-parse", "--is-inside-work-tree"], canonicalPath);
      if (inside.trim() !== "true") return none;
      const refs = await this.exec(["for-each-ref", "--format=%(refname)", "refs/heads"], canonicalPath);
      const branches = refs
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("refs/heads/"))
        .map((l) => l.slice("refs/heads/".length))
        .slice(0, MAX_BRANCHES);
      return { isGitRepo: true, currentBranch: await this.currentBranch(canonicalPath), branches };
    } catch {
      return none; // not readable, dubious ownership, corrupt: not usable as a source
    }
  }

  private async currentBranch(dir: string): Promise<string | undefined> {
    try {
      const out = (await this.exec(["symbolic-ref", "--short", "-q", "HEAD"], dir)).trim();
      return out.length > 0 ? out : undefined;
    } catch {
      return undefined; // detached HEAD exits non-zero
    }
  }
}

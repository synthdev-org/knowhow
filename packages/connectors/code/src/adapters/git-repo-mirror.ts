// Bare-mirror adapter of `RepoMirror`. The credential never touches a URL, argv, `.git/config` or the disk: it is passed to the one
// git child process through GIT_CONFIG_COUNT/KEY/VALUE as an `http.<origin>/.extraheader`, in an environment built from
// scratch (not spread from process.env, so no other secret rides along and no other child ever sees it). Git is hardened the
// same way `git-cli.ts` is, with https allowed for this one origin, redirects, submodules, prompts and credential helpers off.
//
// Disk layout: `<root>/<tenantId>/<sourceId>.git` (+ `<sourceId>.meta.json`), both ids validated UUIDs.
//
// Limits: a fetch has a timeout; at most `maxConcurrent` git processes run at once; a repo over `maxRepoBytes` or a tenant over
// `maxTenantBytes` is refused. A first clone goes to a temp directory and is renamed in only when it passes, so a refused clone
// replaces nothing. A fetch that grows a repo past the cap removes it (git cannot undo a fetch); that is a refusal, not a failed fetch.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  MirrorError,
  githubRepoUrl,
  isSafeBranch,
  isUuid,
  MirrorAuthRefusedError,
  type MirrorCredentials,
  type MirrorFailureReason,
  type MirrorMetrics,
  type MirrorRequest,
  type MirrorResult,
  type RepoMirror,
} from "../domain/repo-mirror.js";

export interface RunGit {
  (args: readonly string[], options: { cwd: string; env: Readonly<Record<string, string>>; timeoutMs: number }): Promise<void>;
}

export interface GitRepoMirrorLimits {
  readonly maxRepoBytes: number;
  readonly maxTenantBytes: number;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  /** A repo fetched more recently than this is served as is. 0 = fetch on every call. */
  readonly minFetchIntervalMs: number;
}

export const DEFAULT_MIRROR_LIMITS: GitRepoMirrorLimits = {
  maxRepoBytes: 1024 ** 3,
  maxTenantBytes: 10 * 1024 ** 3,
  timeoutMs: 10 * 60_000,
  maxConcurrent: 2,
  minFetchIntervalMs: 30_000,
};

export interface GitRepoMirrorDeps {
  /** Server-owned volume, outside CONNECTORS_CODE_ROOTS. */
  readonly root: string;
  readonly credentials: MirrorCredentials;
  /** Fixed to github.com in production. Tests point it at a local git server (with `allowHttp`). */
  readonly origin?: string;
  readonly allowHttp?: boolean;
  readonly limits?: Partial<GitRepoMirrorLimits>;
  readonly metrics?: MirrorMetrics;
  readonly runGit?: RunGit;
  readonly now?: () => Date;
}

/** Command-line `-c` outranks repo config, so a mirrored repo cannot turn any of these back on. */
const HARDENING: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.gitProxy=",
  "-c", "core.sshCommand=false",
  "-c", "protocol.allow=never",
  "-c", "http.followRedirects=false",
  "-c", "credential.helper=",
  "-c", "submodule.recurse=false",
  "-c", "transfer.fsckObjects=true",
  "-c", "gc.auto=0",
];

interface Meta {
  owner: string;
  repo: string;
  branch: string;
  fetchedAt: string;
}

const exists = (p: string) => lstat(p).then(() => true, () => false);

/** Total bytes under `dir` (lstat: a symlink counts as itself and is never followed). */
async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? await sizeOf(full) : (await lstat(full).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

function classify(error: unknown): MirrorFailureReason {
  const e = error as { killed?: boolean; signal?: string; code?: unknown; stderr?: string };
  if (e?.killed || e?.signal === "SIGTERM" || e?.code === "ETIMEDOUT") return "timeout";
  const text = typeof e?.stderr === "string" ? e.stderr : "";
  if (/\b(401|403)\b|Authentication failed|could not read Username|Permission denied/i.test(text)) return "auth";
  if (/\b404\b|not found|does not exist|couldn't find remote ref/i.test(text)) return "not_found";
  return "network";
}

const realRunGit: RunGit = (args, { cwd, env, timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile("git", [...args], { cwd, env: { ...env }, timeout: timeoutMs, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" }, (error, _stdout, stderr) => {
      // stderr is kept only to classify the failure; it is never put in an error message or log
      if (error) reject(Object.assign(new Error("git failed"), { killed: (error as { killed?: boolean }).killed, code: (error as { code?: unknown }).code, stderr }));
      else resolve();
    });
  });

export class GitRepoMirror implements RepoMirror {
  private readonly origin: string;
  private readonly limits: GitRepoMirrorLimits;
  private readonly runGit: RunGit;
  private readonly locks = new Map<string, Promise<unknown>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: GitRepoMirrorDeps) {
    this.origin = (deps.origin ?? "https://github.com").replace(/\/+$/, "");
    if (!deps.allowHttp && this.origin !== "https://github.com") throw new Error("GitRepoMirror: only https://github.com is allowed");
    this.limits = { ...DEFAULT_MIRROR_LIMITS, ...deps.limits };
    this.runGit = deps.runGit ?? realRunGit;
  }

  private dirOf = (tenantId: string, mirrorId: string) => path.join(this.deps.root, tenantId, `${mirrorId}.git`);
  private metaOf = (tenantId: string, mirrorId: string) => `${this.dirOf(tenantId, mirrorId)}.meta.json`;
  private now = () => (this.deps.now?.() ?? new Date());

  /** Serializes work per mirror: two syncs of one source never run git in the same directory at once. */
  private exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }

  private async slot<T>(run: () => Promise<T>): Promise<T> {
    if (this.running >= this.limits.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
        this.deps.metrics?.slotWaiting(this.waiting.length);
      });
    }
    this.running++;
    try {
      return await run();
    } finally {
      this.running--;
      this.waiting.shift()?.();
      this.deps.metrics?.slotWaiting(this.waiting.length);
    }
  }

  ensureUpToDate(request: MirrorRequest): Promise<MirrorResult> {
    if (!isUuid(request.tenantId) || !isUuid(request.mirrorId) || !isSafeBranch(request.branch) || githubRepoUrl(this.origin, request.owner, request.repo) === undefined) {
      this.deps.metrics?.fetch("invalid", "none");
      return Promise.reject(new MirrorError("invalid"));
    }
    // Disk use is reported after every attempt, so a failed, removed or over-quota mirror cannot leave a stale figure behind.
    return this.exclusive(request.mirrorId, () => this.sync(request)).finally(() => this.reportBytes(request.tenantId));
  }

  private async reportBytes(tenantId: string): Promise<void> {
    if (!this.deps.metrics) return;
    this.deps.metrics.bytes(tenantId, await sizeOf(path.join(this.deps.root, tenantId)).catch(() => 0));
  }

  private async readMeta(request: MirrorRequest): Promise<Meta | undefined> {
    try {
      const meta = JSON.parse(await readFile(this.metaOf(request.tenantId, request.mirrorId), "utf8")) as Meta;
      const same = meta.owner === request.owner && meta.repo === request.repo && meta.branch === request.branch;
      return same && (await exists(this.dirOf(request.tenantId, request.mirrorId))) ? meta : undefined;
    } catch {
      return undefined;
    }
  }

  private async sync(request: MirrorRequest): Promise<MirrorResult> {
    const { tenantId, mirrorId } = request;
    const dir = this.dirOf(tenantId, mirrorId);
    let meta = await this.readMeta(request);
    // A directory that does not match what is asked for (the source was pointed at another repo) is not a "last good copy".
    if (!meta && (await exists(dir))) await this.remove(tenantId, mirrorId);
    if (meta && this.limits.minFetchIntervalMs > 0 && this.now().getTime() - Date.parse(meta.fetchedAt) < this.limits.minFetchIntervalMs) {
      this.deps.metrics?.fetch("throttled", "fresh");
      return { path: dir, fetchedAt: meta.fetchedAt, stale: false };
    }

    const fail = (reason: MirrorFailureReason): MirrorResult => {
      this.deps.metrics?.fetch(reason, meta ? "stale" : "none");
      // The last good copy keeps serving; no copy means nothing to serve.
      if (meta) return { path: dir, fetchedAt: meta.fetchedAt, stale: true, staleReason: reason };
      throw new MirrorError(reason);
    };

    let token: string;
    try {
      token = await this.deps.credentials.tokenFor(request);
    } catch (error) {
      // Only a refused credential is "auth"; a GitHub 5xx or a DB blip must not tell the admin to reconnect.
      return fail(error instanceof MirrorAuthRefusedError ? "auth" : "network");
    }

    try {
      if (meta) {
        await this.git(["fetch", "--no-tags", "--prune", "--no-recurse-submodules", "--", this.url(request), `+refs/heads/${request.branch}:refs/heads/${request.branch}`], dir, token);
        const size = await sizeOf(dir);
        if (size > this.limits.maxRepoBytes) {
          await this.remove(tenantId, mirrorId);
          meta = undefined;
          return fail("too_large");
        }
      } else {
        const tenantDir = path.dirname(dir);
        await mkdir(tenantDir, { recursive: true, mode: 0o700 });
        if ((await sizeOf(tenantDir)) >= this.limits.maxTenantBytes) return fail("quota");
        const temp = `${dir}.tmp-${randomBytes(6).toString("hex")}`;
        try {
          await this.git(["clone", "--bare", "--no-tags", "--single-branch", "--no-recurse-submodules", `--branch=${request.branch}`, "--", this.url(request), temp], tenantDir, token);
          const size = await sizeOf(temp);
          if (size > this.limits.maxRepoBytes) return fail("too_large");
          if ((await sizeOf(tenantDir)) > this.limits.maxTenantBytes) return fail("quota");
          await rename(temp, dir);
        } finally {
          await rm(temp, { recursive: true, force: true });
        }
      }
    } catch (error) {
      if (error instanceof MirrorError) throw error;
      return fail(classify(error));
    }

    const fetchedAt = this.now().toISOString();
    const next: Meta = { owner: request.owner, repo: request.repo, branch: request.branch, fetchedAt };
    const metaPath = this.metaOf(tenantId, mirrorId);
    await writeFile(`${metaPath}.tmp`, JSON.stringify(next), { mode: 0o600 });
    await rename(`${metaPath}.tmp`, metaPath);
    this.deps.metrics?.fetch("ok", "fresh");
    return { path: dir, fetchedAt, stale: false };
  }

  private url(request: MirrorRequest): string {
    return githubRepoUrl(this.origin, request.owner, request.repo)!;
  }

  private git(args: readonly string[], cwd: string, token: string): Promise<void> {
    // Built from scratch: nothing from process.env (no inherited secret, no inherited GIT_* override) reaches this child.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.deps.root,
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_ALLOW_PROTOCOL: this.origin.startsWith("https:") ? "https" : "http",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `http.${this.origin}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      GIT_CONFIG_KEY_1: `protocol.${this.origin.startsWith("https:") ? "https" : "http"}.allow`,
      GIT_CONFIG_VALUE_1: "always",
    };
    const op = args[0] === "clone" ? "clone" : "fetch";
    return this.slot(async () => {
      const started = Date.now();
      try {
        await this.runGit([...HARDENING, ...args], { cwd, env, timeoutMs: this.limits.timeoutMs });
      } catch (error) {
        this.deps.metrics?.gitDuration(op, classify(error), Date.now() - started);
        throw error;
      }
      this.deps.metrics?.gitDuration(op, "ok", Date.now() - started);
    });
  }

  async remove(tenantId: string, mirrorId: string): Promise<void> {
    if (!isUuid(tenantId) || !isUuid(mirrorId)) return;
    const dir = this.dirOf(tenantId, mirrorId);
    await rm(this.metaOf(tenantId, mirrorId), { force: true });
    await rm(dir, { recursive: true, force: true });
    // temp clones left by a crash
    for (const name of await readdir(path.dirname(dir)).catch(() => [])) {
      if (name.startsWith(`${mirrorId}.git.tmp-`)) await rm(path.join(path.dirname(dir), name), { recursive: true, force: true });
    }
    await this.reportBytes(tenantId);
  }
}

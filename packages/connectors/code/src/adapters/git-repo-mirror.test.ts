// Unit tests with a recording `runGit` (the process boundary) over a real temp directory: what reaches argv and env, the
// token's whereabouts, throttling, per-mirror serialization, concurrency cap, metrics, failure classification.
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MirrorAuthRefusedError, type MirrorFailureReason, type MirrorRequest } from "../domain/repo-mirror.js";
import { GitRepoMirror, type RunGit } from "./git-repo-mirror.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SRC = "22222222-2222-4222-8222-222222222222";
const TOKEN = "ghs_SECRET_TOKEN_VALUE_123";
const req = (over: Partial<MirrorRequest> = {}): MirrorRequest => ({ tenantId: TENANT, mirrorId: SRC, owner: "acme", repo: "widgets", branch: "main", credentialRef: {}, ...over });

interface Call { args: readonly string[]; cwd: string; env: Readonly<Record<string, string>> }
let root: string;
let calls: Call[];
let outcomes: string[];
let behaviour: (call: Call) => Promise<void>;
let clock = new Date("2026-01-01T00:00:00Z");

/** A fake git: on `clone` it creates the target dir with `bytes` bytes of content; on `fetch` it does nothing. */
const okGit = (bytes = 10): typeof behaviour => async (c) => {
  if (c.args.includes("clone")) {
    const target = c.args[c.args.length - 1]!;
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "pack"), "x".repeat(bytes));
  }
};
const runGit: RunGit = async (args, o) => {
  const call = { args, cwd: o.cwd, env: o.env };
  calls.push(call);
  await behaviour(call);
};
const make = (over: Partial<ConstructorParameters<typeof GitRepoMirror>[0]> = {}) =>
  new GitRepoMirror({ root, credentials: { tokenFor: async () => TOKEN }, runGit, now: () => clock, metrics: { fetch: (o) => void outcomes.push(o), bytes: () => undefined, gitDuration: () => undefined, slotWaiting: () => undefined }, limits: { minFetchIntervalMs: 0 }, ...over });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mirror-unit-"));
  calls = [];
  outcomes = [];
  behaviour = okGit();
  clock = new Date("2026-01-01T00:00:00Z");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("GitRepoMirror: what reaches git", () => {
  it("never puts the token in argv, in any url, or in a file, and passes it only in the child's env", async () => {
    await make().ensureUpToDate(req());
    const everything = JSON.stringify(calls.map((c) => c.args));
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
    expect(everything).not.toMatch(/@/);
    const env = calls[0]!.env;
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("builds the child's environment from scratch (no inherited secret or GIT_ override)", async () => {
    process.env.SOME_OTHER_SECRET = "leak-me";
    process.env.GIT_SSH_COMMAND = "evil";
    try {
      await make().ensureUpToDate(req());
    } finally {
      delete process.env.SOME_OTHER_SECRET;
      delete process.env.GIT_SSH_COMMAND;
    }
    expect(Object.keys(calls[0]!.env).sort()).toEqual(
      ["GIT_ALLOW_PROTOCOL", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1", "GIT_LFS_SKIP_SMUDGE", "GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH"].sort(),
    );
  });

  it("hardens git on the command line, and clones bare, single-branch, without submodules, with `--` before the url", async () => {
    await make().ensureUpToDate(req());
    const args = calls[0]!.args;
    const config = args.filter((_, i) => args[i - 1] === "-c");
    expect(config).toEqual(expect.arrayContaining(["core.fsmonitor=false", "core.hooksPath=/dev/null", "protocol.allow=never", "http.followRedirects=false", "credential.helper=", "submodule.recurse=false", "core.sshCommand=false"]));
    const sub = args.slice(args.indexOf("clone"));
    expect(sub.slice(0, 5)).toEqual(["clone", "--bare", "--no-tags", "--single-branch", "--no-recurse-submodules"]);
    expect(sub[sub.indexOf("--") + 1]).toBe("https://github.com/acme/widgets.git");
  });

  it("fetches an existing mirror with an explicit refspec and `--`, not `origin`", async () => {
    const m = make();
    await m.ensureUpToDate(req());
    calls = [];
    await m.ensureUpToDate(req());
    const args = calls[0]!.args;
    const sub = args.slice(args.indexOf("fetch"));
    expect(sub).toEqual(["fetch", "--no-tags", "--prune", "--no-recurse-submodules", "--", "https://github.com/acme/widgets.git", "+refs/heads/main:refs/heads/main"]);
  });

  it("only ever allows https://github.com unless a test opts in to http", () => {
    expect(() => new GitRepoMirror({ root, credentials: { tokenFor: async () => "t" }, origin: "https://evil.example" })).toThrow(/github\.com/);
    expect(() => new GitRepoMirror({ root, credentials: { tokenFor: async () => "t" }, origin: "http://github.com" })).toThrow();
  });

  it("builds the path from ids only, inside the root, one directory per tenant", async () => {
    const result = await make().ensureUpToDate(req());
    expect(result.path).toBe(path.join(root, TENANT, `${SRC}.git`));
  });
});

describe("GitRepoMirror: behaviour", () => {
  it("rejects hostile ids and names before running git, counting them as invalid", async () => {
    const m = make();
    for (const bad of [req({ tenantId: "../../etc" }), req({ mirrorId: "x/y" }), req({ owner: "a:b@c" }), req({ repo: "r/../x" }), req({ branch: "-x" })]) {
      await expect(m.ensureUpToDate(bad)).rejects.toMatchObject({ reason: "invalid" });
    }
    expect(calls).toEqual([]);
    expect(outcomes).toEqual(Array(5).fill("invalid"));
  });

  it("serves a fresh mirror without the network inside the minimum interval", async () => {
    const m = make({ limits: { minFetchIntervalMs: 60_000 } });
    await m.ensureUpToDate(req());
    calls = [];
    clock = new Date(clock.getTime() + 30_000);
    expect(await m.ensureUpToDate(req())).toMatchObject({ stale: false });
    expect(calls).toEqual([]);
    expect(outcomes.at(-1)).toBe("throttled");
    clock = new Date(clock.getTime() + 31_000);
    await m.ensureUpToDate(req());
    expect(calls).toHaveLength(1);
  });

  it("keeps the last good copy when a fetch fails, reporting the reason and the age of that copy", async () => {
    const m = make();
    const good = await m.ensureUpToDate(req());
    clock = new Date(clock.getTime() + 5000);
    behaviour = async () => {
      throw Object.assign(new Error("x"), { stderr: "fatal: unable to access: The requested URL returned error: 403" });
    };
    const stale = await m.ensureUpToDate(req());
    expect(stale).toEqual({ path: good.path, fetchedAt: good.fetchedAt, stale: true, staleReason: "auth" });
  });

  it.each<[string, Record<string, unknown>, MirrorFailureReason]>([
    ["timeout", { killed: true }, "timeout"],
    ["auth", { stderr: "remote: Invalid username or password.\nfatal: Authentication failed for" }, "auth"],
    ["not found", { stderr: "fatal: repository 'x' not found" }, "not_found"],
    ["other", { stderr: "fatal: unable to access: Could not resolve host" }, "network"],
  ])("classifies a %s failure with no copy on disk as a bounded MirrorError", async (_n, err, reason) => {
    behaviour = async () => {
      throw Object.assign(new Error("secret detail"), err);
    };
    const error = await make().ensureUpToDate(req()).catch((e: Error) => e);
    expect(error).toMatchObject({ name: "MirrorError", reason });
    expect(String(error)).not.toContain("secret detail");
    expect(outcomes).toEqual([reason]);
  });

  it("falls back to the last good copy when the credential is refused", async () => {
    let fail = false;
    const m = make({ credentials: { tokenFor: async () => (fail ? Promise.reject(new MirrorAuthRefusedError()) : TOKEN) } });
    await m.ensureUpToDate(req());
    fail = true;
    expect(await m.ensureUpToDate(req())).toMatchObject({ stale: true, staleReason: "auth" });
    await expect(make({ credentials: { tokenFor: async () => Promise.reject(new MirrorAuthRefusedError()) } }).ensureUpToDate(req({ mirrorId: "33333333-3333-4333-8333-333333333333" }))).rejects.toMatchObject({ reason: "auth" });
  });

  it("treats a token-mint failure that is not a refusal (GitHub 5xx, DB blip) as a network failure, not auth", async () => {
    let fail = false;
    const m = make({ credentials: { tokenFor: async () => (fail ? Promise.reject(new Error("502")) : TOKEN) } });
    await m.ensureUpToDate(req());
    fail = true;
    expect(await m.ensureUpToDate(req())).toMatchObject({ stale: true, staleReason: "network" });
    await expect(make({ credentials: { tokenFor: async () => Promise.reject(new Error("502")) } }).ensureUpToDate(req({ mirrorId: "33333333-3333-4333-8333-333333333333" }))).rejects.toMatchObject({ reason: "network" });
  });

  it("refuses an over-size clone and leaves no directory, a failed clone leaves no temp directory either", async () => {
    behaviour = okGit(5000);
    await expect(make({ limits: { minFetchIntervalMs: 0, maxRepoBytes: 100 } }).ensureUpToDate(req())).rejects.toMatchObject({ reason: "too_large" });
    expect(await readdir(path.join(root, TENANT))).toEqual([]);
    behaviour = async () => {
      throw new Error("boom");
    };
    await expect(make().ensureUpToDate(req())).rejects.toBeDefined();
    expect(await readdir(path.join(root, TENANT))).toEqual([]);
  });

  it("refuses a clone for a tenant already at its quota, and one that would push it over", async () => {
    behaviour = okGit(60);
    const m = make({ limits: { minFetchIntervalMs: 0, maxTenantBytes: 100 } });
    await m.ensureUpToDate(req());
    await expect(m.ensureUpToDate(req({ mirrorId: "33333333-3333-4333-8333-333333333333" }))).rejects.toMatchObject({ reason: "quota" });
    expect((await readdir(path.join(root, TENANT))).filter((n) => n.startsWith("3333"))).toEqual([]);
  });

  it("removes a mirror whose fetch grew it past the cap (git cannot undo a fetch) and says why", async () => {
    const m = make({ limits: { minFetchIntervalMs: 0, maxRepoBytes: 100 } });
    await m.ensureUpToDate(req());
    behaviour = async (c) => void (c.args.includes("fetch") && (await writeFile(path.join(root, TENANT, `${SRC}.git`, "more"), "x".repeat(500))));
    await expect(m.ensureUpToDate(req())).rejects.toMatchObject({ reason: "too_large" });
    expect(await readdir(path.join(root, TENANT))).toEqual([]);
  });

  it("serializes calls for one mirror and caps concurrent git processes across mirrors", async () => {
    let active = 0;
    let peak = 0;
    let sameMirror = 0;
    let sameMirrorPeak = 0;
    behaviour = async (c) => {
      active++;
      peak = Math.max(peak, active);
      const isFirst = c.cwd.endsWith(TENANT);
      if (isFirst) sameMirror++;
      sameMirrorPeak = Math.max(sameMirrorPeak, sameMirror);
      await new Promise((r) => setTimeout(r, 20));
      await okGit()(c);
      if (isFirst) sameMirror--;
      active--;
    };
    const m = make({ limits: { minFetchIntervalMs: 0, maxConcurrent: 2 } });
    const ids = ["a", "b", "c", "d"].map((x) => `${x.repeat(8)}-aaaa-4aaa-8aaa-${x.repeat(12)}`.replace(/[^0-9a-f-]/g, "a"));
    await Promise.all(ids.map((mirrorId) => m.ensureUpToDate(req({ mirrorId }))));
    expect(peak).toBeLessThanOrEqual(2);
    sameMirrorPeak = 0;
    await Promise.all([m.ensureUpToDate(req()), m.ensureUpToDate(req()), m.ensureUpToDate(req())]);
    expect(sameMirrorPeak).toBe(1);
  });

  it("remove deletes the mirror, its meta file and stray temp clones, and ignores bad ids", async () => {
    const m = make();
    await m.ensureUpToDate(req());
    await mkdir(path.join(root, TENANT, `${SRC}.git.tmp-deadbeef`));
    await m.remove(TENANT, SRC);
    await m.remove(TENANT, SRC);
    await m.remove("../x", SRC);
    expect(await readdir(path.join(root, TENANT))).toEqual([]);
  });

  it("treats a mirror cloned for another repo as no copy at all", async () => {
    const m = make();
    await m.ensureUpToDate(req());
    behaviour = async () => {
      throw new Error("down");
    };
    await expect(m.ensureUpToDate(req({ repo: "other" }))).rejects.toMatchObject({ reason: "network" });
  });

  it("records the tenant's bytes after a successful fetch", async () => {
    const seen: number[] = [];
    await make({ metrics: { fetch: () => undefined, bytes: (_t, b) => void seen.push(b), gitDuration: () => undefined, slotWaiting: () => undefined } }).ensureUpToDate(req());
    expect(seen[0]).toBeGreaterThan(0);
  });

  it("labels a failed fetch 'stale' when the last good copy is served and 'none' when there is nothing to serve", async () => {
    const served: string[] = [];
    const m = make({ metrics: { fetch: (_o, sv) => void served.push(sv), bytes: () => undefined, gitDuration: () => undefined, slotWaiting: () => undefined } });
    await m.ensureUpToDate(req());
    behaviour = async () => {
      throw new Error("down");
    };
    await m.ensureUpToDate(req());
    await expect(m.ensureUpToDate(req({ repo: "other" }))).rejects.toMatchObject({ reason: "network" });
    expect(served).toEqual(["fresh", "stale", "none"]);
  });

  it("times each git run by operation and outcome", async () => {
    const runs: string[] = [];
    const m = make({ metrics: { fetch: () => undefined, bytes: () => undefined, gitDuration: (op, o) => void runs.push(`${op}:${o}`), slotWaiting: () => undefined } });
    await m.ensureUpToDate(req());
    await m.ensureUpToDate(req());
    behaviour = async () => {
      throw new Error("down");
    };
    await m.ensureUpToDate(req());
    expect(runs).toEqual(["clone:ok", "fetch:ok", "fetch:network"]);
  });

  it("reports the tenant's bytes after a removal, not only after a successful fetch", async () => {
    const seen: number[] = [];
    const m = make({ metrics: { fetch: () => undefined, bytes: (_t, b) => void seen.push(b), gitDuration: () => undefined, slotWaiting: () => undefined } });
    await m.ensureUpToDate(req());
    await m.remove(req().tenantId, req().mirrorId);
    expect(seen.at(-1)).toBe(0);
  });
});

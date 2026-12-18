// Real git against a local git smart-HTTP server standing in for github.com (never the internet). Covers 7C's integration
// list: clone, fetch, failed fetch keeps the old copy, `.git/config` holds no token, quota refusal; plus that the connector's
// own GitCli can read the clone shape. Uses a temp directory only; no database.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MirrorError, type MirrorCredentials, type MirrorRequest } from "../domain/repo-mirror.js";
import { GitCli } from "./git-cli.js";
import { GitRepoMirror } from "./git-repo-mirror.js";
import { startFakeGitHub, type FakeGitHub } from "./git-http-server-test-support.js";

const run = promisify(execFile);
const TENANT = "11111111-1111-4111-8111-111111111111";
const SRC = "22222222-2222-4222-8222-222222222222";
const TOKEN = "ghs_unit_test_token_VALUE";

let gh: FakeGitHub;
let root: string;
let commit: (files: Record<string, string>, message?: string) => Promise<string>;
let currentToken = TOKEN;
const credentials: MirrorCredentials = { tokenFor: async () => currentToken };
const req = (over: Partial<MirrorRequest> = {}): MirrorRequest => ({ tenantId: TENANT, mirrorId: SRC, owner: "acme", repo: "widgets", branch: "main", credentialRef: {}, ...over });
const mirror = (limits = {}) => new GitRepoMirror({ root, credentials, origin: gh.origin, allowHttp: true, limits: { minFetchIntervalMs: 0, ...limits } });

async function allFilesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await allFilesUnder(p)));
    else out.push(p);
  }
  return out;
}

beforeAll(async () => {
  gh = await startFakeGitHub(TOKEN);
  commit = (await gh.createRepo("acme", "widgets", "main", { "README.md": "hello\n" })).commit;
  root = await mkdtemp(path.join(tmpdir(), "mirror-root-"));
});
afterAll(async () => {
  await gh.close();
  await rm(root, { recursive: true, force: true });
});

describe("GitRepoMirror against a local git server", () => {
  it("clones, the connector's GitCli reads it, and no token is on disk", async () => {
    const m = mirror();
    const result = await m.ensureUpToDate(req());
    expect(result).toMatchObject({ stale: false, path: path.join(root, TENANT, `${SRC}.git`) });
    const sha = await new GitCli().resolveRef(result.path, "main");
    expect(await new GitCli().listTree(result.path, sha)).toEqual([expect.objectContaining({ path: "README.md" })]);
    expect(await new GitCli().readFile(result.path, sha, "README.md")).toBe("hello\n");

    // The token is in no file of the mirror: not .git/config (the bare repo's `config`), not any other file, not the meta file.
    for (const file of await allFilesUnder(path.join(root, TENANT))) {
      const text = (await readFile(file)).toString("latin1");
      expect(text, file).not.toContain(TOKEN);
      expect(text, file).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
    }
    expect(await readFile(path.join(result.path, "config"), "utf8")).not.toMatch(/extraheader|x-access-token|@/);
    expect(gh.requests.every((r) => r.ok)).toBe(true);
  });

  it("fetches a new commit and the mirror then matches the remote", async () => {
    const m = mirror();
    const sha = await commit({ "new.txt": "two\n" }, "second");
    const result = await m.ensureUpToDate(req());
    expect(result.stale).toBe(false);
    expect(await new GitCli().resolveRef(result.path, "main")).toBe(sha);
  });

  it("a failed fetch (outage, then revoked token) keeps the last good copy and reports why", async () => {
    const m = mirror();
    const good = await m.ensureUpToDate(req());
    const goodSha = await new GitCli().resolveRef(good.path, "main");
    await commit({ "later.txt": "x" }, "unseen");

    gh.failWith = 503;
    const down = await m.ensureUpToDate(req());
    gh.failWith = undefined;
    expect(down).toMatchObject({ stale: true, staleReason: "network", path: good.path });
    expect(down.fetchedAt).toBe(good.fetchedAt);
    expect(await new GitCli().resolveRef(down.path, "main")).toBe(goodSha);

    currentToken = "revoked-token";
    const unauth = await m.ensureUpToDate(req());
    currentToken = TOKEN;
    expect(unauth).toMatchObject({ stale: true, staleReason: "auth" });
    expect(await new GitCli().resolveRef(unauth.path, "main")).toBe(goodSha);

    const recovered = await m.ensureUpToDate(req());
    expect(recovered.stale).toBe(false);
    expect(await new GitCli().resolveRef(recovered.path, "main")).not.toBe(goodSha);
  });

  it("with no copy yet, a failed clone throws a bounded error and leaves nothing behind", async () => {
    const m = mirror();
    const other = "33333333-3333-4333-8333-333333333333";
    await expect(m.ensureUpToDate(req({ mirrorId: other, repo: "missing" }))).rejects.toMatchObject({ name: "MirrorError", reason: "not_found" });
    expect(await readdir(path.join(root, TENANT))).not.toEqual(expect.arrayContaining([expect.stringContaining(other)]));
  });

  it("refuses a repo over the size cap without touching an existing mirror, and a tenant over its quota", async () => {
    const big = "44444444-4444-4444-8444-444444444444";
    await expect(mirror({ maxRepoBytes: 100 }).ensureUpToDate(req({ mirrorId: big }))).rejects.toMatchObject({ reason: "too_large" });
    expect((await readdir(path.join(root, TENANT))).some((n) => n.includes(big))).toBe(false);
    await expect(mirror({ maxTenantBytes: 1 }).ensureUpToDate(req({ mirrorId: big }))).rejects.toMatchObject({ reason: "quota" });
  });

  it("removing a source deletes its mirror, is repeatable, and leaves others alone", async () => {
    const m = mirror();
    const a = "55555555-5555-4555-8555-555555555555";
    const kept = await m.ensureUpToDate(req());
    await m.ensureUpToDate(req({ mirrorId: a }));
    await m.remove(TENANT, a);
    await m.remove(TENANT, a);
    expect((await readdir(path.join(root, TENANT))).filter((n) => n.startsWith(a))).toEqual([]);
    expect((await stat(kept.path)).isDirectory()).toBe(true);
  });

  it("repoints a source at another repo by recloning, never mixing the two", async () => {
    const id = "66666666-6666-4666-8666-666666666666";
    const g = await gh.createRepo("acme", "gadgets", "main", { "G.md": "g\n" });
    expect(g).toBeDefined();
    const m = mirror();
    await m.ensureUpToDate(req({ mirrorId: id }));
    const r = await m.ensureUpToDate(req({ mirrorId: id, repo: "gadgets" }));
    expect(await new GitCli().listTree(r.path, "main")).toEqual([expect.objectContaining({ path: "G.md" })]);
  });

  it("hostile inputs never reach git", async () => {
    const m = mirror();
    for (const bad of [
      req({ owner: "a/b" }), req({ owner: "user:pw@evil.example" }), req({ repo: ".." }), req({ repo: "x?y" }), req({ branch: "--upload-pack=sh" }),
      req({ branch: "a..b" }), req({ tenantId: "../x" }), req({ mirrorId: "not-a-uuid" }),
    ]) {
      await expect(m.ensureUpToDate(bad)).rejects.toBeInstanceOf(MirrorError);
    }
  });

  it("does not leak the token to the environment of this process", async () => {
    expect(JSON.stringify(process.env)).not.toContain(TOKEN);
    expect((await run("git", ["--version"])).stdout).toMatch(/git version/);
  });
});

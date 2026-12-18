// Phase 7C law (plan-project-onboarding.md "Laws", 7C; always runs, no database): after any sequence of remote commits,
// outages, revoked credentials, restarts and removals, a successful fetch makes the mirror match the remote; a failed fetch
// keeps the last good copy exactly; no token is ever on disk; a removed source leaves no mirror. The REAL GitRepoMirror runs
// real git against a local git smart-HTTP server standing in for github.com (it checks the Basic credential and can be made
// to fail). A "restart" builds a fresh GitRepoMirror over the same root, so nothing may live only in memory.
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { GitCli } from "../packages/connectors/code/src/adapters/git-cli.ts";
import { GitRepoMirror } from "../packages/connectors/code/src/adapters/git-repo-mirror.ts";
import { startFakeGitHub, type FakeGitHub } from "../packages/connectors/code/src/adapters/git-http-server-test-support.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SRC = "22222222-2222-4222-8222-222222222222";
const GOOD = "ghs_law_token_VALUE_good";
const REVOKED = "ghs_law_token_VALUE_revoked";

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}

class RepoMirrorLaw extends Law {
  gh!: FakeGitHub;
  root!: string;
  commit!: (files: Record<string, string>, message?: string) => Promise<string>;
  mirror!: GitRepoMirror;
  token = GOOD;
  remoteSha = "";
  /** the sha the mirror last held after a success; undefined = never mirrored (or removed) */
  held: string | undefined;
  removed = false;
  problems: string[] = [];
  n = 0;

  given() {}
  override runs() { return 30; }
  override maxActions() { return 9; }

  private build() {
    return new GitRepoMirror({ root: this.root, credentials: { tokenFor: async () => this.token }, origin: this.gh.origin, allowHttp: true, limits: { minFetchIntervalMs: 0 } });
  }

  override async beforeRun() {
    this.gh = await startFakeGitHub(GOOD);
    const repo = await this.gh.createRepo("acme", "widgets", "main", { "README.md": "0\n" });
    this.commit = repo.commit;
    this.root = await mkdtemp(path.join(tmpdir(), "mirror-law-"));
    this.mirror = this.build();
    this.token = GOOD;
    this.held = undefined;
    this.removed = false;
    this.problems = [];
    this.n = 0;
    this.remoteSha = await new GitCli().resolveRef(path.join(this.gh.root, "acme", "widgets.git"), "main");
  }
  override async afterRun() {
    await this.gh.close();
    await rm(this.root, { recursive: true, force: true });
  }

  private async mirrorSha(): Promise<string | undefined> {
    return new GitCli().resolveRef(path.join(this.root, TENANT, `${SRC}.git`), "main").then((s) => s, () => undefined);
  }

  actions() {
    return [
      action("commit", {}, async () => {
        this.remoteSha = await this.commit({ [`f${++this.n}.txt`]: `${this.n}\n` }, `c${this.n}`);
      }),
      action("outage", { on: Gen.bool() }, async ({ on }) => {
        this.gh.failWith = on ? 503 : undefined;
      }),
      action("credential", { good: Gen.bool() }, async ({ good }) => {
        this.token = good ? GOOD : REVOKED;
      }),
      action("restart", {}, async () => {
        this.mirror = this.build();
      }),
      action("remove", {}, async () => {
        await this.mirror.remove(TENANT, SRC);
        this.held = undefined;
        this.removed = true;
        if (await stat(path.join(this.root, TENANT, `${SRC}.git`)).then(() => true, () => false)) this.problems.push("a removed source left its mirror on disk");
      }),
      action("fetch", {}, async () => {
        const before = this.held;
        const healthy = this.gh.failWith === undefined && this.token === GOOD;
        const result = await this.mirror.ensureUpToDate({ tenantId: TENANT, mirrorId: SRC, owner: "acme", repo: "widgets", branch: "main", credentialRef: {} }).catch((e: unknown) => e);
        this.removed = false;
        const onDisk = await this.mirrorSha();
        if (result instanceof Error) {
          // only allowed with no copy to serve, and then nothing may be left half-written
          if (before !== undefined) this.problems.push(`a failed fetch threw although a good copy existed (${result.message})`);
          if (onDisk !== undefined) this.problems.push("a failed first clone left a mirror behind");
          if (healthy) this.problems.push(`a healthy fetch failed: ${result.message}`);
          return;
        }
        if (healthy) {
          if (result.stale) this.problems.push("a healthy fetch reported stale");
          if (onDisk !== this.remoteSha) this.problems.push(`after a successful fetch the mirror holds ${onDisk} but the remote is ${this.remoteSha}`);
          this.held = onDisk;
        } else {
          if (!result.stale) this.problems.push("an unhealthy fetch reported success");
          if (onDisk !== before) this.problems.push(`a failed fetch changed the last good copy (${before} -> ${onDisk})`);
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
    // no token anywhere under the tenant's mirror directory, in any file, at any point
    for (const file of await filesUnder(path.join(this.root, TENANT))) {
      const text = (await readFile(file)).toString("latin1");
      for (const secret of [GOOD, REVOKED, Buffer.from(`x-access-token:${GOOD}`).toString("base64"), Buffer.from(`x-access-token:${REVOKED}`).toString("base64")]) {
        c.verify(!text.includes(secret), `a credential is on disk in ${path.relative(this.root, file)}`);
      }
    }
    if (this.removed) c.verify((await this.mirrorSha()) === undefined, "a removed source still has a mirror");
  }
}

lawTest(() => new RepoMirrorLaw());

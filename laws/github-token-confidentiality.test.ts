// Phase 7D law (plan-project-onboarding.md "Laws", 7D; always runs, no database): a pasted token is never in any response
// shape, stored config, log line or thrown error; a deleted or replaced token is never used again. The REAL
// ProjectAdminService, CodeSourceDescriptor, GithubRepoSourceDescriptor, AesGcmSecretProtector and ProjectRepoTokenSource run
// over the in-memory project store (fakes only at ports). Every token ever pasted is remembered; after every step the
// serialised results of every read the management plane offers, the stored config, and everything the capturing logger saw
// must hold none of them. "Used" is what the token source hands to the mirror: after a source's token is replaced or the
// source/project is gone, the old value must never come back.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { CodeSourceDescriptor } from "../packages/projects/src/app/code-source-descriptor.ts";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "../packages/projects/src/app/github-test-support.ts";
import { GithubRepoSourceDescriptor } from "../packages/projects/src/app/github-repo-source-descriptor.ts";
import { GithubTokenService } from "../packages/projects/src/app/github-token-service.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { ProjectRepoTokenSource } from "../packages/projects/src/app/repo-token-source.ts";
import { fakeDiscovery, fakeRealpath, InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";

const T = "t-0";
const tokenOf = (n: number) => `github_pat_11LAW${String(n).padStart(4, "0")}${"x".repeat(30)}`;
const input = (repo: string, token: string) => ({ source: "code", config: { origin: "github", auth: "pat", owner: "acme", repo, token }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });

interface Live { projectId: string; sourceId: string; repo: string; current: string }

class TokenConfidentialityLaw extends Law {
  service!: ProjectAdminService;
  store!: InMemoryProjectStore;
  source!: ProjectRepoTokenSource;
  logs: string[] = [];
  pasted: string[] = [];
  /** tokens that must never be handed to the mirror again */
  retired = new Set<string>();
  live: Live[] = [];
  problems: string[] = [];
  n = 0;

  given() {
    this.store = new InMemoryProjectStore();
    this.logs = [];
    this.pasted = [];
    this.retired = new Set();
    this.live = [];
    this.problems = [];
    this.n = 0;
    const connections = new InMemoryGithubConnectionStore();
    const api = new FakeGithubApi();
    const tokens = new GithubTokenService({ store: connections, api, signer: { sign: async () => "j" } });
    const github = new GithubRepoSourceDescriptor({ connections, tokens, api, isValidGlob: () => true, patEnabled: true });
    const code = new CodeSourceDescriptor({ allowedRoots: () => [], realpath: fakeRealpath([]), discovery: fakeDiscovery({}), isValidGlob: () => true, github });
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 9) });
    this.service = new ProjectAdminService({
      store: this.store,
      descriptors: new Map([["code", code]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: new RecordingContainerPolicyClearer(),
      secrets: protector,
      mirrors: { remove: async () => undefined },
      logger: { warn: (...a: unknown[]) => void this.logs.push(JSON.stringify(a)), info: (...a: unknown[]) => void this.logs.push(JSON.stringify(a)), error: (...a: unknown[]) => void this.logs.push(JSON.stringify(a)) },
    } as ConstructorParameters<typeof ProjectAdminService>[0]);
    this.source = new ProjectRepoTokenSource({ tokens, store: this.store, protector });
  }
  override runs() { return 60; }
  override maxActions() { return 16; }

  private pick(i: number) { return this.live[i % Math.max(this.live.length, 1)]; }
  private fresh() { const t = tokenOf(++this.n); this.pasted.push(t); return t; }

  actions() {
    return [
      action("create", { bad: Gen.int(0, 3) }, async ({ bad }) => {
        const classic = "ghp_0123456789abcdefghijklmnopqrstuvwxyz"; // a classic token must be refused
        const tokens = [bad === 0 ? classic : this.fresh(), this.fresh()];
        if (bad === 0) this.pasted.push(classic);
        const repos = [`r${++this.n}`, `r${++this.n}`];
        const made = await this.service.create({ tenantId: T, name: `p${this.n}`, policy: { llmEnrichment: false }, sources: repos.map((r, k) => input(r, tokens[k]!)) }).catch((e: unknown) => {
          this.logs.push(String(e instanceof Error ? e.message : e)); // a thrown error is as visible as a log line
          return undefined;
        });
        if (made) made.sources.forEach((src, k) => this.live.push({ projectId: made.project.id, sourceId: src.id, repo: repos[k]!, current: tokens[k]! }));
        else if (bad !== 0) this.problems.push("a valid token was refused");
      }),
      action("replace", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.repo, token).config });
        this.retired.add(l.current);
        l.current = token;
      }),
      action("removeSource", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const siblings = this.live.filter((y) => y.projectId === l.projectId).length;
        const ok = await this.service.removeSource(T, l.projectId, l.sourceId).then(() => true, (e: unknown) => (this.logs.push(String(e)), false));
        if (ok !== siblings > 1) this.problems.push(`removeSource ${ok ? "succeeded" : "failed"} with ${siblings} source(s) in the project`);
        if (!ok) return;
        this.retired.add(l.current);
        this.live = this.live.filter((x) => x !== l);
      }),
      action("deleteProject", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        await this.service.delete(T, l.projectId, { purge: false }).catch((e: unknown) => this.logs.push(String(e)));
        for (const x of this.live.filter((y) => y.projectId === l.projectId)) this.retired.add(x.current);
        this.live = this.live.filter((x) => x.projectId !== l.projectId);
      }),
      action("use", {}, async () => {
        for (const l of this.live) {
          const handed = await this.source.tokenFor({ tenantId: T, sourceId: l.sourceId, config: { auth: "pat" } });
          if (handed !== l.current) this.problems.push(`the mirror was handed a token that is not ${l.repo}'s current one`);
        }
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
    const seen: string[] = [JSON.stringify(await this.service.list(T)), ...this.logs, JSON.stringify([...this.store.sources.values()])];
    for (const l of this.live) seen.push(JSON.stringify(await this.service.get(T, l.projectId)));
    for (const t of this.pasted) {
      for (const text of seen) c.verify(!text.includes(t), `a pasted token appears in a response, stored config or log: ${text.slice(0, 80)}`);
    }
    // a retired token is never what the mirror gets: for each removed source there is no secret row left at all
    c.verify(this.store.secrets.size === this.live.length, `${this.store.secrets.size} stored tokens for ${this.live.length} live sources: a deleted token is still stored`);
    for (const l of this.live) {
      const handed = await this.source.tokenFor({ tenantId: T, sourceId: l.sourceId, config: { auth: "pat" } });
      c.verify(!this.retired.has(handed), "a deleted or replaced token was handed to the mirror again");
    }
  }
}

lawTest(() => new TokenConfidentialityLaw());

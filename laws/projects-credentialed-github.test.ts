// Phase 8D law (plan-projects-phase8.md "Laws": Confidentiality, Keep-secret, and the tenant half of Isolation; no database):
// a GitHub issues token pasted into a project source is never in any response shape, stored config, log line or thrown error, after
// any sequence of create / replace / blank-update / probe-refusal / remove / delete. The resolver the connector reads through
// hands out exactly the source's CURRENT token (a blank update keeps it, a replace swaps it, a removed or deleted source's
// token never comes back), and another tenant's source with the same repo id never yields this tenant's token. The REAL
// ProjectAdminService, GithubIssuesSourceDescriptor, AesGcmSecretProtector, ProjectSourceCredentialOpener and ProjectGitHubIssuesResolver
// run over the in-memory project store (fakes only at ports: the live probe and the store).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ProjectGitHubIssuesResolver } from "../apps/server/src/projects-runtime/project-github-issues-resolver.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { GithubIssuesSourceDescriptor } from "../packages/projects/src/app/github-issues-source-descriptor.ts";
import { ProjectSourceCredentialOpener } from "../packages/projects/src/app/source-credential-opener.ts";
import { InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";

const T = "t-0";
const U = "t-1";
const tokenOf = (n: number) => `github_pat_LAW${String(n).padStart(4, "0")}_${"x".repeat(24)}`;
const repoOf = (n: number) => `acme/repo${n}`;
const input = (repo: string, token: string) => ({ source: "github", config: { repo: repo, ...(token ? { token } : {}) }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });

interface Live { projectId: string; sourceId: string; repo: string; current: string }

class GithubIssuesCredentialLaw extends Law {
  service!: ProjectAdminService;
  store!: InMemoryProjectStore;
  resolver!: ProjectGitHubIssuesResolver;
  protector!: AesGcmSecretProtector;
  logs: string[] = [];
  pasted: string[] = [];
  retired = new Set<string>();
  live: Live[] = [];
  /** tokens sealed for the OTHER tenant's source on a repo id this tenant also uses */
  otherTenant = new Map<string, string>();
  refuseNext = false;
  problems: string[] = [];
  n = 0;

  given() {
    this.store = new InMemoryProjectStore();
    this.logs = [];
    this.pasted = [];
    this.retired = new Set();
    this.live = [];
    this.otherTenant = new Map();
    this.refuseNext = false;
    this.problems = [];
    this.n = 0;
    const protector = (this.protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 9) }));
    const descriptor = new GithubIssuesSourceDescriptor({ probe: { probe: async () => (this.refuseNext ? "refused" : "ok") } });
    const log = (...a: unknown[]) => void this.logs.push(JSON.stringify(a));
    this.service = new ProjectAdminService({
      store: this.store,
      descriptors: new Map([["github", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: new RecordingContainerPolicyClearer(),
      secrets: protector,
      logger: { warn: log, info: log, error: log },
    } as ConstructorParameters<typeof ProjectAdminService>[0]);
    this.resolver = new ProjectGitHubIssuesResolver({
      activeSources: async () => [...this.store.sources.values()].filter((s) => s.status === "active"),
      opener: new ProjectSourceCredentialOpener({ store: this.store, protector }),
    });
  }
  override runs() { return 60; }
  override maxActions() { return 16; }

  private pick(i: number) { return this.live[i % Math.max(this.live.length, 1)]; }
  private fresh() { const t = tokenOf(++this.n); this.pasted.push(t); return t; }
  private note(e: unknown) { this.logs.push(String(e instanceof Error ? e.message : e)); }

  actions() {
    return [
      action("create", { bad: Gen.int(0, 3) }, async ({ bad }) => {
        const repo = repoOf(++this.n);
        const token = bad === 0 ? "ghp_classic_token_must_be_refused_0123456789" : this.fresh();
        if (bad === 0) this.pasted.push(token);
        this.refuseNext = bad === 1;
        if (bad === 1) this.pasted.push(token);
        const made = await this.service.create({ tenantId: T, name: `p${this.n}`, policy: { llmEnrichment: false }, sources: [input(repo, token)] }).catch((e: unknown) => (this.note(e), undefined));
        this.refuseNext = false;
        if (made) {
          if (bad <= 1) this.problems.push("a classic token or a probe-refused token was accepted");
          this.live.push({ projectId: made.project.id, sourceId: made.sources[0]!.id, repo, current: token });
        } else if (bad > 1) this.problems.push("a valid token was refused");
      }),
      action("replace", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.repo, token).config });
        this.retired.add(l.current);
        l.current = token;
      }),
      action("replaceRefused", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        this.refuseNext = true;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.repo, token).config }).then(() => true, (e: unknown) => (this.note(e), false));
        this.refuseNext = false;
        if (ok) this.problems.push("a refused replacement token was accepted");
      }),
      action("blankUpdate", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: { repo: l.repo.toUpperCase() } });
      }),
      action("moveRepoWithoutToken", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: { repo: repoOf(++this.n) } }).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok) this.problems.push("the repo of a source was changed, so its token could be pointed elsewhere");
      }),
      action("sameRepoOtherTenant", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        const made = await this.service.create({ tenantId: U, name: `u${++this.n}`, policy: { llmEnrichment: false }, sources: [input(l.repo, token)] }).catch((e: unknown) => (this.note(e), undefined));
        if (made) this.otherTenant.set(l.repo, token);
      }),
      action("removeSource", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const ok = await this.service.removeSource(T, l.projectId, l.sourceId).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok) return void (this.retired.add(l.current), (this.live = this.live.filter((x) => x !== l)));
      }),
      action("deleteProject", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        await this.service.delete(T, l.projectId, { purge: false }).catch((e: unknown) => this.note(e));
        for (const x of this.live.filter((y) => y.projectId === l.projectId)) this.retired.add(x.current);
        this.live = this.live.filter((x) => x.projectId !== l.projectId);
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
    const seen: string[] = [JSON.stringify(await this.service.list(T)), JSON.stringify(await this.service.list(U)), ...this.logs, JSON.stringify([...this.store.sources.values()])];
    for (const l of this.live) seen.push(JSON.stringify(await this.service.get(T, l.projectId)));
    for (const t of this.pasted) {
      for (const text of seen) c.verify(!text.includes(t), `a pasted token appears in a response, stored config or log: ${text.slice(0, 80)}`);
    }
    for (const l of this.live) {
      const handed = (await this.resolver.resolve(T, l.repo))?.apiToken;
      c.verify(handed === l.current, `the resolver did not hand ${l.repo}'s current token`);
      c.verify(!this.retired.has(handed ?? ""), "a deleted or replaced token was handed out again");
      const theirs = this.otherTenant.get(l.repo);
      if (theirs) c.verify(handed !== theirs, "another tenant's token was handed out");
    }
    // the sealed token is bound to the issues kind: the `code` source's pasted-token kind can never open it (AAD)
    for (const l of this.live) {
      const sealed = await this.store.getSourceSecret(T, l.sourceId);
      c.verify(sealed !== undefined, "a live source has no sealed token");
      if (sealed) await this.protector.open(sealed, { tenantId: T, recordId: l.sourceId, kind: "github_pat" }).then(() => c.verify(false, "the issues token opened as a code-source token"), () => undefined);
    }
    // a repo only the OTHER tenant still has resolves to nothing for this tenant (its token is never handed across)
    for (const [repo, theirs] of this.otherTenant) {
      if (this.live.some((l) => l.repo === repo)) continue;
      const handed = (await this.resolver.resolve(T, repo))?.apiToken;
      c.verify(handed === undefined, `tenant ${T} was handed a token for ${repo}, which only ${U} has`);
      c.verify((await this.resolver.resolve(U, repo))?.apiToken === theirs, `${U} lost its own token for ${repo}`);
    }
    for (const t of this.retired) {
      for (const l of this.live) c.verify((await this.resolver.resolve(T, l.repo))?.apiToken !== t, "a retired token came back");
    }
  }
}

lawTest(() => new GithubIssuesCredentialLaw());

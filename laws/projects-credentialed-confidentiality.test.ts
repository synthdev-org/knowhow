// Phase 8B law (plan-projects-phase8.md "Laws": Confidentiality, Keep-secret, and the tenant half of Isolation; no database):
// a Slack bot token pasted into a project source is never in any response shape, stored config, log line or thrown error, after
// any sequence of create / replace / blank-update / probe-refusal / remove / delete. The resolver the connector reads through
// hands out exactly the source's CURRENT token (a blank update keeps it, a replace swaps it, a removed or deleted source's
// token never comes back), and another tenant's source with the same channel id never yields this tenant's token. The REAL
// ProjectAdminService, SlackSourceDescriptor, AesGcmSecretProtector, ProjectSourceCredentialOpener and ProjectSlackResolver
// run over the in-memory project store (fakes only at ports: the live probe and the store).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { ProjectSlackResolver } from "../apps/server/src/projects-runtime/project-slack-resolver.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { SlackSourceDescriptor } from "../packages/projects/src/app/slack-source-descriptor.ts";
import { ProjectSourceCredentialOpener } from "../packages/projects/src/app/source-credential-opener.ts";
import { InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";

const T = "t-0";
const U = "t-1";
const tokenOf = (n: number) => `xoxb-LAW${String(n).padStart(4, "0")}-${"x".repeat(24)}`;
const channelOf = (n: number) => `C${String(n).padStart(10, "0")}`;
const input = (channel: string, token: string) => ({ source: "slack", config: { channelId: channel, ...(token ? { token } : {}) }, scopes: ["eng"], trustTier: 2 as const, sensitivity: "internal" as const });

interface Live { projectId: string; sourceId: string; channel: string; current: string }

class SlackCredentialLaw extends Law {
  service!: ProjectAdminService;
  store!: InMemoryProjectStore;
  resolver!: ProjectSlackResolver;
  logs: string[] = [];
  pasted: string[] = [];
  retired = new Set<string>();
  live: Live[] = [];
  /** tokens sealed for the OTHER tenant's source on a channel id this tenant also uses */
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
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 9) });
    const descriptor = new SlackSourceDescriptor({ probe: { probe: async () => (this.refuseNext ? "refused" : "ok") } });
    const log = (...a: unknown[]) => void this.logs.push(JSON.stringify(a));
    this.service = new ProjectAdminService({
      store: this.store,
      descriptors: new Map([["slack", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: new RecordingContainerPolicyClearer(),
      secrets: protector,
      logger: { warn: log, info: log, error: log },
    } as ConstructorParameters<typeof ProjectAdminService>[0]);
    this.resolver = new ProjectSlackResolver({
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
        const channel = channelOf(++this.n);
        const token = bad === 0 ? "xoxp-user-token-must-be-refused-0123456789" : this.fresh();
        if (bad === 0) this.pasted.push(token);
        this.refuseNext = bad === 1;
        if (bad === 1) this.pasted.push(token);
        const made = await this.service.create({ tenantId: T, name: `p${this.n}`, policy: { llmEnrichment: false }, sources: [input(channel, token)] }).catch((e: unknown) => (this.note(e), undefined));
        this.refuseNext = false;
        if (made) {
          if (bad <= 1) this.problems.push("a user token or a probe-refused token was accepted");
          this.live.push({ projectId: made.project.id, sourceId: made.sources[0]!.id, channel, current: token });
        } else if (bad > 1) this.problems.push("a valid token was refused");
      }),
      action("replace", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.channel, token).config });
        this.retired.add(l.current);
        l.current = token;
      }),
      action("replaceRefused", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        this.refuseNext = true;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.channel, token).config }).then(() => true, (e: unknown) => (this.note(e), false));
        this.refuseNext = false;
        if (ok) this.problems.push("a refused replacement token was accepted");
      }),
      action("blankUpdate", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: { channelId: l.channel, digestGranularity: "week" } });
      }),
      action("moveChannelWithoutToken", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: { channelId: channelOf(++this.n) } }).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok) this.problems.push("the channel of a source was changed, so its token could be pointed elsewhere");
      }),
      action("sameChannelOtherTenant", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        const made = await this.service.create({ tenantId: U, name: `u${++this.n}`, policy: { llmEnrichment: false }, sources: [input(l.channel, token)] }).catch((e: unknown) => (this.note(e), undefined));
        if (made) this.otherTenant.set(l.channel, token);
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
      const handed = (await this.resolver.resolve(T, l.channel))?.botToken;
      c.verify(handed === l.current, `the resolver did not hand ${l.channel}'s current token`);
      c.verify(!this.retired.has(handed ?? ""), "a deleted or replaced token was handed out again");
      const theirs = this.otherTenant.get(l.channel);
      if (theirs) c.verify(handed !== theirs, "another tenant's token was handed out");
    }
    // a channel only the OTHER tenant still has resolves to nothing for this tenant (its token is never handed across)
    for (const [channel, theirs] of this.otherTenant) {
      if (this.live.some((l) => l.channel === channel)) continue;
      const handed = (await this.resolver.resolve(T, channel))?.botToken;
      c.verify(handed === undefined, `tenant ${T} was handed a token for ${channel}, which only ${U} has`);
      c.verify((await this.resolver.resolve(U, channel))?.botToken === theirs, `${U} lost its own token for ${channel}`);
    }
    for (const t of this.retired) {
      for (const l of this.live) c.verify((await this.resolver.resolve(T, l.channel))?.botToken !== t, "a retired token came back");
    }
  }
}

lawTest(() => new SlackCredentialLaw());

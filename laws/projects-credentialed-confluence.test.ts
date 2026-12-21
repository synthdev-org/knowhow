// Phase 8C law (plan-projects-phase8.md "Laws": Confidentiality, Keep-secret, SSRF; no database): an API token pasted into a
// Confluence project source (a) is never in any response shape, stored config, log line or thrown error; (b) is handed to the
// connector's resolver only as the source's CURRENT token and only for its own tenant; (c) is kept by a blank update only
// while the (normalised) baseUrl and email are unchanged, and a changed host without a fresh token is refused; (d) can never
// be sent to a hostile host: hostile baseUrls are refused at write, and a hostile row planted directly in the store (stored
// rows are not trusted) is refused at fetch by the REAL guarded fetch, which makes no request. The REAL ProjectAdminService,
// ConfluenceSourceDescriptor, AesGcmSecretProtector, opener, ProjectConfluenceResolver, ConfluenceConnector and
// createConfluenceGuard run over the in-memory store; fakes only at ports (the probe, the store, the network).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll } from "vitest";

import { ConfluenceConnector } from "../packages/connectors/confluence/src/index.ts";
import { createConfluenceGuard } from "../apps/server/src/projects-runtime/guarded-fetch.ts";
import { ProjectConfluenceResolver } from "../apps/server/src/projects-runtime/project-confluence-resolver.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ConfluenceSourceDescriptor } from "../packages/projects/src/app/confluence-source-descriptor.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { ProjectSourceCredentialOpener } from "../packages/projects/src/app/source-credential-opener.ts";
import { InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";

const T = "t-0";
const U = "t-1";
const GOOD = "https://wiki.example.test/wiki";
const OTHER_GOOD = "https://other.example.test";
const HOSTILE = [
  "https://127.0.0.1/wiki",
  "https://10.1.2.3",
  "https://169.254.169.254/latest",
  "https://[::1]/",
  "http://wiki.example.test",
  "https://user:pw@wiki.example.test",
  "https://wiki.example.test/?x=1",
  "https://wiki.example.test/#f",
];
const tokenOf = (n: number) => `atl-LAW${String(n).padStart(4, "0")}-${"x".repeat(20)}`;
const keyOf = (n: number) => `K${String(n).padStart(4, "0")}`;
const input = (key: string, baseUrl: string, token: string, email?: string) => ({
  source: "confluence",
  config: { baseUrl, spaceKey: key, ...(email ? { email } : {}), ...(token ? { token } : {}) },
  scopes: ["eng"],
  trustTier: 2 as const,
  sensitivity: "internal" as const,
});

interface Live { projectId: string; sourceId: string; key: string; baseUrl: string; email?: string; current: string }

class ConfluenceCredentialLaw extends Law {
  service!: ProjectAdminService;
  store!: InMemoryProjectStore;
  resolver!: ProjectConfluenceResolver;
  logs: string[] = [];
  pasted: string[] = [];
  retired = new Set<string>();
  live: Live[] = [];
  otherTenant = new Map<string, string>();
  problems: string[] = [];
  requested: string[] = [];
  n = 0;

  given() {
    this.store = new InMemoryProjectStore();
    this.logs = [];
    this.pasted = [];
    this.retired = new Set();
    this.live = [];
    this.otherTenant = new Map();
    this.problems = [];
    this.requested = [];
    this.n = 0;
    // The network: records every request that gets past the guard; the guard itself is the real one.
    globalThis.fetch = (async (input: RequestInfo | URL) => (this.requested.push(String(input)), new Response("{}", { status: 200 }))) as typeof fetch;
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 9) });
    const allow = (url: URL) => url.protocol === "https:" && url.hostname.endsWith(".example.test");
    const descriptor = new ConfluenceSourceDescriptor({ probe: { probe: async () => "ok" }, isAllowedHost: async (url) => allow(url) });
    const log = (...a: unknown[]) => void this.logs.push(JSON.stringify(a));
    this.service = new ProjectAdminService({
      store: this.store,
      descriptors: new Map([["confluence", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: new RecordingContainerPolicyClearer(),
      secrets: protector,
      logger: { warn: log, info: log, error: log },
    } as ConstructorParameters<typeof ProjectAdminService>[0]);
    this.resolver = new ProjectConfluenceResolver({
      activeSources: async () => [...this.store.sources.values()].filter((s) => s.status === "active"),
      opener: new ProjectSourceCredentialOpener({ store: this.store, protector }),
    });
  }
  override runs() { return 60; }
  override maxActions() { return 16; }

  private pick(i: number) { return this.live[i % Math.max(this.live.length, 1)]; }
  private fresh() { const t = tokenOf(++this.n); this.pasted.push(t); return t; }
  private note(e: unknown) { this.logs.push(String(e instanceof Error ? e.message : e)); }
  private connector() { return new ConfluenceConnector(this.resolver, undefined, createConfluenceGuard({ allowPrivateNetwork: false }).guardedFetch); }

  actions() {
    return [
      action("create", { email: Gen.int(0, 1) }, async ({ email }) => {
        const key = keyOf(++this.n);
        const token = this.fresh();
        const addr = email ? "a@b.co" : undefined;
        const made = await this.service.create({ tenantId: T, name: `p${this.n}`, policy: { llmEnrichment: false }, sources: [input(key, GOOD, token, addr)] }).catch((e: unknown) => (this.note(e), undefined));
        if (!made) return void this.problems.push("a valid source was refused");
        this.live.push({ projectId: made.project.id, sourceId: made.sources[0]!.id, key, baseUrl: GOOD, email: addr, current: token });
      }),
      action("createHostile", { h: Gen.int(0, HOSTILE.length - 1) }, async ({ h }) => {
        const token = this.fresh();
        const made = await this.service.create({ tenantId: T, name: `h${++this.n}`, policy: { llmEnrichment: false }, sources: [input(keyOf(++this.n), HOSTILE[h]!, token)] }).catch((e: unknown) => (this.note(e), undefined));
        if (made) this.problems.push(`a hostile baseUrl was accepted: ${HOSTILE[h]}`);
      }),
      action("replace", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.key, l.baseUrl, token, l.email).config });
        this.retired.add(l.current);
        l.current = token;
      }),
      action("blankUpdateSameHost", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        // cosmetically different, semantically the same host: must keep the token
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: { ...input(l.key.toLowerCase(), "https://WIKI.example.test:443/wiki/", "", l.email).config } }).then(() => true, (e: unknown) => (this.note(e), false));
        if (!ok) this.problems.push("a cosmetic baseUrl edit forced a re-paste");
      }),
      action("moveHostWithoutToken", { i: Gen.int(0, 5), to: Gen.int(0, HOSTILE.length) }, async ({ i, to }) => {
        const l = this.pick(i);
        if (!l) return;
        const target = to === HOSTILE.length ? OTHER_GOOD : HOSTILE[to]!;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.key, target, "", l.email).config }).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok) this.problems.push("the host of a source was changed without a fresh token, so its token could be sent elsewhere");
      }),
      action("changeEmailWithoutToken", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const ok = await this.service.updateSource({ tenantId: T, projectId: l.projectId, sourceId: l.sourceId, config: input(l.key, l.baseUrl, "", "zzz@b.co").config }).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok && l.email !== "zzz@b.co") this.problems.push("the account of a source was changed without a fresh token");
      }),
      action("sameKeyOtherTenant", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const token = this.fresh();
        const made = await this.service.create({ tenantId: U, name: `u${++this.n}`, policy: { llmEnrichment: false }, sources: [input(l.key, GOOD, token)] }).catch((e: unknown) => (this.note(e), undefined));
        if (made) this.otherTenant.set(l.key, token);
      }),
      action("plantHostileRow", { h: Gen.int(0, HOSTILE.length - 1) }, async ({ h }) => {
        // A row the descriptor would refuse, written straight into the store: the fetch path must not trust it.
        const token = this.fresh();
        const made = await this.service.create({ tenantId: T, name: `x${++this.n}`, policy: { llmEnrichment: false }, sources: [input(keyOf(++this.n), GOOD, token)] });
        const row = this.store.sources.get(made.sources[0]!.id)!;
        this.store.sources.set(row.id, { ...row, config: { ...row.config, baseUrl: HOSTILE[h]! } });
        const before = this.requested.length;
        const error = await this.connector().fetchAll({ tenantId: T, containerKey: row.containerKey, cursor: null, limit: 5 }).then(() => undefined, (e: unknown) => e as Error);
        if (!error) this.problems.push(`the connector fetched a hostile stored baseUrl: ${HOSTILE[h]}`);
        if (this.requested.slice(before).length > 0) this.problems.push(`a request reached the network for ${HOSTILE[h]}`);
        if (error) this.note(error);
        this.retired.add(token);
        await this.service.removeSource(T, made.project.id, row.id).catch((e: unknown) => this.note(e));
      }),
      action("removeSource", { i: Gen.int(0, 5) }, async ({ i }) => {
        const l = this.pick(i);
        if (!l) return;
        const ok = await this.service.removeSource(T, l.projectId, l.sourceId).then(() => true, (e: unknown) => (this.note(e), false));
        if (ok) return void (this.retired.add(l.current), (this.live = this.live.filter((x) => x !== l)));
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
    const seen: string[] = [JSON.stringify(await this.service.list(T)), JSON.stringify(await this.service.list(U)), ...this.logs, JSON.stringify([...this.store.sources.values()])];
    for (const l of this.live) seen.push(JSON.stringify(await this.service.get(T, l.projectId)));
    for (const t of this.pasted) for (const text of seen) c.verify(!text.includes(t), `a pasted token appears in a response, stored config or log: ${text.slice(0, 80)}`);
    for (const l of this.live) {
      const handed = (await this.resolver.resolve(T, l.key))?.apiToken;
      c.verify(handed === l.current, `the resolver did not hand ${l.key}'s current token`);
      c.verify(!this.retired.has(handed ?? ""), "a deleted or replaced token was handed out again");
      const theirs = this.otherTenant.get(l.key);
      if (theirs) c.verify(handed !== theirs, "another tenant's token was handed out");
      c.verify((await this.resolver.resolve(T, l.key))?.baseUrl === l.baseUrl, "the resolver handed the token with a different host than the one it was checked against");
    }
    for (const [key, theirs] of this.otherTenant) {
      if (this.live.some((l) => l.key === key)) continue;
      c.verify((await this.resolver.resolve(T, key))?.apiToken === undefined, `tenant ${T} was handed a token for ${key}, which only ${U} has`);
      c.verify((await this.resolver.resolve(U, key))?.apiToken === theirs, `${U} lost its own token for ${key}`);
    }
  }
}

// `check` may run after every action, so the network stub stays up for the whole file and is restored once at the end.
const realFetch = globalThis.fetch;
afterAll(() => void (globalThis.fetch = realFetch));

lawTest(() => new ConfluenceCredentialLaw());

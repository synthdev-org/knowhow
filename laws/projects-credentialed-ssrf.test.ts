// Phase 8C law (plan-projects-phase8.md "Laws", SSRF; no database, no real network): the host a Confluence API token is sent
// to is admin-chosen, so it is checked at WRITE time and again at FETCH time, with the same real guard. For every host in a
// catalogue (public, private, loopback, link-local, metadata, IPv6 and IPv4-mapped forms, a name that resolves to a mix, a name
// that does not resolve, non-https, userinfo, query, fragment) and with the operator's private-network flag on and off:
//   write : the REAL ProjectAdminService + ConfluenceSourceDescriptor + createConfluenceGuard accept exactly the hosts the
//           catalogue says; a refused write stores nothing, never reaches the probe, and its error is IDENTICAL (field,
//           reason, text) to the error of an allowed host whose probe says "unreachable" (no "blocked vs down" oracle) and
//           never contains the token or the host;
//   fetch : a row planted straight in the store (stored rows are not trusted) is fetched by the REAL ConfluenceConnector,
//           resolver, opener and guarded fetch: a refused host makes NO request (the token never leaves), an allowed host
//           receives requests only on its own origin, and a redirect is never followed (the Location is never requested and
//           the token is never sent there).
// Link-local and metadata addresses stay blocked even with the private-network flag. DNS is a table (node:dns/promises is
// replaced), the network is a recording stub; both sit at ports, everything between is the real code.
import { isIP } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, vi } from "vitest";

const DNS: Record<string, string[] | "nxdomain"> = {
  "wiki.public.test": ["93.184.216.34"],
  "wiki6.public.test": ["2606:2800:220:1:248:1893:25c8:1946"],
  "intranet.test": ["10.1.2.3"],
  "loop.test": ["127.0.0.1"],
  "loop6.test": ["::1"],
  "mapped.test": ["::ffff:10.0.0.1"],
  "ula.test": ["fd00::1"],
  "cgnat.test": ["100.64.0.1"],
  "meta.test": ["169.254.169.254"],
  "meta6.test": ["fe80::1"],
  "mixed.test": ["93.184.216.34", "10.0.0.9"],
  "mixed-meta.test": ["93.184.216.34", "169.254.169.254"],
  "gone.test": "nxdomain",
};
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    const fam = isIP(host);
    if (fam) return [{ address: host, family: fam }];
    const hit = DNS[host];
    if (!hit || hit === "nxdomain") throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return hit.map((address) => ({ address, family: isIP(address) }));
  },
}));

import { ConfluenceConnector } from "../packages/connectors/confluence/src/index.ts";
import { createConfluenceGuard } from "../apps/server/src/projects-runtime/guarded-fetch.ts";
import { ProjectConfluenceResolver } from "../apps/server/src/projects-runtime/project-confluence-resolver.ts";
import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { ConfluenceSourceDescriptor } from "../packages/projects/src/app/confluence-source-descriptor.ts";
import { ProjectAdminService } from "../packages/projects/src/app/project-admin-service.ts";
import { ProjectSourceCredentialOpener } from "../packages/projects/src/app/source-credential-opener.ts";
import { InMemoryProjectStore, RecordingContainerPolicyClearer } from "../packages/projects/src/app/test-support.ts";

const T = "t-0";
const TOKEN = "atl-SSRFLAW-0123456789abcdef";
/** `strict`/`lenient`: does the network guard accept the host without / with the operator's private-network flag? `shape`: the write is refused by URL shape alone (before any network check). */
/** `originOnly`: a stored row with a query or fragment still reaches only its (checked) host, so the fetch guard need not refuse it. */
interface Host { url: string; strict: boolean; lenient: boolean; shape?: true; originOnly?: true }
const H = (url: string, strict: boolean, lenient: boolean, shape?: true, originOnly?: true): Host => ({ url, strict, lenient, ...(shape ? { shape } : {}), ...(originOnly ? { originOnly } : {}) });
const HOSTS: Host[] = [
  H("https://wiki.public.test/wiki", true, true),
  H("https://wiki6.public.test", true, true),
  H("https://93.184.216.34/wiki", true, true),
  H("https://[2606:2800:220:1:248:1893:25c8:1946]/", true, true),
  H("https://10.1.2.3", false, true),
  H("https://172.16.0.1/wiki", false, true),
  H("https://192.168.1.1/wiki", false, true),
  H("https://127.0.0.1/wiki", false, true),
  H("https://[::1]/", false, true),
  H("https://[::ffff:10.0.0.1]/", false, true),
  H("https://100.64.0.1", false, true),
  H("https://intranet.test", false, true),
  H("https://loop.test", false, true),
  H("https://loop6.test", false, true),
  H("https://mapped.test", false, true),
  H("https://ula.test", false, true),
  H("https://cgnat.test", false, true),
  H("https://mixed.test", false, true), // ONE private answer taints the name
  H("https://169.254.169.254/latest", false, false),
  H("https://[fe80::1]/", false, false),
  H("https://[::ffff:169.254.169.254]/", false, false),
  H("https://meta.test", false, false),
  H("https://meta6.test", false, false),
  H("https://mixed-meta.test", false, false),
  H("https://gone.test", false, false), // does not resolve: fail closed
  H("http://wiki.public.test", false, false, true),
  H("http://10.1.2.3", false, false, true),
  H("https://user:pw@wiki.public.test", true, true, true),
  H("https://wiki.public.test/?x=1", true, true, true, true),
  H("https://wiki.public.test/#f", true, true, true, true),
];
const origin = (url: string) => new URL(url).origin;
const hostLabel = (h: Host) => h.url;

const input = (key: string, baseUrl: string) => ({
  source: "confluence",
  config: { baseUrl, spaceKey: key, token: TOKEN },
  scopes: ["eng"],
  trustTier: 2 as const,
  sensitivity: "internal" as const,
});
const view = (e: unknown) => {
  const x = e as { name?: string; message?: string; field?: string; reason?: string };
  return JSON.stringify([x.name, x.field, x.reason, x.message]);
};

type NetMode = "ok" | "redirect";
interface Req { url: string; auth: string | null }

class ConfluenceSsrfLaw extends Law {
  store!: InMemoryProjectStore;
  services!: Record<"strict" | "lenient", ProjectAdminService>;
  resolver!: ProjectConfluenceResolver;
  probeCalls: string[] = [];
  probeOutcome: "ok" | "unreachable" = "ok";
  requests: Req[] = [];
  mode: NetMode = "ok";
  leaked: { text: string; host: Host; refused: boolean }[] = [];
  problems: string[] = [];
  n = 0;

  given() {
    this.store = new InMemoryProjectStore();
    this.probeCalls = [];
    this.probeOutcome = "ok";
    this.requests = [];
    this.mode = "ok";
    this.leaked = [];
    this.problems = [];
    this.n = 0;
    // The network. It behaves like platform fetch for credentials in the URL, and records every request that gets past the guard.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      new Request(url); // throws TypeError for a URL with userinfo, like the real thing
      const auth = new Headers(init?.headers).get("authorization");
      this.requests.push({ url, auth });
      if (this.mode === "redirect") {
        const location = "https://wiki.public.test/elsewhere";
        // like platform fetch: only `redirect: "manual"` stops at the 3xx; anything else follows it, token header included
        if (init?.redirect !== "manual") this.requests.push({ url: location, auth });
        return init?.redirect !== "manual" ? new Response("{}", { status: 200 }) : new Response(null, { status: 302, headers: { location } });
      }
      return new Response(JSON.stringify({ results: [], _links: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 7) });
    const probe = { probe: async (p: { target: { baseUrl?: string } }) => (this.probeCalls.push(String(p.target.baseUrl)), this.probeOutcome) };
    const service = (allowPrivateNetwork: boolean) => {
      const guard = createConfluenceGuard({ allowPrivateNetwork });
      return new ProjectAdminService({
        store: this.store,
        descriptors: new Map([["confluence", new ConfluenceSourceDescriptor({ probe, isAllowedHost: guard.isAllowedHost })]]),
        reservedKeys: { list: async () => [] },
        containerPolicy: new RecordingContainerPolicyClearer(),
        secrets: protector,
      } as ConstructorParameters<typeof ProjectAdminService>[0]);
    };
    this.services = { strict: service(false), lenient: service(true) };
    this.resolver = new ProjectConfluenceResolver({
      activeSources: async () => [...this.store.sources.values()].filter((s) => s.status === "active"),
      opener: new ProjectSourceCredentialOpener({ store: this.store, protector }),
    });
  }
  override runs() { return 120; }
  override maxActions() { return 14; }

  private key() { return `K${String(++this.n).padStart(4, "0")}`; }
  private guardOk(h: Host, lenient: boolean) { return lenient ? h.lenient : h.strict; }
  private connector(lenient: boolean) { return new ConfluenceConnector(this.resolver, undefined, createConfluenceGuard({ allowPrivateNetwork: lenient }).guardedFetch); }
  private pick = (i: number) => HOSTS[i % HOSTS.length]!;

  /** The text an admin sees when an ALLOWED host's probe says "unreachable": what every refusal must look like. */
  private async referenceRefusal(lenient: boolean) {
    this.probeOutcome = "unreachable";
    const e = await this.services[lenient ? "lenient" : "strict"].create({ tenantId: T, name: `ref${++this.n}`, policy: { llmEnrichment: false }, sources: [input(this.key(), HOSTS[0]!.url)] }).then(() => undefined, (x: unknown) => x);
    this.probeOutcome = "ok";
    return e ? view(e) : undefined;
  }

  actions() {
    const host = Gen.int(0, HOSTS.length - 1);
    const flag = Gen.bool();
    return [
      action("write", { h: host, lenient: flag }, async ({ h, lenient }) => {
        const host = this.pick(h);
        const before = this.probeCalls.length;
        const rows = this.store.sources.size;
        const error = await this.services[lenient ? "lenient" : "strict"].create({ tenantId: T, name: `w${++this.n}`, policy: { llmEnrichment: false }, sources: [input(this.key(), host.url)] }).then(() => undefined, (x: unknown) => x);
        const want = !host.shape && this.guardOk(host, lenient);
        if (want && error) this.problems.push(`an allowed host was refused at write: ${hostLabel(host)} (lenient=${lenient})`);
        if (!want && !error) this.problems.push(`a forbidden host was accepted at write: ${hostLabel(host)} (lenient=${lenient})`);
        if (!want) {
          if (this.probeCalls.length !== before) this.problems.push(`the token was probed against a forbidden host: ${hostLabel(host)}`);
          if (this.store.sources.size !== rows) this.problems.push(`a forbidden host left a stored source: ${hostLabel(host)}`);
        }
        if (error) {
          const text = view(error);
          this.leaked.push({ text, host, refused: !want && !host.shape });
          if (text.includes(TOKEN)) this.problems.push("a write error contains the token");
          if (!host.shape && !(await this.sameAsUnreachable(text, lenient))) this.problems.push(`a blocked host is distinguishable from an unreachable one: ${hostLabel(host)}`);
        }
      }),
      action("fetchPlanted", { h: host, lenient: flag, redirect: Gen.bool() }, async ({ h, lenient, redirect }) => {
        const host = this.pick(h);
        // a valid row first, then the host swapped straight in the store: the fetch path must not trust what it reads
        const made = await this.services.lenient.create({ tenantId: T, name: `f${++this.n}`, policy: { llmEnrichment: false }, sources: [input(this.key(), HOSTS[0]!.url)] });
        const row = this.store.sources.get(made.sources[0]!.id)!;
        this.store.sources.set(row.id, { ...row, config: { ...row.config, baseUrl: host.url } });
        this.mode = redirect ? "redirect" : "ok";
        const before = this.requests.length;
        const error = await this.connector(lenient).fetchAll({ tenantId: T, containerKey: row.containerKey, cursor: null, limit: 5 }).then(() => undefined, (x: unknown) => x as Error);
        this.mode = "ok";
        const sent = this.requests.slice(before);
        const want = this.guardOk(host, lenient) && (!host.shape || host.originOnly === true);
        if (!want) {
          if (sent.length > 0) this.problems.push(`a request reached the network for a forbidden stored host: ${hostLabel(host)} (lenient=${lenient})`);
          if (!error) this.problems.push(`a forbidden stored host fetched without error: ${hostLabel(host)}`);
        } else {
          for (const r of sent) if (!r.url.startsWith(origin(host.url))) this.problems.push(`a request left the checked origin: ${r.url}`);
          if (redirect) {
            if (sent.length !== 1) this.problems.push(`a redirect was followed (${sent.length} requests) from ${hostLabel(host)}`);
            if (!error) this.problems.push(`a redirect response was treated as success from ${hostLabel(host)}`);
          } else if (error) this.problems.push(`an allowed stored host failed to fetch: ${hostLabel(host)}: ${String(error.message)}`);
        }
        if (error) this.leaked.push({ text: String(error.message), host, refused: !want && !host.shape });
        await this.services.lenient.removeSource(T, made.project.id, row.id).catch(() => undefined);
      }),
    ];
  }

  private async sameAsUnreachable(text: string, lenient: boolean) {
    const ref = await this.referenceRefusal(lenient);
    // The shared fields are the oracle's concern (same name, field, reason, text); only the type name may differ in no case.
    return ref === text;
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    for (const r of this.requests) c.verify(r.auth === null || !r.auth.includes(TOKEN) || /^https:\/\//.test(r.url), "the token was sent in clear");
    for (const { text, host, refused } of this.leaked) {
      c.verify(!text.includes(TOKEN), "the token appears in an error");
      // no oracle: an error never names the host it refused
      let name = "";
      try { name = new URL(host.url).hostname; } catch { /* unparseable: nothing to look for */ }
      c.verify(!refused || name === "" || !text.includes(name), `an error names the refused host ${name}`);
    }
  }
}

// `check` may run after every action, so the stub stays up for the whole file and is restored once at the end.
const realFetch = globalThis.fetch;
afterAll(() => void (globalThis.fetch = realFetch));

lawTest(() => new ConfluenceSsrfLaw());

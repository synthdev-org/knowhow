// Phase 8 wiring integration test: the REAL composed resolvers (composeProjectsRuntime), the REAL connectors, the REAL
// guarded Confluence fetch and the REAL runtime SyncContainer/ClearConnectorQuarantine, against ONE local node:http server
// that imitates the three APIs (no network, no database). Only the project store, the sealed-secret opener and the
// sync-state/ingest ports are in-memory fakes. Slack's and GitHub's hosts are fixed and the Confluence guard is https-only,
// so every outbound request is rewritten to the fake, with the host the client ASKED for recorded first.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { ConfluenceConnector, probeConfluenceContainer, staticConfluenceInstanceResolver } from "@knowhow/connectors-confluence";
import { GitHubConnector, staticGitHubInstanceResolver } from "@knowhow/connectors-github";
import { ClearConnectorQuarantine, StaticConnectorInstanceSource, SyncContainer, type Connector, type SyncState, type SyncStateStore } from "@knowhow/connectors-runtime";
import { SlackConnector, staticSlackInstanceResolver } from "@knowhow/connectors-slack";
import type { SourceCredentialOpener } from "@knowhow/projects";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeProjectsRuntime } from "./compose-projects-runtime.js";
import { createConfluenceGuard } from "./guarded-fetch.js";
import { FakeProjectStore, T1, T2 } from "./test-support.js";

interface Hit {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
}

const realFetch = globalThis.fetch;
const servers: Server[] = [];
let hits: Hit[] = [];
let askedHosts: string[] = [];
/** The one token each fake service currently accepts; anything else is that service's own 401 shape. */
let live: { slack: string; github: string; confluence: string };
let origin = "";
let hang = false;
let confluenceBodyBytes = 0;

const json = (res: ServerResponse, body: unknown, status = 200): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

function handler(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://fake");
  hits.push({ path: url.pathname, query: url.searchParams, headers: req.headers });
  if (hang) return;
  const bearer = req.headers.authorization;
  if (url.pathname === "/api/conversations.history") {
    return bearer === `Bearer ${live.slack}` ? json(res, { ok: true, messages: [], has_more: false }) : json(res, { ok: false, error: "invalid_auth" });
  }
  if (url.pathname.startsWith("/repos/")) return bearer === `Bearer ${live.github}` ? json(res, []) : json(res, { message: "Bad credentials" }, 401);
  if (url.pathname.endsWith("/rest/api/content/search")) {
    if (url.searchParams.get("cql")?.includes("REDIR")) {
      res.writeHead(302, { location: `${origin}/elsewhere` });
      return void res.end();
    }
    if (bearer !== `Bearer ${live.confluence}`) return json(res, { message: "no" }, 401);
    if (confluenceBodyBytes > 0) return json(res, { results: [], size: 0, start: 0, limit: 1, pad: "x".repeat(confluenceBodyBytes) });
    return json(res, { results: [], size: 0, start: 0, limit: 1, _links: {} });
  }
  json(res, { ok: true });
}

beforeEach(async () => {
  hits = [];
  askedHosts = [];
  hang = false;
  confluenceBodyBytes = 0;
  live = { slack: "xoxb-ONE", github: "github_pat_ONE", confluence: "atl-ONE" };
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Every request any client makes (including the guard's own, which calls the global) ends up at the fake.
  vi.stubGlobal("fetch", ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    askedHosts.push(url.host);
    return realFetch(origin + url.pathname + url.search, init);
  }) as typeof fetch);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => (s.closeAllConnections(), s.close(() => resolve())))));
});

// --- composition -----------------------------------------------------------------------------------------------------

/** What the sealed-secret store holds, keyed by tenant/type/container: tests "replace the credential" by writing here. */
const stored = new Map<string, string>();
const keyOf = (s: { tenantId: string; source: string; containerKey: string }): string => `${s.tenantId}/${s.source}/${s.containerKey}`;
let currentStore: FakeProjectStore;
const opener: SourceCredentialOpener = {
  open: async (s) => {
    // the port passes (tenant, id, type); the fake secret store is keyed by container for readable tests
    const row = currentStore.sources.find((x) => x.id === s.id && x.tenantId === s.tenantId);
    const token = row ? stored.get(keyOf(row)) : undefined;
    if (token === undefined) throw new Error(`secret detail ${[...stored.values()].join(",")}`);
    return token;
  },
};

const PUBLIC_WIKI = "https://203.0.113.10/wiki";
const SOURCES = {
  slack: { containerKey: "C0123456789", config: { channelId: "C0123456789" }, token: "xoxb-ONE", host: "slack.com" },
  github: { containerKey: "acme/widgets", config: { repo: "acme/widgets" }, token: "github_pat_ONE", host: "api.github.com" },
  confluence: { containerKey: "DEV", config: { baseUrl: PUBLIC_WIKI, mode: "space" }, token: "atl-ONE", host: "203.0.113.10" },
} as const;
type Type = keyof typeof SOURCES;

interface World {
  readonly store: FakeProjectStore;
  readonly rt: ReturnType<typeof composeProjectsRuntime>;
  readonly connectors: Record<Type, Connector>;
}

async function world(opts: { env?: { slack?: string; github?: string; confluence?: string }; extraConfluence?: { containerKey: string; baseUrl: string }[] } = {}): Promise<World> {
  stored.clear();
  const store = (currentStore = new FakeProjectStore());
  const guard = createConfluenceGuard({ allowPrivateNetwork: false });
  const rt = composeProjectsRuntime({
    config: { enabled: true, instanceCacheTtlMs: 60_000 },
    envSource: new StaticConnectorInstanceSource([]),
    envCodeResolver: { resolve: async () => undefined },
    envClaims: () => [],
    supportedSources: new Set(["code", "slack", "github", "confluence"]),
    envSlackResolver: staticSlackInstanceResolver(opts.env?.slack ? [{ connectorInstance: "env-slack", tenantId: T1, botToken: opts.env.slack, channels: [{ containerKey: SOURCES.slack.containerKey }] }] : []),
    envGitHubResolver: staticGitHubInstanceResolver(opts.env?.github ? [{ connectorInstance: "env-gh", tenantId: T1, baseUrl: "https://api.github.com", apiToken: opts.env.github, containerKeys: [SOURCES.github.containerKey] }] : []),
    envConfluenceResolver: staticConfluenceInstanceResolver(
      opts.env?.confluence ? [{ connectorInstance: "env-conf", tenantId: T1, baseUrl: "http://10.0.0.5/wiki", apiToken: opts.env.confluence, containers: [{ containerKey: "DEV", mode: "space" }] }] : [],
    ),
    credentialOpener: opener,
    store,
    tenants: { list: async () => [T1, T2] },
    allowedRoots: () => [],
    realpath: async (p) => p,
    now: () => 0,
  });
  const mk = (tenantId: string, source: Type, containerKey: string, config: Record<string, unknown>, token: string) => {
    stored.set(keyOf({ tenantId, source, containerKey }), token);
    return { source, containerKey, config, scopes: ["g"], trustTier: 2 as const, sensitivity: "internal" as const };
  };
  await rt.store.createProject({
    tenantId: T1,
    name: "P",
    policy: { llmEnrichment: false },
    sources: [
      mk(T1, "slack", SOURCES.slack.containerKey, SOURCES.slack.config, SOURCES.slack.token),
      mk(T1, "github", SOURCES.github.containerKey, SOURCES.github.config, SOURCES.github.token),
      mk(T1, "confluence", "DEV", SOURCES.confluence.config, SOURCES.confluence.token),
      ...(opts.extraConfluence ?? []).map((c) => mk(T1, "confluence", c.containerKey, { baseUrl: c.baseUrl, mode: "space" }, "atl-ONE")),
    ],
  });
  return {
    store,
    rt,
    connectors: {
      slack: new SlackConnector(rt.slackResolver!),
      github: new GitHubConnector(rt.githubResolver!),
      confluence: new ConfluenceConnector(rt.confluenceResolver!, undefined, guard.guardedFetch),
    },
  };
}

const req = (type: Type, tenantId = T1) => ({ tenantId, containerKey: SOURCES[type].containerKey, cursor: null, limit: 10 });
const TYPES: Type[] = ["slack", "github", "confluence"];

// --- resolver paths --------------------------------------------------------------------------------------------------

describe.each(TYPES)("%s: project resolver -> real connector -> fake API", (type) => {
  it("sends the opened token only in the Authorization header, only to the right host; a replaced credential is used by the very next fetch", async () => {
    const w = await world();
    await w.connectors[type].fetchAll(req(type));

    stored.set(keyOf({ tenantId: T1, source: type, containerKey: SOURCES[type].containerKey }), "REPLACED-TOKEN");
    live[type] = "REPLACED-TOKEN";
    await w.connectors[type].fetchAll(req(type));

    expect(hits.map((h) => h.headers.authorization)).toEqual([`Bearer ${SOURCES[type].token}`, "Bearer REPLACED-TOKEN"]);
    expect(new Set(askedHosts)).toEqual(new Set([SOURCES[type].host]));
    for (const hit of hits) {
      expect(JSON.stringify({ ...hit.headers, authorization: undefined, path: hit.path, query: hit.query.toString() })).not.toMatch(/REPLACED-TOKEN|xoxb-ONE|github_pat_ONE|atl-ONE/);
    }
  });

  it("never serves another tenant, a disabled project, or a source whose secret cannot be opened (no request leaves, no secret in the error)", async () => {
    const w = await world();
    await expect(w.connectors[type].fetchAll(req(type, T2))).rejects.toMatchObject({ kind: "permanent" });

    stored.delete(keyOf({ tenantId: T1, source: type, containerKey: SOURCES[type].containerKey }));
    const unreadable = await w.connectors[type].fetchAll(req(type)).catch((e: unknown) => e as Error);
    expect(unreadable).toMatchObject({ kind: "transient" });
    expect((unreadable as Error).message).not.toMatch(/secret detail|ONE/);

    stored.set(keyOf({ tenantId: T1, source: type, containerKey: SOURCES[type].containerKey }), SOURCES[type].token);
    await w.rt.store.updateProject(T1, "p1", { status: "disabled" });
    await expect(w.connectors[type].fetchAll(req(type))).rejects.toMatchObject({ kind: "permanent" });
    expect(hits).toHaveLength(0);
  });
});

describe("env wins over a project source of the same key", () => {
  it("slack and github use the env credential and never send the project's token", async () => {
    const w = await world({ env: { slack: "xoxb-ENV", github: "github_pat_ENV" } });
    live.slack = "xoxb-ENV";
    live.github = "github_pat_ENV";
    await w.connectors.slack.fetchAll(req("slack"));
    await w.connectors.github.fetchAll(req("github"));
    expect(hits.map((h) => h.headers.authorization)).toEqual(["Bearer xoxb-ENV", "Bearer github_pat_ENV"]);
  });
});

// --- R14: a revoked credential quarantines the container; replacing it and retrying recovers ---------------------------

describe.each(TYPES)("%s: R14 quarantine and recovery", (type) => {
  it("401 quarantines the container, then replace + clear-quarantine + sync recovers it", async () => {
    const w = await world();
    const rows = new Map<string, SyncState>();
    const syncStateStore: SyncStateStore = {
      get: async (t, i, c) => rows.get(`${t}|${i}|${c}`) ?? null,
      upsert: async (w2) => void rows.set(`${w2.tenantId}|${w2.connectorInstance}|${w2.containerKey}`, { ...w2, updatedAt: "2026-01-01T00:00:00.000Z" }),
      listByInstance: async () => [...rows.values()],
      listByTenant: async () => [...rows.values()],
      delete: async (t, i, c) => void rows.delete(`${t}|${i}|${c}`),
    };
    const sync = new SyncContainer({
      connectorRegistry: new Map([[type, w.connectors[type]]]),
      syncStateStore,
      documentIngest: { indexDocument: async (i) => ({ documentId: i.sourceID, chunksIndexed: 1 }), deleteDocument: async () => undefined },
      tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) },
      instanceSource: w.rt.instanceSource,
      clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
      randomSource: { next: () => 0.5 },
    });
    const instance = (await w.rt.instanceSource.list()).find((i) => i.source === type)!.connectorInstance;
    const key = SOURCES[type].containerKey;

    expect((await sync.execute(T1, instance, key, "incremental")).status).toBe("ok");

    live[type] = "ROTATED-AT-THE-SOURCE"; // the service revokes the token we hold
    const failed = await sync.execute(T1, instance, key, "incremental");
    expect(failed.status).toBe("quarantined");
    expect(JSON.stringify(failed)).not.toMatch(/ONE|ROTATED/);
    expect(rows.get(`${T1}|${instance}|${key}`)?.quarantined).toBe(true);

    stored.set(keyOf({ tenantId: T1, source: type, containerKey: key }), "ROTATED-AT-THE-SOURCE"); // admin replaces the credential
    expect(await new ClearConnectorQuarantine({ syncStateStore }).execute(T1, instance, key)).toEqual({ cleared: true });
    expect((await sync.execute(T1, instance, key, "incremental")).status).toBe("ok");
    expect(rows.get(`${T1}|${instance}|${key}`)?.quarantined).toBe(false);
    expect(hits.at(-1)?.headers.authorization).toBe("Bearer ROTATED-AT-THE-SOURCE");
  });
});

// --- restricted Confluence fetch -------------------------------------------------------------------------------------

describe("restricted Confluence fetch (project-built instances)", () => {
  it.each([
    ["a private address", "https://10.0.0.5/wiki"],
    ["loopback", "https://127.0.0.1/wiki"],
    ["cloud metadata", "https://169.254.169.254/wiki"],
    ["plain http", "http://203.0.113.10/wiki"],
  ])("refuses %s before any request is made, with no credential or host detail in the error", async (_name, baseUrl) => {
    const w = await world({ extraConfluence: [{ containerKey: "BAD", baseUrl }] });
    const error = await w.connectors.confluence.fetchAll({ ...req("confluence"), containerKey: "BAD" }).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "permanent" });
    expect((error as Error).message).not.toMatch(/ONE|10\.0\.0\.5|127\.0\.0\.1|169\.254/);
    expect(hits).toHaveLength(0);
    expect(askedHosts).toHaveLength(0);
  });

  it("refuses a redirect and never contacts the redirect target", async () => {
    const w = await world({ extraConfluence: [{ containerKey: "REDIR", baseUrl: PUBLIC_WIKI }] });
    await expect(w.connectors.confluence.fetchAll({ ...req("confluence"), containerKey: "REDIR" })).rejects.toMatchObject({ kind: "permanent" });
    expect(hits).toHaveLength(1);
    expect(hits.some((h) => h.path === "/elsewhere")).toBe(false);
  });

  it("leaves env-declared instances unchanged: a private http base URL still works and no guard is applied", async () => {
    const w = await world({ env: { confluence: "atl-ENV" } });
    live.confluence = "atl-ENV";
    const envConnector = new ConfluenceConnector(w.rt.confluenceResolver!, (input, init) => fetch(input, init), createConfluenceGuard({ allowPrivateNetwork: false }).guardedFetch);
    await expect(envConnector.fetchAll(req("confluence"))).resolves.toMatchObject({ hasMore: false });
    expect(askedHosts).toEqual(["10.0.0.5"]);
    expect(hits[0]?.headers.authorization).toBe("Bearer atl-ENV");
  });
});

// --- probe as wired in main.ts (guarded fetch, same timeout) ---------------------------------------------------------

describe("Confluence probe through the guarded fetch", () => {
  const target = (baseUrl = PUBLIC_WIKI) => ({ baseUrl, container: { containerKey: "DEV", mode: "space" as const } });

  it("answers ok / refused for what the token can read, and only ever one of the three words", async () => {
    const guard = createConfluenceGuard({ allowPrivateNetwork: false });
    expect(await probeConfluenceContainer(target(), "atl-ONE", guard.guardedFetch)).toBe("ok");
    expect(await probeConfluenceContainer(target(), "wrong", guard.guardedFetch)).toBe("refused");
    expect(hits.map((h) => h.headers.authorization)).toEqual(["Bearer atl-ONE", "Bearer wrong"]);
    expect(new Set(askedHosts)).toEqual(new Set(["203.0.113.10"]));
  });

  it("never reaches a private, metadata or plain-http host, and never follows a redirect", async () => {
    const guard = createConfluenceGuard({ allowPrivateNetwork: false });
    const outcomes = await Promise.all(
      ["https://10.0.0.5/wiki", "https://169.254.169.254/wiki", "http://203.0.113.10/wiki"].map((u) => probeConfluenceContainer(target(u), "atl-ONE", guard.guardedFetch)),
    );
    for (const outcome of outcomes) expect(["refused", "unreachable"]).toContain(outcome);
    const redirect = await probeConfluenceContainer({ baseUrl: PUBLIC_WIKI, container: { containerKey: "REDIR", mode: "space" } }, "atl-ONE", guard.guardedFetch);
    expect(["refused", "unreachable"]).toContain(redirect);
    expect(hits.filter((h) => h.path === "/elsewhere")).toHaveLength(0);
    expect(hits).toHaveLength(1); // only the REDIR request itself; the three blocked hosts never left
  });

  it("is bounded by the response body cap: an oversized answer is unreachable, not ok", async () => {
    confluenceBodyBytes = 64 * 1024;
    const small = createConfluenceGuard({ allowPrivateNetwork: false }, 1024);
    expect(await probeConfluenceContainer(target(), "atl-ONE", small.guardedFetch)).toBe("unreachable");
    expect(await probeConfluenceContainer(target(), "atl-ONE", createConfluenceGuard({ allowPrivateNetwork: false }).guardedFetch)).toBe("ok");
  });

  it("is bounded by its timeout for a server that never answers", async () => {
    hang = true;
    const started = Date.now();
    expect(await probeConfluenceContainer(target(), "atl-ONE", createConfluenceGuard({ allowPrivateNetwork: false }).guardedFetch)).toBe("unreachable");
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);
});

// Phase 8D fake-HTTP integration test: the resolver form of GitHubConnector and the credential probe against a REAL local
// node:http server standing in for the GitHub REST API (no network). The resolver's host is fixed (api.github.com), so the
// local server is reached through a `fetchImpl` swap that records the host the client ASKED for before sending the
// request to the fake.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import type { GitHubInstanceResolver } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./github-api-client.js";
import { GitHubConnector } from "./github-connector.js";
import { probeGitHubRepository } from "./github-probe.js";
import { openIssue } from "./github-test-support.js";

interface Hit {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
}
interface Fake {
  readonly origin: string;
  readonly hits: Hit[];
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => (s.closeAllConnections(), s.close(() => resolve())))));
});

async function fake(handler: (req: IncomingMessage, res: ServerResponse, hit: Hit) => void): Promise<Fake> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const hit = { path: url.pathname, query: url.searchParams, headers: req.headers };
    hits.push(hit);
    handler(req, res, hit);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

const json = (res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

/** Sends what the client addressed to api.github.com to the fake instead, remembering the host that was asked for. */
function toFake(origin: string): { fetchImpl: FetchImpl; askedHosts: string[] } {
  const askedHosts: string[] = [];
  const fetchImpl: FetchImpl = (input, init) => {
    const url = new URL(String(input));
    askedHosts.push(url.host);
    return fetch(origin + url.pathname + url.search, init);
  };
  return { fetchImpl, askedHosts };
}

const REPO = "acme/widgets";
const REQ = { tenantId: "t1", containerKey: REPO, cursor: null as string | null, limit: 2 };
const T1 = "github_pat_SECRET_ONE";
const T2 = "github_pat_SECRET_TWO";
const resolverOf = (get: () => string): GitHubInstanceResolver => ({ resolve: async () => ({ baseUrl: "https://api.github.com", apiToken: get() }) });
const empty = (res: ServerResponse): void => json(res, []);

describe("GitHubConnector resolver path over HTTP", () => {
  it("pages issues by Link header, sending the token only as the Authorization header and only to api.github.com", async () => {
    const f = await fake((_req, res, hit) => {
      const page = Number(hit.query.get("page"));
      if (hit.path.endsWith("/comments")) return json(res, []);
      json(res, [openIssue({ number: page, updated_at: `2026-06-0${page}T10:00:00.000Z`, comments: 0 })], 200, page === 1 ? { link: `<https://api.github.com/x?page=2>; rel="next"` } : {});
    });
    const { fetchImpl, askedHosts } = toFake(f.origin);
    const connector = new GitHubConnector(resolverOf(() => T1), fetchImpl);

    const first = await connector.fetchAll(REQ);
    expect(first.hasMore).toBe(true);
    const second = await connector.fetchAll({ ...REQ, cursor: first.cursor });
    expect(second.hasMore).toBe(false);
    expect([...first.events, ...second.events]).toHaveLength(2);

    expect(f.hits.map((h) => h.query.get("page"))).toEqual(["1", "2"]);
    expect(f.hits.every((h) => h.path === `/repos/${REPO}/issues`)).toBe(true);
    expect(new Set(askedHosts)).toEqual(new Set(["api.github.com"]));
    for (const hit of f.hits) {
      expect(hit.headers.authorization).toBe(`Bearer ${T1}`);
      expect(JSON.stringify({ ...hit.headers, authorization: undefined, path: hit.path, query: hit.query.toString() })).not.toContain(T1);
    }
  });

  it("resolves per call: a replaced token is used by the very next fetch, and the revoked one is an auth failure (R14 at the connector)", async () => {
    let live = T1;
    const f = await fake((_req, res, hit) => (hit.headers.authorization === `Bearer ${live}` ? empty(res) : json(res, { message: "Bad credentials" }, 401)));
    let stored = T1;
    const connector = new GitHubConnector(resolverOf(() => stored), toFake(f.origin).fetchImpl);
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });

    live = T2;
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "auth" });
    stored = T2;
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });
    expect(f.hits.map((h) => h.headers.authorization)).toEqual([`Bearer ${T1}`, `Bearer ${T1}`, `Bearer ${T2}`]);
  });

  it.each([
    ["401", 401, {}, "auth"],
    ["403 with budget left", 403, { "x-ratelimit-remaining": "42" }, "auth"],
    ["403 primary rate limit", 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" }, "rate_limited"],
    ["403 secondary rate limit", 403, { "retry-after": "9" }, "rate_limited"],
    ["429", 429, { "retry-after": "3" }, "rate_limited"],
    ["502", 502, {}, "transient"],
    ["500", 500, {}, "transient"],
    ["404", 404, {}, "permanent"],
  ] as const)("classifies %s without echoing the token", async (_name, status, headers, kind) => {
    const f = await fake((_req, res) => json(res, { message: `nope ${T1}` }, status, { ...headers }));
    const error = await new GitHubConnector(resolverOf(() => T1), toFake(f.origin).fetchImpl).fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind });
    expect((error as Error).message).not.toContain(T1);
  });

  it("does not forward the Authorization header to another origin when GitHub answers with a redirect", async () => {
    const elsewhere = await fake((_req, res) => empty(res));
    const f = await fake((_req, res) => (res.writeHead(301, { location: `${elsewhere.origin}/stolen` }), res.end()));
    await new GitHubConnector(resolverOf(() => T1), toFake(f.origin).fetchImpl).fetchAll(REQ).catch(() => undefined);
    expect(f.hits).toHaveLength(1);
    expect(elsewhere.hits.every((h) => h.headers.authorization === undefined)).toBe(true);
  });

  it("refuses a container key that is not owner/repo before any request is made", async () => {
    const f = await fake((_req, res) => empty(res));
    const connector = new GitHubConnector(resolverOf(() => T1), toFake(f.origin).fetchImpl);
    await expect(connector.fetchAll({ ...REQ, containerKey: "acme/widgets/../../admin" })).rejects.toMatchObject({ kind: "permanent" });
    expect(f.hits).toHaveLength(0);
  });
});

describe("probeGitHubRepository over HTTP", () => {
  const probeAgainst = async (handler: Parameters<typeof fake>[0], token = T1, repo = REPO) => {
    const f = await fake(handler);
    return { f, outcome: await probeGitHubRepository(repo, token, toFake(f.origin).fetchImpl) };
  };

  it("answers ok when the issues are readable and sends the token only in the Authorization header", async () => {
    const { f, outcome } = await probeAgainst((_req, res) => empty(res));
    expect(outcome).toBe("ok");
    expect(f.hits).toHaveLength(1);
    expect(f.hits[0]?.path).toBe(`/repos/${REPO}/issues`);
    expect(f.hits[0]?.query.get("per_page")).toBe("1");
    expect(f.hits[0]?.headers.authorization).toBe(`Bearer ${T1}`);
    expect(f.hits[0]?.query.toString()).not.toContain(T1);
  });

  it.each([
    ["401", 401, {}, "refused"],
    ["404", 404, {}, "refused"],
    ["403 with budget left", 403, { "x-ratelimit-remaining": "10" }, "refused"],
    ["403 rate limited", 403, { "x-ratelimit-remaining": "0" }, "unreachable"],
    ["403 secondary limit", 403, { "retry-after": "5" }, "unreachable"],
    ["429", 429, {}, "unreachable"],
    ["500", 500, {}, "unreachable"],
  ] as const)("maps HTTP %s", async (_name, status, headers, expected) => {
    expect((await probeAgainst((_req, res) => json(res, { message: `leak ${T1}` }, status, { ...headers }))).outcome).toBe(expected);
  });

  it("refuses a bad repository name without making a request", async () => {
    const { f, outcome } = await probeAgainst((_req, res) => empty(res), T1, "acme/../../user");
    expect(outcome).toBe("refused");
    expect(f.hits).toHaveLength(0);
  });

  it("refuses to follow a redirect: unreachable, and the redirect target is never contacted", async () => {
    const elsewhere = await fake((_req, res) => empty(res));
    const { outcome } = await probeAgainst((_req, res) => (res.writeHead(302, { location: `${elsewhere.origin}/x` }), res.end()));
    expect(outcome).toBe("unreachable");
    expect(elsewhere.hits).toHaveLength(0);
  });

  it("is bounded by its timeout for a server that never answers", async () => {
    const hang = await fake(() => undefined);
    const started = Date.now();
    expect(await probeGitHubRepository(REPO, T1, toFake(hang.origin).fetchImpl)).toBe("unreachable");
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);
});

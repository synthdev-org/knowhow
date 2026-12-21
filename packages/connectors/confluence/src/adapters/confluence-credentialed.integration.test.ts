// Phase 8C fake-HTTP integration test: the resolver form of ConfluenceConnector (Cloud Basic vs Data Center Bearer, the
// restricted/plain fetch split) and the credential probe against a REAL local node:http server standing in for Confluence
// (no network). The base URL is data, so the local server IS the base URL; the host guard itself (which is https-only
// and lives in apps/server) is exercised in apps/server's credentialed-sources-wiring.integration.test.ts.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import type { ConfluenceInstanceResolver, ResolvedConfluenceContainer } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./confluence-api-client.js";
import { ConfluenceConnector } from "./confluence-connector.js";
import { probeConfluenceContainer } from "./confluence-probe.js";
import { currentPage } from "./confluence-test-support.js";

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

const REQ = { tenantId: "t1", containerKey: "DEV", cursor: null as string | null, limit: 1 };
const T1 = "atl-SECRET-ONE";
const T2 = "atl-SECRET-TWO";
const basic = (email: string, token: string): string => `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

/** A resolver whose answer (token, email, restricted) can change between calls, pointed at `origin`. */
function resolverAt(origin: string, state: { token: string; email?: string; restricted?: boolean }): ConfluenceInstanceResolver {
  return {
    resolve: async (): Promise<ResolvedConfluenceContainer> => ({
      baseUrl: `${origin}/wiki`,
      apiToken: state.token,
      ...(state.email !== undefined ? { email: state.email } : {}),
      container: { containerKey: "DEV", mode: "space" },
      ...(state.restricted ? { restricted: true } : {}),
    }),
  };
}
const searchOk = (res: ServerResponse, results: unknown[] = [], next?: string): void =>
  json(res, { results, size: results.length, start: 0, limit: 1, _links: next ? { next } : {} });

describe("ConfluenceConnector resolver path over HTTP", () => {
  it("pages CQL search results by offset, with the token only in the Authorization header", async () => {
    const f = await fake((_req, res, hit) => {
      const start = Number(hit.query.get("start"));
      searchOk(res, [currentPage({ id: String(start + 1) })], start === 0 ? "/wiki/rest/api/content/search?start=1" : undefined);
    });
    const connector = new ConfluenceConnector(resolverAt(f.origin, { token: T1 }));
    const first = await connector.fetchAll(REQ);
    expect(first).toMatchObject({ hasMore: true });
    const second = await connector.fetchAll({ ...REQ, cursor: first.cursor });
    expect(second.hasMore).toBe(false);
    expect([...first.events, ...second.events].map((e) => (e.type === "upsert" ? e.document.sourceId : e.sourceId))).toEqual(["1", "2"]);

    expect(f.hits.map((h) => h.query.get("start"))).toEqual(["0", "1"]);
    expect(f.hits.every((h) => h.path === "/wiki/rest/api/content/search" && h.query.get("cql")?.includes("DEV"))).toBe(true);
    for (const hit of f.hits) {
      expect(hit.headers.authorization).toBe(`Bearer ${T1}`);
      expect(JSON.stringify({ ...hit.headers, authorization: undefined, path: hit.path, query: hit.query.toString() })).not.toContain(T1);
    }
  });

  it("uses Basic auth over email:token for Cloud and Bearer for Data Center", async () => {
    const f = await fake((_req, res) => searchOk(res));
    await new ConfluenceConnector(resolverAt(f.origin, { token: T1, email: "a@acme.test" })).fetchAll(REQ);
    await new ConfluenceConnector(resolverAt(f.origin, { token: T1 })).fetchAll(REQ);
    expect(f.hits.map((h) => h.headers.authorization)).toEqual([basic("a@acme.test", T1), `Bearer ${T1}`]);
  });

  it("resolves per call: a replaced token is used by the very next fetch, and the revoked one is an auth failure (R14 at the connector)", async () => {
    let live = T1;
    const f = await fake((_req, res, hit) => (hit.headers.authorization === `Bearer ${live}` ? searchOk(res) : json(res, { message: "no" }, 401)));
    const state = { token: T1 };
    const connector = new ConfluenceConnector(resolverAt(f.origin, state));
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });
    live = T2;
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "auth" });
    state.token = T2;
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });
    expect(f.hits.map((h) => h.headers.authorization)).toEqual([`Bearer ${T1}`, `Bearer ${T1}`, `Bearer ${T2}`]);
  });

  it.each([
    ["401", 401, {}, "auth"],
    ["403", 403, {}, "auth"],
    ["429 with Retry-After", 429, { "retry-after": "11" }, "rate_limited"],
    ["500", 500, {}, "transient"],
    ["503", 503, {}, "transient"],
    ["400", 400, {}, "permanent"],
  ] as const)("classifies %s without echoing the token", async (_name, status, headers, kind) => {
    const f = await fake((_req, res) => json(res, { message: `nope ${T1}` }, status, { ...headers }));
    const error = await new ConfluenceConnector(resolverAt(f.origin, { token: T1 })).fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind });
    expect((error as Error).message).not.toContain(T1);
  });

  it("sends a restricted instance ONLY through restrictedFetch, and an env (unrestricted) instance ONLY through the plain fetch", async () => {
    const f = await fake((_req, res) => searchOk(res));
    const calls: string[] = [];
    const tag = (name: string): FetchImpl => (input, init) => (calls.push(name), fetch(input, init));
    const state = { token: T1, restricted: true };
    const connector = new ConfluenceConnector(resolverAt(f.origin, state), tag("plain"), tag("restricted"));
    await connector.fetchAll(REQ);
    state.restricted = false;
    await connector.fetchAll(REQ);
    expect(calls).toEqual(["restricted", "plain"]);
  });

  it("fails a restricted instance permanently, without a request, when no restricted fetch is configured (never falls back to the plain one)", async () => {
    const f = await fake((_req, res) => searchOk(res));
    const connector = new ConfluenceConnector(resolverAt(f.origin, { token: T1, restricted: true }), fetch);
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
    expect(f.hits).toHaveLength(0);
  });

  it("re-validates the stored container id of a restricted instance before it can reach CQL", async () => {
    const f = await fake((_req, res) => searchOk(res));
    const resolver: ConfluenceInstanceResolver = {
      resolve: async () => ({ baseUrl: `${f.origin}/wiki`, apiToken: T1, restricted: true, container: { containerKey: 'DEV" OR type = "attachment', mode: "space" } }),
    };
    await expect(new ConfluenceConnector(resolver, fetch, fetch).fetchAll({ ...REQ, containerKey: 'DEV" OR type = "attachment' })).rejects.toMatchObject({ kind: "permanent" });
    expect(f.hits).toHaveLength(0);
  });
});

describe("probeConfluenceContainer over HTTP", () => {
  const target = (origin: string, email?: string) => ({ baseUrl: `${origin}/wiki`, ...(email ? { email } : {}), container: { containerKey: "DEV", mode: "space" as const } });
  const probeAgainst = async (handler: Parameters<typeof fake>[0], email?: string) => {
    const f = await fake(handler);
    return { f, outcome: await probeConfluenceContainer(target(f.origin, email), T1, fetch) };
  };

  it("answers ok and asks for one result, with the token only in the Authorization header", async () => {
    const { f, outcome } = await probeAgainst((_req, res) => searchOk(res), "a@acme.test");
    expect(outcome).toBe("ok");
    expect(f.hits).toHaveLength(1);
    expect(f.hits[0]?.query.get("limit")).toBe("1");
    expect(f.hits[0]?.headers.authorization).toBe(basic("a@acme.test", T1));
    expect(f.hits[0]?.query.toString()).not.toContain(T1);
  });

  it.each([
    ["401", 401, "refused"],
    ["403", 403, "refused"],
    ["404 (unknown space)", 404, "refused"],
    ["400 (bad CQL)", 400, "refused"],
    ["429", 429, "unreachable"],
    ["500", 500, "unreachable"],
    ["503", 503, "unreachable"],
  ] as const)("maps HTTP %s", async (_name, status, expected) => {
    expect((await probeAgainst((_req, res) => json(res, { message: `leak ${T1}` }, status))).outcome).toBe(expected);
  });

  it("is bounded by its timeout for a server that never answers", async () => {
    const hang = await fake(() => undefined);
    const started = Date.now();
    expect(await probeConfluenceContainer(target(hang.origin), T1, fetch)).toBe("unreachable");
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);
});

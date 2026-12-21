// Phase 8B fake-HTTP integration test: the resolver form of SlackConnector and the credential probe against a REAL local
// node:http server standing in for Slack (no network). The client's host is fixed (slack.com), so, as in
// slack-connector.integration.test.ts, the local server is reached through a `fetchImpl` swap that records the host the
// client ASKED for before sending the request to the fake.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import type { SlackInstanceResolver } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./slack-api-client.js";
import { SlackConnector } from "./slack-connector.js";
import { probeSlackChannel } from "./slack-probe.js";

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

/** Sends what the client addressed to slack.com to the fake instead, remembering the host that was asked for. */
function toFake(origin: string): { fetchImpl: FetchImpl; askedHosts: string[] } {
  const askedHosts: string[] = [];
  const fetchImpl: FetchImpl = (input, init) => {
    const url = new URL(String(input));
    askedHosts.push(url.host);
    return fetch(origin + url.pathname + url.search, init);
  };
  return { fetchImpl, askedHosts };
}

const REQ = { tenantId: "t1", containerKey: "C0123456789", cursor: null as string | null, limit: 10 };
const T1 = "xoxb-SECRET-ONE";
const T2 = "xoxb-SECRET-TWO";
const resolverOf = (get: () => string): SlackInstanceResolver => ({ resolve: async () => ({ botToken: get() }) });

describe("SlackConnector resolver path over HTTP", () => {
  it("pages through conversations.history, sending the token only as the Authorization header and only to slack.com", async () => {
    const f = await fake((_req, res, hit) => {
      const next = hit.query.get("cursor") === null;
      json(res, { ok: true, messages: [], has_more: next, response_metadata: next ? { next_cursor: "CUR2" } : {} });
    });
    const { fetchImpl, askedHosts } = toFake(f.origin);
    const connector = new SlackConnector(resolverOf(() => T1), fetchImpl);

    const first = await connector.fetchAll(REQ);
    expect(first.hasMore).toBe(true);
    await connector.fetchAll({ ...REQ, cursor: first.cursor });

    expect(f.hits).toHaveLength(2);
    expect(f.hits[0]?.query.get("cursor")).toBeNull();
    expect(f.hits[1]?.query.get("cursor")).toBe("CUR2");
    expect(f.hits.every((h) => h.path === "/api/conversations.history" && h.query.get("channel") === REQ.containerKey)).toBe(true);
    expect(new Set(askedHosts)).toEqual(new Set(["slack.com"]));
    for (const hit of f.hits) {
      expect(hit.headers.authorization).toBe(`Bearer ${T1}`);
      const everythingElse = JSON.stringify({ ...hit.headers, authorization: undefined, path: hit.path, query: hit.query.toString() });
      expect(everythingElse).not.toContain(T1);
    }
  });

  it("resolves per call: a replaced token is used by the very next fetch, and the revoked one is an auth failure (R14 at the connector)", async () => {
    let live = T1;
    const f = await fake((_req, res, hit) =>
      hit.headers.authorization === `Bearer ${live}` ? json(res, { ok: true, messages: [], has_more: false }) : json(res, { ok: false, error: "invalid_auth" }),
    );
    let stored = T1;
    const connector = new SlackConnector(resolverOf(() => stored), toFake(f.origin).fetchImpl);
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });

    live = T2; // Slack revokes the first token
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "auth" });
    stored = T2; // the admin replaces the credential
    await expect(connector.fetchAll(REQ)).resolves.toMatchObject({ hasMore: false });
    expect(f.hits.map((h) => h.headers.authorization)).toEqual([`Bearer ${T1}`, `Bearer ${T1}`, `Bearer ${T2}`]);
  });

  it.each([
    ["200 invalid_auth", 200, { ok: false, error: "invalid_auth" }, {}, "auth"],
    ["200 token_revoked", 200, { ok: false, error: "token_revoked" }, {}, "auth"],
    ["401 invalid_auth", 401, { ok: false, error: "invalid_auth" }, {}, "auth"],
    ["403 invalid_auth", 403, { ok: false, error: "invalid_auth" }, {}, "auth"],
    ["429 with Retry-After", 429, { ok: false, error: "ratelimited" }, { "retry-after": "7" }, "rate_limited"],
    ["503", 503, { ok: false, error: "service_unavailable" }, {}, "transient"],
    ["500 without a body", 500, undefined, {}, "transient"],
    ["200 channel_not_found", 200, { ok: false, error: "channel_not_found" }, {}, "permanent"],
  ] as const)("classifies %s without echoing the token", async (_name, status, body, headers, kind) => {
    const f = await fake((_req, res) => (body === undefined ? (res.writeHead(status), res.end("oops")) : json(res, body, status, { ...headers })));
    const error = await new SlackConnector(resolverOf(() => T1), toFake(f.origin).fetchImpl).fetchAll(REQ).catch((e: unknown) => e as Error & { kind: string; retryAfterSeconds?: number });
    expect(error).toMatchObject({ kind });
    if (kind === "rate_limited") expect((error as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(7);
    expect(String((error as Error).message)).not.toContain(T1);
  });

  it("does not forward the Authorization header to another origin when Slack answers with a redirect", async () => {
    const elsewhere = await fake((_req, res) => json(res, { ok: true, messages: [], has_more: false }));
    const f = await fake((_req, res) => (res.writeHead(302, { location: `${elsewhere.origin}/stolen` }), res.end()));
    await new SlackConnector(resolverOf(() => T1), toFake(f.origin).fetchImpl).fetchAll(REQ).catch(() => undefined);
    expect(f.hits).toHaveLength(1);
    expect(elsewhere.hits.every((h) => h.headers.authorization === undefined)).toBe(true);
  });
});

describe("probeSlackChannel over HTTP", () => {
  const probeAgainst = async (handler: Parameters<typeof fake>[0], token = T1) => {
    const f = await fake(handler);
    return { f, outcome: await probeSlackChannel("C0123456789", token, toFake(f.origin).fetchImpl) };
  };

  it("answers ok for a readable channel and sends the token only in the Authorization header", async () => {
    const { f, outcome } = await probeAgainst((_req, res) => json(res, { ok: true, messages: [] }));
    expect(outcome).toBe("ok");
    expect(f.hits).toHaveLength(1);
    expect(f.hits[0]?.query.get("limit")).toBe("1");
    expect(f.hits[0]?.headers.authorization).toBe(`Bearer ${T1}`);
    expect(f.hits[0]?.query.toString()).not.toContain(T1);
  });

  it.each([
    ["invalid_auth", "refused"],
    ["not_in_channel", "refused"],
    ["channel_not_found", "refused"],
    ["ratelimited", "unreachable"],
    ["internal_error", "unreachable"],
  ] as const)("maps a 200 error code %s (outcome is nothing but one of the three words)", async (error, expected) => {
    const { outcome } = await probeAgainst((_req, res) => json(res, { ok: false, error }));
    expect(outcome).toBe(expected);
  });

  it.each([
    ["429", (res: ServerResponse) => json(res, { ok: false }, 429, { "retry-after": "1" })],
    ["500", (res: ServerResponse) => json(res, { ok: false }, 500)],
    ["a non-JSON body", (res: ServerResponse) => (res.writeHead(200), res.end("<html>nope</html>"))],
  ])("treats %s as unreachable", async (_name, respond) => {
    expect((await probeAgainst((_req, res) => respond(res))).outcome).toBe("unreachable");
  });

  it("refuses to follow a redirect: unreachable, and the redirect target is never contacted", async () => {
    const elsewhere = await fake((_req, res) => json(res, { ok: true, messages: [] }));
    const { outcome } = await probeAgainst((_req, res) => (res.writeHead(302, { location: `${elsewhere.origin}/x` }), res.end()));
    expect(outcome).toBe("unreachable");
    expect(elsewhere.hits).toHaveLength(0);
  });

  it("answers unreachable for a body over the byte cap, even when it ends", async () => {
    const big = await fake((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pad: "x".repeat(200_000) }));
    });
    expect(await probeSlackChannel("C0123456789", T1, toFake(big.origin).fetchImpl)).toBe("unreachable");
  });

  it("is bounded by its timeout for a server that never answers and for one that streams forever", async () => {
    const hang = await fake(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const endless = await fake((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      timer = setInterval(() => res.write(" ".repeat(65_536)), 10);
      res.on("close", () => clearInterval(timer));
    });
    const started = Date.now();
    const outcomes = await Promise.all([
      probeSlackChannel("C0123456789", T1, toFake(hang.origin).fetchImpl),
      probeSlackChannel("C0123456789", T1, toFake(endless.origin).fetchImpl),
    ]);
    clearInterval(timer);
    expect(outcomes).toEqual(["unreachable", "unreachable"]);
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);
});

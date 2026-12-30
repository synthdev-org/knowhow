// Test-only: one local HTTP server standing in for Slack's, Confluence's and GitHub's REST APIs (Phase 8 m29 e2e). Not a test
// file (the vitest configs collect only *.test.ts / *.e2e.test.ts). Each service refuses any bearer/basic credential that is
// not in its valid set (with that service's own refusal shape), and every request's Authorization header is recorded so a
// test can assert which credential reached which host. No network beyond 127.0.0.1.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface SlackMessage { ts: string; text: string; user?: string }
export interface ConfluencePage { id: string; title: string; space: string; body: string; version: number; when: string }
export interface GithubIssue { number: number; title: string; body: string; updated_at: string }

export interface RecordedRequest { service: "slack" | "confluence" | "github"; path: string; authorization: string | undefined }

export interface FakeCredentialedSources {
  readonly origin: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  readonly validSlack: Set<string>;
  readonly validGithub: Set<string>;
  /** Basic auth: `${email}:${token}` is valid when the token is in this set. */
  readonly validConfluence: Set<string>;
  readonly slackChannels: Map<string, SlackMessage[]>;
  readonly confluenceSpaces: Map<string, ConfluencePage[]>;
  readonly githubRepos: Map<string, GithubIssue[]>;
  /** Maps the real hosts the connectors hard-code onto this server; anything else is refused (a test must never reach the internet). */
  readonly rewriteFetch: typeof fetch;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

export async function startFakeCredentialedSources(): Promise<FakeCredentialedSources> {
  const requests: RecordedRequest[] = [];
  const validSlack = new Set<string>();
  const validGithub = new Set<string>();
  const validConfluence = new Set<string>();
  const slackChannels = new Map<string, SlackMessage[]>();
  const confluenceSpaces = new Map<string, ConfluencePage[]>();
  const githubRepos = new Map<string, GithubIssue[]>();

  const serveSlack = (url: URL, bearer: string | undefined, authorization: string | undefined, res: ServerResponse) => {
    requests.push({ service: "slack", path: url.pathname, authorization });
    if (bearer === undefined || !validSlack.has(bearer)) {
      json(res, 200, { ok: false, error: "invalid_auth" });
      return;
    }
    const method = url.pathname.slice("/slack/api/".length);
    if (method === "users.info") {
      json(res, 200, { ok: true, user: { profile: { display_name: "alice" } } });
      return;
    }
    const channel = url.searchParams.get("channel") ?? "";
    const all = slackChannels.get(channel);
    if (!all) {
      json(res, 200, { ok: false, error: "channel_not_found" });
      return;
    }
    if (method === "conversations.history") {
      const oldest = url.searchParams.get("oldest");
      const latest = url.searchParams.get("latest");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const messages = all.filter((m) => (oldest === null || m.ts >= oldest) && (latest === null || m.ts <= latest)).sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, limit);
      json(res, 200, { ok: true, messages: messages.map((m) => ({ type: "message", ...m })), has_more: false });
      return;
    }
    json(res, 200, { ok: true, messages: [], has_more: false });
    return;
  
  };

  const serveGithub = (url: URL, bearer: string | undefined, authorization: string | undefined, res: ServerResponse) => {
    requests.push({ service: "github", path: url.pathname, authorization });
    if (bearer === undefined || !validGithub.has(bearer)) {
      json(res, 401, { message: "Bad credentials" });
      return;
    }
    const m = /^\/github\/repos\/([^/]+\/[^/]+)\/issues(?:\/\d+\/comments)?$/.exec(url.pathname);
    const issues = m ? githubRepos.get(m[1]) : undefined;
    if (!m || !issues) {
      json(res, 404, { message: "Not Found" });
      return;
    }
    if (url.pathname.endsWith("/comments")) {
      json(res, 200, []);
      return;
    }
    json(res, 200, issues.map((i) => ({ ...i, html_url: `https://example.test/${m[1]}/issues/${i.number}`, state: "open", comments: 0, user: { login: "bob" } })));
    return;
  
  };

  const serveConfluence = (url: URL, bearer: string | undefined, authorization: string | undefined, res: ServerResponse) => {
    requests.push({ service: "confluence", path: url.pathname, authorization });
    const basic = authorization?.startsWith("Basic ") ? Buffer.from(authorization.slice(6), "base64").toString() : undefined;
    const token = basic?.slice(basic.indexOf(":") + 1) ?? bearer;
    if (token === undefined || !validConfluence.has(token)) {
      json(res, 401, { message: "unauthorized" });
      return;
    }
    const space = /space\s*=\s*"?([A-Za-z0-9]+)"?/i.exec(url.searchParams.get("cql") ?? "")?.[1]?.toUpperCase();
    const pages = space ? confluenceSpaces.get(space) : undefined;
    if (!pages) {
      json(res, 404, { message: "no such space" });
      return;
    }
    return json(res, 200, {
      results: pages.map((p) => ({ id: p.id, type: "page", status: "current", title: p.title, space: { key: p.space }, version: { number: p.version, when: p.when }, body: { storage: { value: p.body } }, _links: { webui: `/spaces/${p.space}/pages/${p.id}` } })),
      size: pages.length,
      start: 0,
      limit: 100,
    });
  
  };

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const authorization = req.headers.authorization;
    const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (url.pathname.startsWith("/slack/api/")) {
      serveSlack(url, bearer, authorization, res);
      return;
    }
    if (url.pathname.startsWith("/github/")) {
      serveGithub(url, bearer, authorization, res);
      return;
    }
    if (url.pathname.startsWith("/wiki/rest/api/content/search")) {
      serveConfluence(url, bearer, authorization, res);
      return;
    }
    res.writeHead(404).end();
  };

  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  const rewriteFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
  let target: string;
  if (url.host === "slack.com") target = `${origin}/slack${url.pathname}${url.search}`;
  else if (url.host === "api.github.com") target = `${origin}/github${url.pathname}${url.search}`;
  else if (url.host === `127.0.0.1:${port}`) target = `${origin}${url.pathname}${url.search}`; // Confluence base URL (https in config, http on the wire)
  else throw new Error(`fake-credentialed-sources: refusing a request to ${url.host}`);
  return fetch(target, init);
  };

  return {
    origin,
    port,
    requests,
    validSlack,
    validGithub,
    validConfluence,
    slackChannels,
    confluenceSpaces,
    githubRepos,
    rewriteFetch,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

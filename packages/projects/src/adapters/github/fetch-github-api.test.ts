// Contract test of the HTTP adapter against a fake GitHub server (real HTTP, local port): request shapes, narrowing, error
// mapping, and that no response body ever reaches an error. Real GitHub is never contacted.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GithubApiError, InstallationRevokedError } from "../../domain/github.js";
import { FetchGithubApi } from "./fetch-github-api.js";

interface Seen { method: string; url: string; auth?: string; body: unknown }
let server: Server;
let base: string;
let seen: Seen[] = [];
let respond: (req: Seen) => { status: number; body?: unknown; headers?: Record<string, string> } = () => ({ status: 200, body: {} });

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString();
  return raw ? JSON.parse(raw) : undefined;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const s: Seen = { method: req.method!, url: req.url!, auth: req.headers.authorization, body: await readBody(req) };
    seen.push(s);
    const r = respond(s);
    res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
    res.end(JSON.stringify(r.body ?? {}));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  seen = [];
  respond = () => ({ status: 200, body: {} });
});

const api = () => new FetchGithubApi({ apiBase: base, webBase: base, fetch });

describe("FetchGithubApi", () => {
  it("converts a manifest code and keeps only what is used (the webhook secret is dropped)", async () => {
    respond = () => ({ status: 201, body: { id: 7, slug: "app", client_id: "cid", client_secret: "cs", pem: "PEM", webhook_secret: "WH", owner: { login: "acme" } } });
    const out = await api().convertManifest("abc/../def");
    expect(out).toEqual({ appId: 7, slug: "app", clientId: "cid", clientSecret: "cs", pem: "PEM", ownerLogin: "acme" });
    expect(JSON.stringify(out)).not.toContain("WH");
    expect(seen[0]).toMatchObject({ method: "POST", url: "/app-manifests/abc%2F..%2Fdef/conversions" });
  });

  it("requests an installation token narrowed to one repo with contents:read", async () => {
    respond = () => ({ status: 201, body: { token: "any-format-token", expires_at: "2099-01-01T00:00:00Z" } });
    expect(await api().createInstallationToken("jwt", 42, "widgets")).toEqual({ token: "any-format-token", expiresAt: "2099-01-01T00:00:00Z" });
    expect(seen[0]).toMatchObject({ method: "POST", url: "/app/installations/42/access_tokens", auth: "Bearer jwt", body: { permissions: { contents: "read" }, repositories: ["widgets"] } });
  });

  it("maps a missing or unauthorised installation to InstallationRevokedError", async () => {
    for (const status of [404, 401, 403]) {
      respond = () => ({ status, body: { message: "secret detail" } });
      await expect(api().createInstallationToken("jwt", 42, "w")).rejects.toBeInstanceOf(InstallationRevokedError);
    }
  });

  it("paginates the user's installations and the installation's repositories", async () => {
    respond = (r) => {
      const page = Number(new URL(r.url, "http://x").searchParams.get("page"));
      if (r.url.startsWith("/user/installations")) return { status: 200, body: { installations: page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : [{ id: 500 }] } };
      return { status: 200, body: { repositories: [{ name: "w", default_branch: "main", private: true, owner: { login: "acme" } }, { name: "bad" }] } };
    };
    expect((await api().listUserInstallationIds("u")).length).toBe(101);
    expect(await api().listInstallationRepos("t")).toEqual([{ owner: "acme", name: "w", defaultBranch: "main", private: true }]);
  });

  it("reads a fine-grained token's expiry from the response header", async () => {
    respond = () => ({ status: 200, body: { default_branch: "trunk" }, headers: { "github-authentication-token-expiration": "2027-03-04 05:06:07 UTC" } });
    expect(await api().inspectPat("t", "acme", "w")).toEqual({ defaultBranch: "trunk", expiresAt: "2027-03-04T05:06:07.000Z" });
  });

  it("exchanges the installing user's code through the web base", async () => {
    respond = () => ({ status: 200, body: { access_token: "user-token" } });
    expect(await api().exchangeUserCode("cid", "cs", "code")).toBe("user-token");
    expect(seen[0]).toMatchObject({ url: "/login/oauth/access_token", body: { client_id: "cid", client_secret: "cs", code: "code" } });
  });

  it("errors carry a kind and status, never a body or a credential", async () => {
    respond = () => ({ status: 500, body: { message: "token ghs_LEAK in here" } });
    const error = await api().inspectPat("github_pat_SECRETSECRET", "a", "b").catch((e: Error) => e);
    expect(error).toBeInstanceOf(GithubApiError);
    expect(String(error)).not.toMatch(/LEAK|SECRET/);
    respond = () => ({ status: 403, body: {}, headers: { "x-ratelimit-remaining": "0" } });
    await expect(api().inspectPat("t", "a", "b")).rejects.toMatchObject({ kind: "rate_limited" });
  });

  it("does not follow a redirect", async () => {
    respond = () => ({ status: 302, headers: { location: "https://evil.example/" } });
    await expect(new FetchGithubApi({ apiBase: base, webBase: base }).inspectPat("t", "a", "b")).rejects.toMatchObject({ kind: "unavailable" });
    expect(seen).toHaveLength(1);
  });

  it("counts every request by operation and bounded outcome", async () => {
    const counted: string[] = [];
    const metered = new FetchGithubApi({ apiBase: base, webBase: base, fetch, metrics: { tokenRequest: () => undefined, apiRequest: (op, o) => void counted.push(`${op}:${o}`) } });
    respond = () => ({ status: 200, body: { default_branch: "main" } });
    await metered.inspectPat("t", "a", "b");
    respond = () => ({ status: 500 });
    await expect(metered.listInstallationRepos("t")).rejects.toMatchObject({ kind: "unavailable" });
    expect(counted).toEqual(["inspect_pat:ok", "list_repos:unavailable"]);
  });
});

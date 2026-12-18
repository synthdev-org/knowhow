// `GithubApi` over `fetch` (Phase 7B/7D). github.com only: the bases are constructor arguments so the composition root pins
// them and tests point them at a fake server; they are never read from a request. No redirects are followed (a redirect would
// carry the Authorization header somewhere else). Errors carry a kind and a status, never a response body.

import { noRedirectFetch } from "@knowhow/net-guards";

import { GithubApiError, InstallationRevokedError, NOOP_GITHUB_METRICS, type GithubApi, type GithubMetrics, type GithubOperation, type GithubRepoSummary, type InstallationToken, type ManifestConversion } from "../../domain/github.js";

export interface FetchGithubApiDeps {
  /** `https://api.github.com` */
  readonly apiBase: string;
  /** `https://github.com` (the OAuth token exchange lives here, not on the API host) */
  readonly webBase: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly metrics?: GithubMetrics;
}

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_WEB_BASE = "https://github.com";

const MAX_PAGES = 10;
const PER_PAGE = 100;

type Json = Record<string, unknown>;

export class FetchGithubApi implements GithubApi {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: FetchGithubApiDeps) {
    this.fetchImpl = deps.fetch ?? noRedirectFetch;
  }

  /** Every GitHub request goes through here so each one is counted by operation and bounded outcome. */
  private async call(operation: GithubOperation, url: string, init: Parameters<FetchGithubApi["rawCall"]>[1]): ReturnType<FetchGithubApi["rawCall"]> {
    const metrics = this.deps.metrics ?? NOOP_GITHUB_METRICS;
    try {
      const result = await this.rawCall(url, init);
      metrics.apiRequest(operation, "ok");
      return result;
    } catch (error) {
      if (error instanceof GithubApiError) metrics.apiRequest(operation, error.kind);
      throw error;
    }
  }

  private async rawCall(url: string, init: { method?: string; auth?: string; body?: unknown; accept?: string }): Promise<{ status: number; json: Json; headers: Headers }> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method ?? "GET",
        headers: {
          accept: init.accept ?? "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "knowhow",
          ...(init.auth ? { authorization: init.auth } : {}),
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? 15_000),
      });
    } catch {
      throw new GithubApiError("unavailable");
    }
    if (response.status === 401 || response.status === 403) {
      throw new GithubApiError(response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0" ? "rate_limited" : "unauthorized", response.status);
    }
    if (response.status === 404) throw new GithubApiError("not_found", 404);
    if (response.status === 429) throw new GithubApiError("rate_limited", 429);
    if (response.status >= 500) throw new GithubApiError("unavailable", response.status);
    if (response.status < 200 || response.status >= 300) throw new GithubApiError("bad_response", response.status);
    try {
      return { status: response.status, json: (await response.json()) as Json, headers: response.headers };
    } catch {
      throw new GithubApiError("bad_response", response.status);
    }
  }

  async convertManifest(code: string): Promise<ManifestConversion> {
    const { json } = await this.call("convert_manifest", `${this.deps.apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST" });
    const owner = json.owner as Json | undefined;
    // Only what is used is kept: the webhook secret in this response is dropped here.
    if (typeof json.id !== "number" || typeof json.slug !== "string" || typeof json.client_id !== "string" || typeof json.client_secret !== "string" || typeof json.pem !== "string" || typeof owner?.login !== "string") {
      throw new GithubApiError("bad_response");
    }
    return { appId: json.id, slug: json.slug, clientId: json.client_id, clientSecret: json.client_secret, pem: json.pem, ownerLogin: owner.login };
  }

  async exchangeUserCode(clientId: string, clientSecret: string, code: string): Promise<string> {
    const { json } = await this.call("exchange_code", `${this.deps.webBase}/login/oauth/access_token`, {
      method: "POST",
      accept: "application/json",
      body: { client_id: clientId, client_secret: clientSecret, code },
    });
    if (typeof json.access_token !== "string" || json.access_token.length === 0) throw new GithubApiError("unauthorized");
    return json.access_token;
  }

  async listUserInstallationIds(userToken: string): Promise<readonly number[]> {
    const ids: number[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { json } = await this.call("list_installations", `${this.deps.apiBase}/user/installations?per_page=${PER_PAGE}&page=${page}`, { auth: `Bearer ${userToken}` });
      const batch = Array.isArray(json.installations) ? (json.installations as Json[]) : [];
      for (const i of batch) if (typeof i.id === "number") ids.push(i.id);
      if (batch.length < PER_PAGE) break;
    }
    return ids;
  }

  async createInstallationToken(appJwt: string, installationId: number, repoName?: string): Promise<InstallationToken> {
    if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new GithubApiError("bad_response");
    try {
      const { json } = await this.call("create_token", `${this.deps.apiBase}/app/installations/${installationId}/access_tokens`, {
        method: "POST",
        auth: `Bearer ${appJwt}`,
        // Narrowed: one repository, contents read. Never wider than the fetch that asked for it.
        body: { permissions: { contents: "read" }, ...(repoName ? { repositories: [repoName] } : {}) },
      });
      // Not assuming a token length or format: any non-empty string is accepted as is.
      if (typeof json.token !== "string" || json.token.length === 0 || typeof json.expires_at !== "string") throw new GithubApiError("bad_response");
      return { token: json.token, expiresAt: json.expires_at };
    } catch (error) {
      // 404 = installation deleted; 401/403 = suspended or the app lost access. Either way this connection cannot mint.
      if (error instanceof GithubApiError && (error.kind === "not_found" || error.kind === "unauthorized")) throw new InstallationRevokedError();
      throw error;
    }
  }

  async listInstallationRepos(installationToken: string): Promise<readonly GithubRepoSummary[]> {
    const repos: GithubRepoSummary[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { json } = await this.call("list_repos", `${this.deps.apiBase}/installation/repositories?per_page=${PER_PAGE}&page=${page}`, { auth: `Bearer ${installationToken}` });
      const batch = Array.isArray(json.repositories) ? (json.repositories as Json[]) : [];
      for (const r of batch) {
        const owner = (r.owner as Json | undefined)?.login;
        if (typeof owner === "string" && typeof r.name === "string" && typeof r.default_branch === "string") {
          repos.push({ owner, name: r.name, defaultBranch: r.default_branch, private: r.private === true });
        }
      }
      if (batch.length < PER_PAGE) break;
    }
    return repos;
  }

  async inspectPat(token: string, owner: string, repo: string): Promise<{ defaultBranch: string; expiresAt?: string }> {
    const { json, headers } = await this.call("inspect_pat", `${this.deps.apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { auth: `Bearer ${token}` });
    if (typeof json.default_branch !== "string") throw new GithubApiError("bad_response");
    // GitHub reports a fine-grained token's expiry as e.g. "2026-12-31 00:00:00 UTC".
    const reported = headers.get("github-authentication-token-expiration");
    const parsed = reported ? Date.parse(reported.replace(" UTC", "Z").replace(" ", "T")) : Number.NaN;
    return { defaultBranch: json.default_branch, ...(Number.isNaN(parsed) ? {} : { expiresAt: new Date(parsed).toISOString() }) };
  }
}

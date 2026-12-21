import { describe, expect, it } from "vitest";

import type { GitHubInstanceResolver } from "../domain/instance-resolver.js";
import { isGitHubRepoFullName } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./github-api-client.js";
import { GitHubConnector, staticGitHubInstanceResolver } from "./github-connector.js";
import { probeGitHubRepository } from "./github-probe.js";

const REQ = { tenantId: "t1", containerKey: "acme/widgets", cursor: null, limit: 10 };
const emptyPage: FetchImpl = async () => new Response("[]", { status: 200 });

function recordingFetch(): { fetchImpl: FetchImpl; auth: string[]; urls: string[] } {
  const auth: string[] = [];
  const urls: string[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    auth.push(String((init?.headers as Record<string, string>).Authorization));
    urls.push(String(input));
    return emptyPage(input, init);
  };
  return { fetchImpl, auth, urls };
}

describe("GitHubConnector with a resolver", () => {
  it("resolves the credential on every call, so a replaced token is used on the next fetch", async () => {
    let token = "github_pat_first";
    const resolver: GitHubInstanceResolver = { resolve: async () => ({ baseUrl: "https://api.github.com", apiToken: token }) };
    const { fetchImpl, auth } = recordingFetch();
    const connector = new GitHubConnector(resolver, fetchImpl);
    await connector.fetchAll(REQ);
    token = "github_pat_second";
    await connector.fetchAll(REQ);
    expect(auth).toEqual(["Bearer github_pat_first", "Bearer github_pat_second"]);
  });

  it("a miss is permanent", async () => {
    const connector = new GitHubConnector({ resolve: async () => undefined }, emptyPage);
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
  });

  it("a resolver rejection is transient and its text (which could carry detail) is not repeated", async () => {
    const connector = new GitHubConnector({ resolve: async () => Promise.reject(new Error("db said github_pat_leaky")) }, emptyPage);
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "transient" });
    expect((error as Error).message).not.toContain("github_pat_leaky");
  });

  it("a refused token surfaces as an auth error with no token in the message", async () => {
    const refused: FetchImpl = async () => new Response("{}", { status: 401 });
    const connector = new GitHubConnector({ resolve: async () => ({ baseUrl: "https://api.github.com", apiToken: "github_pat_secret_value" }) }, refused);
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "auth" });
    expect((error as Error).message).not.toContain("github_pat_secret_value");
  });

  it.each(["acme/widgets/../../admin", "acme", "acme/..", "acme/w?x=1", "a b/c"])("rejects the container key %j before any request or resolver call", async (containerKey) => {
    let resolved = false;
    const { fetchImpl, urls } = recordingFetch();
    const connector = new GitHubConnector({ resolve: async () => ((resolved = true), { baseUrl: "https://api.github.com", apiToken: "t" }) }, fetchImpl);
    await expect(connector.fetchAll({ ...REQ, containerKey })).rejects.toMatchObject({ kind: "permanent" });
    expect(resolved).toBe(false);
    expect(urls).toEqual([]);
  });
});

describe("staticGitHubInstanceResolver", () => {
  const inst = (connectorInstance: string, tenantId = "t1") => ({ connectorInstance, tenantId, baseUrl: "https://ghe.example/api/v3", apiToken: `tok-${connectorInstance}`, containerKeys: ["acme/widgets"] });

  it("resolves by tenant and repository, keeping a per-instance base URL", async () => {
    const r = staticGitHubInstanceResolver([inst("a")]);
    expect(await r.resolve("t1", "acme/widgets")).toEqual({ baseUrl: "https://ghe.example/api/v3", apiToken: "tok-a" });
    expect(await r.resolve("t2", "acme/widgets")).toBeUndefined();
  });

  it("refuses a repository configured twice for one tenant", () => {
    expect(() => staticGitHubInstanceResolver([inst("a"), inst("b")])).toThrow(/both instance/);
  });
});

describe("isGitHubRepoFullName", () => {
  it.each(["acme/widgets", "a/b", "Acme-1/my.repo_x"])("accepts %s", (v) => expect(isGitHubRepoFullName(v)).toBe(true));
  it.each(["", "acme", "acme/", "/x", "a/b/c", "acme/..", "acme/.", "-a/b", "a/b c", "a/b#1"])("rejects %j", (v) => expect(isGitHubRepoFullName(v)).toBe(false));
});

describe("probeGitHubRepository", () => {
  const answer = (status: number, headers: Record<string, string> = {}): FetchImpl => async () => new Response("{}", { status, headers });

  it.each([
    [200, {}, "ok"],
    [401, {}, "refused"],
    [404, {}, "refused"],
    [403, {}, "refused"],
    [403, { "x-ratelimit-remaining": "0" }, "unreachable"],
    [403, { "retry-after": "30" }, "unreachable"],
    [429, {}, "unreachable"],
    [500, {}, "unreachable"],
  ] as const)("maps %s %j to %s", async (status, headers, outcome) => {
    expect(await probeGitHubRepository("acme/widgets", "github_pat_t", answer(status, { ...headers }))).toBe(outcome);
  });

  it("a network failure is unreachable", async () => {
    expect(await probeGitHubRepository("acme/widgets", "github_pat_t", async () => Promise.reject(new Error("boom")))).toBe("unreachable");
  });

  it("a malformed repo is refused without a request", async () => {
    let called = false;
    expect(await probeGitHubRepository("acme/../x", "t", async () => ((called = true), new Response("{}")))).toBe("refused");
    expect(called).toBe(false);
  });

  it("asks for one issue of the named repo with the token as a bearer header, not in the URL, and refuses redirects", async () => {
    let seen: { url: string; auth: string; redirect?: string } | undefined;
    await probeGitHubRepository("acme/widgets", "github_pat_t", async (input, init) => {
      seen = { url: String(input), auth: String((init?.headers as Record<string, string>).Authorization), redirect: init?.redirect };
      return new Response("[]");
    });
    expect(seen?.url).toContain("/repos/acme/widgets/issues");
    expect(seen?.url).not.toContain("github_pat_t");
    expect(seen).toMatchObject({ auth: "Bearer github_pat_t", redirect: "error" });
  });
});

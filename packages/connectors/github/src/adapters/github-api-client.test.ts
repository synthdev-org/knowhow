// Unit tests for GitHubApiClient's own HTTP-shaping behavior: the exact
// query params/headers it sends and how it interprets the response (the
// `Link` header pagination signal, error classification). Exercised via a
// scripted `fetchImpl` — no network I/O — mirroring the pattern already
// used for the connector's own tests in github-connector.test.ts.
import { describe, expect, it } from "vitest";

import { GITHUB_MAX_PAGE_SIZE, GitHubApiClient, type FetchImpl } from "./github-api-client.js";

/** Records every request's URL and headers so a test can assert on exactly
 *  what was sent, then answers with the given status/body/headers. */
function recordingFetch(
  respond: (url: URL) => { status: number; body: unknown; headers?: Record<string, string> },
): { fetchImpl: FetchImpl; calls: { url: URL; headers: Record<string, string> }[] } {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const { status, body, headers } = respond(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  };
  return { fetchImpl, calls };
}

const BASE_URL = "https://api.github.com";
const TOKEN = "test-token-abc";

describe("GitHubApiClient", () => {
  describe("listIssuesPage", () => {
    it("requests state=all, sort=updated, direction=asc alongside the page/per_page bounds", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listIssuesPage("acme/widgets", { since: null, page: 3, perPage: 40 });

      expect(calls).toHaveLength(1);
      const params = calls[0].url.searchParams;
      expect(params.get("state")).toBe("all");
      expect(params.get("sort")).toBe("updated");
      expect(params.get("direction")).toBe("asc");
      expect(params.get("page")).toBe("3");
      expect(params.get("per_page")).toBe("40");
      expect(calls[0].url.pathname).toBe("/repos/acme/widgets/issues");
    });

    it("omits the since param entirely when opts.since is null, rather than sending a literal 'null'", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 });

      expect(calls[0].url.searchParams.has("since")).toBe(false);
    });

    it("includes the since param verbatim when opts.since is a timestamp", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listIssuesPage("acme/widgets", { since: "2026-06-01T10:00:00.000Z", page: 1, perPage: 10 });

      expect(calls[0].url.searchParams.get("since")).toBe("2026-06-01T10:00:00.000Z");
    });

    it("returns the parsed issue payloads from the response body", async () => {
      const payload = [{ number: 1, title: "t" }];
      const { fetchImpl } = recordingFetch(() => ({ status: 200, body: payload }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 });

      expect(result.issues).toEqual(payload);
    });

    it("reports hasMore=true when the Link header contains a rel=\"next\" entry among several", async () => {
      const { fetchImpl } = recordingFetch(() => ({
        status: 200,
        body: [],
        headers: { link: '<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=3>; rel="next"' },
      }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listIssuesPage("acme/widgets", { since: null, page: 2, perPage: 10 });

      expect(result.hasMore).toBe(true);
    });

    it("reports hasMore=false when the Link header is present but has no rel=\"next\" entry", async () => {
      const { fetchImpl } = recordingFetch(() => ({
        status: 200,
        body: [],
        headers: { link: '<https://api.github.com/x?page=1>; rel="prev"' },
      }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listIssuesPage("acme/widgets", { since: null, page: 2, perPage: 10 });

      expect(result.hasMore).toBe(false);
    });

    it("reports hasMore=false when the Link header is entirely absent (terminal page)", async () => {
      const { fetchImpl } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 });

      expect(result.hasMore).toBe(false);
    });
  });

  describe("listComments", () => {
    it("requests the max page size (GITHUB_MAX_PAGE_SIZE) on the issue's comments endpoint", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listComments("acme/widgets", 42);

      expect(calls).toHaveLength(1);
      expect(calls[0].url.pathname).toBe("/repos/acme/widgets/issues/42/comments");
      expect(calls[0].url.searchParams.get("per_page")).toBe(String(GITHUB_MAX_PAGE_SIZE));
    });

    it("returns the parsed comment payloads from the response body", async () => {
      const payload = [{ body: "hi", created_at: "2026-06-01T10:00:00.000Z", user: { login: "bob" } }];
      const { fetchImpl } = recordingFetch(() => ({ status: 200, body: payload }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listComments("acme/widgets", 42);

      expect(result).toEqual(payload);
    });
  });

  describe("listReviewComments", () => {
    it("requests the max page size on the PR's review-comments endpoint (not the issue-comments one)", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listReviewComments("acme/widgets", 42);

      expect(calls).toHaveLength(1);
      expect(calls[0].url.pathname).toBe("/repos/acme/widgets/pulls/42/comments");
      expect(calls[0].url.searchParams.get("per_page")).toBe(String(GITHUB_MAX_PAGE_SIZE));
    });

    it("returns the parsed review-comment payloads from the response body", async () => {
      const payload = [{ body: "nit: rename this", created_at: "2026-06-01T10:00:00.000Z", user: { login: "carol" } }];
      const { fetchImpl } = recordingFetch(() => ({ status: 200, body: payload }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listReviewComments("acme/widgets", 42);

      expect(result).toEqual(payload);
    });
  });

  describe("listReviews", () => {
    it("requests the max page size on the PR's reviews endpoint", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listReviews("acme/widgets", 42);

      expect(calls).toHaveLength(1);
      expect(calls[0].url.pathname).toBe("/repos/acme/widgets/pulls/42/reviews");
      expect(calls[0].url.searchParams.get("per_page")).toBe(String(GITHUB_MAX_PAGE_SIZE));
    });

    it("returns the parsed review payloads from the response body", async () => {
      const payload = [{ body: "LGTM", submitted_at: "2026-06-01T10:00:00.000Z", state: "APPROVED", user: { login: "carol" } }];
      const { fetchImpl } = recordingFetch(() => ({ status: 200, body: payload }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      const result = await client.listReviews("acme/widgets", 42);

      expect(result).toEqual(payload);
    });
  });

  describe("request headers", () => {
    it("sends the bearer token and the exact GitHub JSON Accept header on every request", async () => {
      const { fetchImpl, calls } = recordingFetch(() => ({ status: 200, body: [] }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 });

      expect(calls[0].headers).toMatchObject({
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/vnd.github+json",
      });
    });
  });

  describe("error classification", () => {
    it("throws a ConnectorError with kind 'auth' for an HTTP 401 response", async () => {
      const { fetchImpl } = recordingFetch(() => ({ status: 401, body: "unauthorized" }));
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await expect(client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 })).rejects.toMatchObject({
        name: "ConnectorError",
        kind: "auth",
      });
    });

    it("throws a ConnectorError with kind 'transient' when the underlying fetch rejects", async () => {
      const fetchImpl: FetchImpl = async () => {
        throw new Error("ECONNRESET");
      };
      const client = new GitHubApiClient(BASE_URL, TOKEN, fetchImpl);

      await expect(client.listIssuesPage("acme/widgets", { since: null, page: 1, perPage: 10 })).rejects.toMatchObject({
        name: "ConnectorError",
        kind: "transient",
      });
    });
  });
});

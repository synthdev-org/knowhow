// Direct unit tests for ConfluenceApiClient, faking the injected `fetchImpl`
// port (rule-testing.md rule 4: fakes/mocks only at ports — `fetchImpl` is
// exactly that boundary, per this file's own module doc). Complements the
// indirect coverage this class already gets via confluence-connector.test.ts
// by asserting on the exact request shape (query params, headers) and exact
// error classification this adapter is responsible for.
import { describe, expect, it } from "vitest";

import type { ConfluenceSearchResponse, FetchImpl } from "./confluence-api-client.js";
import { ConfluenceApiClient } from "./confluence-api-client.js";

interface CapturedCall {
  readonly url: URL;
  readonly init: RequestInit;
}

/** Records every request the client makes and always returns a scripted
 *  response, so a test can assert on exactly what was sent. */
function capturingFetch(response: Response): { fetchImpl: FetchImpl; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    calls.push({ url: new URL(String(input)), init: init ?? {} });
    return response;
  };
  return { fetchImpl, calls };
}

function jsonResponse(body: ConfluenceSearchResponse, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const EMPTY_PAGE: ConfluenceSearchResponse = { results: [], size: 0, start: 0, limit: 25 };

describe("ConfluenceApiClient#searchContent", () => {
  describe("request shape", () => {
    it("sends the requested limit as the 'limit' query parameter", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 0, 42);

      expect(calls[0].url.searchParams.get("limit")).toBe("42");
    });

    it("sends the requested start offset as the 'start' query parameter", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 17, 25);

      expect(calls[0].url.searchParams.get("start")).toBe("17");
    });

    it("sends the cql string verbatim as the 'cql' query parameter", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent('space = "ARCH" and status = "current"', 0, 25);

      expect(calls[0].url.searchParams.get("cql")).toBe('space = "ARCH" and status = "current"');
    });

    it("requests body.storage, version, and space expansion via the 'expand' query parameter", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 0, 25);

      expect(calls[0].url.searchParams.get("expand")).toBe("body.storage,version,space");
    });

    it("requests the content search endpoint under the configured base URL", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 0, 25);

      expect(calls[0].url.pathname).toBe("/wiki/rest/api/content/search");
    });

    it("sends an 'Accept: application/json' header", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 0, 25);

      const headers = new Headers(calls[0].init.headers);
      expect(headers.get("Accept")).toBe("application/json");
    });

    it("sends the configured api token as a Bearer Authorization header when no email is configured", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "secret-token", fetchImpl);

      await client.searchContent("space = ARCH", 0, 25);

      const headers = new Headers(calls[0].init.headers);
      expect(headers.get("Authorization")).toBe("Bearer secret-token");
    });

    it("sends the configured email + api token as a Basic Authorization header when an email is configured (Atlassian Cloud)", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "secret-token", fetchImpl, "person@acme.com");

      await client.searchContent("space = ARCH", 0, 25);

      const headers = new Headers(calls[0].init.headers);
      const expected = `Basic ${Buffer.from("person@acme.com:secret-token").toString("base64")}`;
      expect(headers.get("Authorization")).toBe(expected);
    });

    it("issues a GET request", async () => {
      const { fetchImpl, calls } = capturingFetch(jsonResponse(EMPTY_PAGE));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await client.searchContent("space = ARCH", 0, 25);

      expect(calls[0].init.method).toBe("GET");
    });
  });

  describe("on a successful response", () => {
    it("resolves with the parsed JSON search response body", async () => {
      const body: ConfluenceSearchResponse = {
        results: [],
        size: 3,
        start: 6,
        limit: 25,
        _links: { next: "/rest/api/content/search?start=9" },
      };
      const { fetchImpl } = capturingFetch(jsonResponse(body));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      const result = await client.searchContent("space = ARCH", 6, 25);

      expect(result).toEqual(body);
    });
  });

  describe("on a non-2xx response", () => {
    it("throws a classified ConnectorError instead of resolving", async () => {
      const { fetchImpl } = capturingFetch(new Response("nope", { status: 404 }));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toMatchObject({
        name: "ConnectorError",
        kind: "permanent",
        message: "Confluence API request failure (HTTP 404)",
      });
    });

    it("classifies HTTP 429 as 'rate_limited', carrying the Retry-After header", async () => {
      const response = new Response("rate limited", { status: 429, headers: { "retry-after": "12" } });
      const { fetchImpl } = capturingFetch(response);
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toMatchObject({
        kind: "rate_limited",
        retryAfterSeconds: 12,
      });
    });

    it("carries the response body text as the thrown error's cause", async () => {
      const { fetchImpl } = capturingFetch(new Response('{"message":"bad cql"}', { status: 400 }));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toMatchObject({
        cause: '{"message":"bad cql"}',
      });
    });

    it("does not read the JSON body of a non-2xx response", async () => {
      // If this ever called response.json() on an error body, this test's
      // malformed JSON would throw a raw SyntaxError instead of the expected
      // classified ConnectorError.
      const { fetchImpl } = capturingFetch(new Response("not json at all {{{", { status: 500 }));
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toMatchObject({ kind: "transient" });
    });
  });

  describe("on a network failure", () => {
    it("throws a classified transient ConnectorError instead of the raw rejection", async () => {
      const fetchImpl: FetchImpl = async () => {
        throw new Error("ECONNRESET");
      };
      const client = new ConfluenceApiClient("https://acme.atlassian.net/wiki", "tok", fetchImpl);

      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toMatchObject({
        name: "ConnectorError",
        kind: "transient",
      });
      await expect(client.searchContent("space = ARCH", 0, 25)).rejects.toThrow(/ECONNRESET/);
    });
  });
});

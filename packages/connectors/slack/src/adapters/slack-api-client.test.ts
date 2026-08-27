// Unit tests for `SlackApiClient` itself (as opposed to
// `slack-connector.test.ts`, which exercises it only incidentally through
// `SlackConnector`). `fetchImpl` is the port this adapter takes (architecture
// rule 2 — infra depends on domain, never the reverse; the injected `fetch`
// is this file's only infrastructure seam), so scripting it directly here —
// rather than a real network call — is a unit test, not a violation of
// rule-testing.md's "integration tests use real dependencies": there is no
// real dependency to speak to (Slack's Web API isn't a local/containerized
// service like Postgres), and the recorded-response HTTP round trip is
// already covered once, at the connector level, by
// `slack-connector.integration.test.ts`.
import { describe, expect, it } from "vitest";

import type { FetchImpl } from "./slack-api-client.js";
import { SlackApiClient } from "./slack-api-client.js";

function jsonFetch(body: unknown, status = 200, headers: Record<string, string> = {}): FetchImpl {
  return async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function rawFetch(text: string, status = 200, headers: Record<string, string> = {}): FetchImpl {
  return async () => new Response(text, { status, headers });
}

describe("SlackApiClient#userDisplayName", () => {
  it("falls back to real_name when the user has no profile at all", async () => {
    const client = new SlackApiClient("t", jsonFetch({ ok: true, user: { real_name: "Fallback Name" } }));

    await expect(client.userDisplayName("U1")).resolves.toBe("Fallback Name");
  });

  it("resolves null (not a thrown error) when the response carries no user field", async () => {
    const client = new SlackApiClient("t", jsonFetch({ ok: true }));

    await expect(client.userDisplayName("U1")).resolves.toBeNull();
  });

  it("prefers profile.display_name over profile.real_name when both are present", async () => {
    const client = new SlackApiClient(
      "t",
      jsonFetch({ ok: true, user: { real_name: "Top-level Real Name", profile: { display_name: "Display", real_name: "Profile Real Name" } } }),
    );

    await expect(client.userDisplayName("U1")).resolves.toBe("Display");
  });

  it("falls back to profile.real_name when profile has no display_name", async () => {
    const client = new SlackApiClient("t", jsonFetch({ ok: true, user: { profile: { real_name: "Profile Real Name" } } }));

    await expect(client.userDisplayName("U1")).resolves.toBe("Profile Real Name");
  });
});

describe("SlackApiClient#history", () => {
  it("defaults messages to an empty array when the response omits the field", async () => {
    const client = new SlackApiClient("t", jsonFetch({ ok: true, has_more: false }));

    const page = await client.history("C1", { limit: 100 });

    expect(page.messages).toEqual([]);
  });

  it("defaults nextCursor to null (not a thrown error) when has_more is true but response_metadata is missing", async () => {
    const client = new SlackApiClient("t", jsonFetch({ ok: true, has_more: true }));

    const page = await client.history("C1", { limit: 100 });

    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeNull();
  });
});

describe("SlackApiClient error classification", () => {
  it("throws a classified ConnectorError (not a raw TypeError) when the response body is not valid JSON", async () => {
    const client = new SlackApiClient("t", rawFetch("not json", 200));

    await expect(client.history("C1", { limit: 100 })).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
      message: "Slack API request failure (HTTP 200)",
    });
  });

  it("threads the retry-after header's value into retryAfterSeconds even when the 429 body is not valid JSON", async () => {
    const client = new SlackApiClient("t", rawFetch("not json", 429, { "retry-after": "7" }));

    await expect(client.history("C1", { limit: 100 })).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "rate_limited",
      retryAfterSeconds: 7,
    });
  });
});

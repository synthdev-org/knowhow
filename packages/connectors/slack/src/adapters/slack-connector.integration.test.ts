// The ONE integration contract test for this connector (rule-testing.md:
// "few, one per adapter"; plan-phase-3.md: "Per connector, one integration
// contract test against its real source API"). Mirrors confluence/'s own
// precedent (and the Bedrock/Vertex precedent it in turn mirrors): a
// recorded-response variant runs routinely against a REAL local HTTP server
// standing in for Slack's Web API (there's no real Slack credential in this
// environment), catching request/response-shape regressions; a live variant
// is gated behind SLACK_LIVE_TEST and never blocks CI without real
// credentials.
//
// JUDGMENT CALL: this connector's real HTTP client always targets
// `https://slack.com/api` (unlike Confluence's per-tenant `baseUrl`), so the
// recorded-response server can't simply substitute for the client's base
// URL the way confluence/'s test does. `SlackApiClient`/`SlackConnector`
// therefore aren't reconfigurable to point at the local test server; this
// test drives the local server as a `fetchImpl` swap instead (the same
// injection point every other test in this module already uses), which
// still proves the SAME thing a base-URL swap would: a real HTTP round trip
// through the real `fetch` machinery, against a real listening TCP server,
// is mapped correctly end-to-end.
import { createServer, type Server } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SlackConnector, type SlackInstanceConfig } from "./slack-connector.js";

describe("SlackConnector — recorded-response contract test", () => {
  let server: Server;
  let baseUrl: string;
  const expectedToken = "acme-test-bot-token";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_auth" }));
        return;
      }

      // A THREAD ROOT (thread_ts === ts) rather than an unthreaded message —
      // keeps this test's HTTP surface to exactly the two Slack endpoints it
      // sets out to prove (history + replies) without also dragging in a
      // digest-bucket re-drain's extra `conversations.history` round trip
      // (an unthreaded message would trigger one; see slack-connector.ts).
      const rootMessage = {
        type: "message",
        ts: "1784887200.000100",
        thread_ts: "1784887200.000100",
        user: "U1",
        text: "Deploy is live &amp; looking good <@U2>",
        reply_count: 1,
      };

      if (url.pathname === "/api/conversations.history") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, messages: [rootMessage], has_more: false, response_metadata: {} }));
        return;
      }

      if (url.pathname === "/api/conversations.replies") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, messages: [rootMessage], has_more: false, response_metadata: {} }));
        return;
      }

      if (url.pathname === "/api/users.info") {
        const userId = url.searchParams.get("user");
        const names: Record<string, string> = { U1: "Ada", U2: "Grace" };
        const name = userId ? names[userId] : undefined;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(name ? JSON.stringify({ ok: true, user: { profile: { display_name: name } } }) : JSON.stringify({ ok: false, error: "user_not_found" }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a bound TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  function localFetch(): typeof fetch {
    // Rewrites the fixed `https://slack.com/api/<method>` target onto the
    // local test server, preserving path/query — the one piece of test-only
    // indirection this contract test needs (see module doc comment above).
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const original = new URL(String(input));
      const rewritten = new URL(`${baseUrl}${original.pathname}${original.search}`);
      return fetch(rewritten, init);
    }) as typeof fetch;
  }

  function instance(overrides: Partial<SlackInstanceConfig> = {}): SlackInstanceConfig {
    return {
      connectorInstance: "acme-slack",
      tenantId: "acme",
      botToken: expectedToken,
      channels: [{ containerKey: "C1" }],
      ...overrides,
    };
  }

  it("fetches and maps a real HTTP response into a normalized, speaker-attributed transcript upsert event", async () => {
    const connector = new SlackConnector([instance()], localFetch());

    const response = await connector.fetchChanges({ tenantId: "acme", containerKey: "C1", cursor: null, limit: 25 });

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: "C1:1784887200.000100",
          format: "thread",
          content: "Ada: Deploy is live & looking good @Grace",
        }),
      },
    ]);
  });

  it("surfaces a Slack 'invalid_auth' response as a ConnectorError of kind 'auth'", async () => {
    const connector = new SlackConnector([instance({ botToken: "wrong-token" })], localFetch());

    await expect(
      connector.fetchChanges({ tenantId: "acme", containerKey: "C1", cursor: null, limit: 25 }),
    ).rejects.toMatchObject({ name: "ConnectorError", kind: "auth" });
  });
});

// -- Live variant — gated, never blocks CI without real credentials --------
describe.skipIf(!process.env.SLACK_LIVE_TEST)("SlackConnector — live Slack API (gated)", () => {
  it("fetches at least a first page from a real sandbox channel without throwing", async () => {
    const botToken = process.env.SLACK_LIVE_BOT_TOKEN;
    const containerKey = process.env.SLACK_LIVE_CHANNEL_ID;
    if (!botToken || !containerKey) {
      throw new Error("SLACK_LIVE_TEST is set but SLACK_LIVE_BOT_TOKEN/SLACK_LIVE_CHANNEL_ID are not");
    }

    const connector = new SlackConnector([
      { connectorInstance: "live", tenantId: "live", botToken, channels: [{ containerKey }] },
    ]);

    const response = await connector.fetchAll({ tenantId: "live", containerKey, cursor: null, limit: 1 });

    expect(Array.isArray(response.events)).toBe(true);
    expect(typeof response.cursor).toBe("string");
  });
});

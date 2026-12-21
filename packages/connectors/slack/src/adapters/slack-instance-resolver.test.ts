import { describe, expect, it } from "vitest";

import type { SlackInstanceResolver } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./slack-api-client.js";
import { SlackConnector } from "./slack-connector.js";
import { probeSlackChannel } from "./slack-probe.js";

const REQ = { tenantId: "t1", containerKey: "C0123456789", cursor: null, limit: 10 };
const emptyPage: FetchImpl = async () => new Response(JSON.stringify({ ok: true, messages: [], has_more: false }), { status: 200 });

function recordingFetch(): { fetchImpl: FetchImpl; auth: string[] } {
  const auth: string[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    auth.push(String((init?.headers as Record<string, string>).Authorization));
    return emptyPage(input, init);
  };
  return { fetchImpl, auth };
}

describe("SlackConnector with a resolver", () => {
  it("resolves the credential on every call, so a replaced token is used on the next fetch", async () => {
    let token = "xoxb-first";
    const resolver: SlackInstanceResolver = { resolve: async () => ({ botToken: token }) };
    const { fetchImpl, auth } = recordingFetch();
    const connector = new SlackConnector(resolver, fetchImpl);
    await connector.fetchAll(REQ);
    token = "xoxb-second";
    await connector.fetchAll(REQ);
    expect(auth).toEqual(["Bearer xoxb-first", "Bearer xoxb-second"]);
  });

  it("a miss is permanent", async () => {
    const connector = new SlackConnector({ resolve: async () => undefined }, emptyPage);
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
  });

  it("a resolver rejection is transient and its text (which could carry detail) is not repeated", async () => {
    const connector = new SlackConnector({ resolve: async () => Promise.reject(new Error("db said xoxb-leaky")) }, emptyPage);
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "transient" });
    expect((error as Error).message).not.toContain("xoxb-leaky");
  });

  it("a refused token surfaces as an auth error with no token in the message", async () => {
    const refused: FetchImpl = async () => new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 });
    const connector = new SlackConnector({ resolve: async () => ({ botToken: "xoxb-secret-value" }) }, refused);
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "auth" });
    expect((error as Error).message).not.toContain("xoxb-secret-value");
  });
});

describe("probeSlackChannel", () => {
  const answer = (body: unknown, status = 200): FetchImpl => async () => new Response(JSON.stringify(body), { status });

  it.each([
    [{ ok: true, messages: [] }, "ok"],
    [{ ok: false, error: "invalid_auth" }, "refused"],
    [{ ok: false, error: "not_in_channel" }, "refused"],
    [{ ok: false, error: "channel_not_found" }, "refused"],
    [{ ok: false, error: "ratelimited" }, "unreachable"],
  ])("maps %j to %s and never returns upstream text", async (body, outcome) => {
    expect(await probeSlackChannel("C0123456789", "xoxb-t", answer(body))).toBe(outcome);
  });

  it("a network failure or non-JSON body is unreachable", async () => {
    expect(await probeSlackChannel("C0123456789", "xoxb-t", async () => Promise.reject(new Error("boom")))).toBe("unreachable");
    expect(await probeSlackChannel("C0123456789", "xoxb-t", async () => new Response("<html>", { status: 502 }))).toBe("unreachable");
  });

  it("asks for one message from the named channel with the token as a bearer header, not in the URL", async () => {
    let seen: { url: string; auth: string } | undefined;
    await probeSlackChannel("C0123456789", "xoxb-t", async (input, init) => {
      seen = { url: String(input), auth: String((init?.headers as Record<string, string>).Authorization) };
      return new Response(JSON.stringify({ ok: true }));
    });
    expect(seen?.url).toContain("channel=C0123456789");
    expect(seen?.url).not.toContain("xoxb-t");
    expect(seen?.auth).toBe("Bearer xoxb-t");
  });
});

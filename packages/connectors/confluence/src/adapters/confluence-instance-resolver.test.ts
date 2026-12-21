import { describe, expect, it } from "vitest";

import type { ConfluenceInstanceResolver, ResolvedConfluenceContainer } from "../domain/instance-resolver.js";
import type { FetchImpl } from "./confluence-api-client.js";
import { ConfluenceConnector } from "./confluence-connector.js";
import { probeConfluenceContainer } from "./confluence-probe.js";
import { currentPage, errorFetch, scriptedFetch } from "./confluence-test-support.js";

const REQ = { tenantId: "t1", containerKey: "DEV", cursor: null, limit: 10 };
const SECRET = "atl-secret-token-value";
const resolved = (over: Partial<ResolvedConfluenceContainer> = {}): ResolvedConfluenceContainer => ({
  baseUrl: "https://acme.atlassian.net/wiki",
  apiToken: SECRET,
  container: { containerKey: "DEV", mode: "space" },
  ...over,
});
const one = scriptedFetch({ 0: { results: [currentPage({ id: "1" })], hasNext: false } });

function recording(): { fetchImpl: FetchImpl; auth: string[]; urls: string[] } {
  const auth: string[] = [];
  const urls: string[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    auth.push(String((init?.headers as Record<string, string>).Authorization));
    urls.push(String(input));
    return one(input, init);
  };
  return { fetchImpl, auth, urls };
}

describe("ConfluenceConnector with a resolver", () => {
  it("resolves the credential on every call, so a replaced token is used on the next fetch", async () => {
    let token = "first";
    const { fetchImpl, auth } = recording();
    const connector = new ConfluenceConnector({ resolve: async () => resolved({ apiToken: token }) }, fetchImpl);
    await connector.fetchAll(REQ);
    token = "second";
    await connector.fetchAll(REQ);
    expect(auth).toEqual(["Bearer first", "Bearer second"]);
  });

  it("sends Basic auth when the resolved instance has an email (Cloud) and Bearer when not (Data Center)", async () => {
    const { fetchImpl, auth } = recording();
    await new ConfluenceConnector({ resolve: async () => resolved({ email: "a@b.c" }) }, fetchImpl).fetchAll(REQ);
    await new ConfluenceConnector({ resolve: async () => resolved() }, fetchImpl).fetchAll(REQ);
    expect(auth[0]).toBe(`Basic ${Buffer.from(`a@b.c:${SECRET}`).toString("base64")}`);
    expect(auth[1]).toBe(`Bearer ${SECRET}`);
  });

  it("a miss is permanent", async () => {
    const connector = new ConfluenceConnector({ resolve: async () => undefined }, one);
    await expect(connector.fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
  });

  it("a resolver rejection is transient and its text is not repeated", async () => {
    const connector = new ConfluenceConnector({ resolve: async () => Promise.reject(new Error(`db said ${SECRET}`)) }, one);
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "transient" });
    expect((error as Error).message).not.toContain(SECRET);
  });

  it("a refused token is an auth error with no token in the message", async () => {
    const connector = new ConfluenceConnector({ resolve: async () => resolved() }, errorFetch(401));
    const error = await connector.fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "auth" });
    expect((error as Error).message).not.toContain(SECRET);
  });
});

describe("restricted (project-built) instances", () => {
  const restricted = (over: Partial<ResolvedConfluenceContainer> = {}): ConfluenceInstanceResolver => ({ resolve: async () => resolved({ restricted: true, ...over }) });

  it("use restrictedFetch, never the plain fetch; unrestricted instances use the plain fetch, never restrictedFetch", async () => {
    const plain = recording();
    const guarded = recording();
    await new ConfluenceConnector(restricted(), plain.fetchImpl, guarded.fetchImpl).fetchAll(REQ);
    expect([plain.urls.length, guarded.urls.length]).toEqual([0, 1]);
    await new ConfluenceConnector({ resolve: async () => resolved() }, plain.fetchImpl, guarded.fetchImpl).fetchAll(REQ);
    expect([plain.urls.length, guarded.urls.length]).toEqual([1, 1]);
  });

  it("fail permanently when no restricted fetch is configured (fail closed, never falls back to the plain fetch)", async () => {
    const plain = recording();
    await expect(new ConfluenceConnector(restricted(), plain.fetchImpl).fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
    expect(plain.urls).toEqual([]);
  });

  it.each([
    { containerKey: 'DEV" or space = "OPS', mode: "space" as const },
    { containerKey: "~person", mode: "space" as const },
    { containerKey: "", mode: "space" as const },
    { containerKey: "12", mode: "page_subtree" as const, rootPageId: '12" or id = "13' },
    { containerKey: "12", mode: "page_subtree" as const, rootPageId: "13" },
    { containerKey: "12a", mode: "page_subtree" as const, rootPageId: "12a" },
  ])("re-validate the container id before CQL is built: %j", async (container) => {
    const guarded = recording();
    await expect(new ConfluenceConnector(restricted({ container }), undefined, guarded.fetchImpl).fetchAll(REQ)).rejects.toMatchObject({ kind: "permanent" });
    expect(guarded.urls).toEqual([]);
  });

  it.each(["https://user:pw@wiki.example.test", "https://wiki.example.test/?x=1", "https://wiki.example.test/#frag", "not a url"])(
    "refuse a stored base URL with userinfo, query or fragment, without a request or its text in the error: %s",
    async (baseUrl) => {
      const guarded = recording();
      const err = await new ConfluenceConnector(restricted({ baseUrl }), undefined, guarded.fetchImpl).fetchAll(REQ).catch((e: Error) => e);
      expect(err).toMatchObject({ kind: "permanent" });
      expect(String((err as Error).message)).not.toContain("pw@");
      expect(guarded.urls).toEqual([]);
    },
  );

  it("do not re-validate env instances (a personal space key stays valid there)", async () => {
    const { fetchImpl, urls } = recording();
    await new ConfluenceConnector({ resolve: async () => resolved({ container: { containerKey: "~me", mode: "space" } }) }, fetchImpl).fetchAll(REQ);
    expect(urls).toHaveLength(1);
  });

  it.each(["RedirectBlockedError", "HostNotAllowedError"])("a %s from the guarded fetch is a permanent error with fixed text", async (name) => {
    const blocked: FetchImpl = async () => {
      throw Object.assign(new Error(`internal detail ${SECRET}`), { name });
    };
    const error = await new ConfluenceConnector(restricted(), undefined, blocked).fetchAll(REQ).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ kind: "permanent" });
    expect((error as Error).message).not.toContain(SECRET);
  });
});

describe("probeConfluenceContainer", () => {
  const target = { baseUrl: "https://acme.atlassian.net/wiki", container: { containerKey: "DEV", mode: "space" as const } };

  it("ok on a 200, with limit 1", async () => {
    const { fetchImpl, urls } = recording();
    expect(await probeConfluenceContainer(target, SECRET, fetchImpl)).toBe("ok");
    expect(new URL(urls[0]!).searchParams.get("limit")).toBe("1");
  });

  it.each([
    [401, "refused"],
    [403, "refused"],
    [404, "refused"],
    [500, "unreachable"],
    [429, "unreachable"],
  ])("maps HTTP %i to %s", async (status, outcome) => {
    expect(await probeConfluenceContainer(target, SECRET, errorFetch(status))).toBe(outcome);
  });

  it("a network failure is unreachable; a blocked host is refused; neither leaks text", async () => {
    const down: FetchImpl = async () => Promise.reject(new Error(`ECONNREFUSED ${SECRET}`));
    expect(await probeConfluenceContainer(target, SECRET, down)).toBe("unreachable");
    const blocked: FetchImpl = async () => Promise.reject(Object.assign(new Error("x"), { name: "HostNotAllowedError" }));
    expect(await probeConfluenceContainer(target, SECRET, blocked)).toBe("refused");
  });

  it("passes a timeout signal to the fetch", async () => {
    let signal: AbortSignal | null | undefined;
    await probeConfluenceContainer(target, SECRET, async (input, init) => ((signal = init?.signal), one(input, init)));
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

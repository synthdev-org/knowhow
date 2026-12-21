import { describe, expect, it } from "vitest";

import type { ProbeOutcome, SourceProbe } from "../domain/ports.js";
import { ConfluenceSourceDescriptor, normalizeConfluenceBaseUrl } from "./confluence-source-descriptor.js";

const TOKEN = "atl-api-token-1234567890";
const BASE = "https://acme.atlassian.net/wiki";
const ctx = { tenantId: "t1", takenKeys: new Set<string>() };

function setup(outcome: ProbeOutcome = "ok", allowed: (url: URL) => boolean = () => true) {
  const calls: Array<Parameters<SourceProbe["probe"]>[0]> = [];
  const hostChecks: string[] = [];
  const descriptor = new ConfluenceSourceDescriptor({
    probe: { probe: async (r) => (calls.push(r), outcome) },
    isAllowedHost: async (url) => (hostChecks.push(url.href), allowed(url)),
  });
  return { descriptor, calls, hostChecks };
}
const update = (over: Record<string, unknown> = {}) => ({
  ...ctx,
  currentKey: "ENG",
  currentConfig: { baseUrl: BASE, mode: "space", spaceKey: "ENG", email: "a@b.co", ...over },
});

describe("normalizeConfluenceBaseUrl", () => {
  it.each([
    ["https://Acme.Atlassian.net/wiki/", BASE],
    ["https://acme.atlassian.net:443/wiki", BASE],
    ["https://confluence.corp.example", "https://confluence.corp.example"],
    ["https://confluence.corp.example:8443/", "https://confluence.corp.example:8443"],
  ])("normalises %s", (input, expected) => expect(normalizeConfluenceBaseUrl(input)).toBe(expected));

  it.each(["http://acme.atlassian.net", "https://u:p@acme.atlassian.net", "https://a.net/?x=1", "https://a.net/#f", "https://a.net?", "ftp://a.net", "not a url", "", 5, `https://a.net/${"x".repeat(300)}`])(
    "rejects %j",
    (input) => expect(() => normalizeConfluenceBaseUrl(input)).toThrow(),
  );
});

describe("ConfluenceSourceDescriptor create", () => {
  it("accepts a space, upper-cases its key, keeps the token out of the config and probes with the normalised target", async () => {
    const { descriptor, calls, hostChecks } = setup();
    const out = await descriptor.validate({ baseUrl: "https://Acme.atlassian.net/wiki/", spaceKey: "eng", email: "a@b.co", token: TOKEN }, ctx);
    expect(out).toEqual({
      containerKey: "ENG",
      config: { baseUrl: BASE, mode: "space", spaceKey: "ENG", email: "a@b.co" },
      secret: { kind: "confluence_api_token", value: TOKEN },
    });
    expect(JSON.stringify(out.config)).not.toContain(TOKEN);
    expect(calls).toEqual([{ tenantId: "t1", source: "confluence", target: { baseUrl: BASE, email: "a@b.co", mode: "space", containerKey: "ENG" }, token: TOKEN }]);
    expect(hostChecks).toEqual([`${BASE}`]);
  });

  it("accepts a page subtree keyed by its page id, with no email (Data Center)", async () => {
    const out = await setup().descriptor.validate({ baseUrl: "https://wiki.corp.example", mode: "page_subtree", rootPageId: "12345", token: TOKEN }, ctx);
    expect(out.containerKey).toBe("12345");
    expect(out.config).toEqual({ baseUrl: "https://wiki.corp.example", mode: "page_subtree", rootPageId: "12345" });
  });

  it.each(['ENG" or space = "OPS', "~person", "EN G", "", "ENG\n", 5, undefined])("rejects space key %j (CQL injection, personal spaces)", async (spaceKey) => {
    await expect(setup().descriptor.validate({ baseUrl: BASE, spaceKey, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "spaceKey" });
  });

  it.each(['1" or id = "2', "12a", "", "1".repeat(20), undefined])("rejects page id %j", async (rootPageId) => {
    await expect(setup().descriptor.validate({ baseUrl: BASE, mode: "page_subtree", rootPageId, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "rootPageId" });
  });

  it("rejects unknown settings, a bad mode and a bad email", async () => {
    const { descriptor } = setup();
    await expect(descriptor.validate({ baseUrl: BASE, spaceKey: "ENG", token: TOKEN, cql: "x" }, ctx)).rejects.toMatchObject({ field: "cql" });
    await expect(descriptor.validate({ baseUrl: BASE, spaceKey: "ENG", token: TOKEN, mode: "tree" }, ctx)).rejects.toMatchObject({ field: "mode" });
    await expect(descriptor.validate({ baseUrl: BASE, spaceKey: "ENG", token: TOKEN, email: "nope" }, ctx)).rejects.toMatchObject({ field: "email" });
  });

  it("requires a token on create", async () => {
    await expect(setup().descriptor.validate({ baseUrl: BASE, spaceKey: "ENG" }, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_required" });
  });

  it.each(["has space", "x".repeat(1001), 42])("rejects a malformed token (%j) without echoing it", async (token) => {
    const error = await setup().descriptor.validate({ baseUrl: BASE, spaceKey: "ENG", token }, ctx).catch((e: Error) => e);
    expect(error).toMatchObject({ field: "token", reason: "invalid_credential" });
    expect((error as Error).message).not.toContain(String(token));
  });

  it("rejects a bad baseUrl without echoing it, and never probes", async () => {
    const { descriptor, calls } = setup();
    const error = await descriptor.validate({ baseUrl: "https://u:secret-pw@x.net", spaceKey: "ENG", token: TOKEN }, ctx).catch((e: Error) => e);
    expect(error).toMatchObject({ field: "baseUrl" });
    expect((error as Error).message).not.toContain("secret-pw");
    expect(calls).toEqual([]);
  });

  it("rejects a host the guard refuses, and when the guard itself throws, before probing; the message does not say why", async () => {
    const refused = setup("ok", () => false);
    const e1 = await refused.descriptor.validate({ baseUrl: "https://169.254.169.254", spaceKey: "ENG", token: TOKEN }, ctx).catch((e: Error) => e);
    // regression: a blocked host answers exactly like an unreachable one (no oracle for which internal names resolve)
    const down = await setup("unreachable").descriptor.validate({ baseUrl: BASE, spaceKey: "ENG", token: TOKEN }, ctx).catch((e: Error) => e);
    expect(e1).toMatchObject({ field: "token", reason: "target_unreachable", message: (down as Error).message });
    expect(refused.calls).toEqual([]);
    const throwing = new ConfluenceSourceDescriptor({ probe: { probe: async () => "ok" }, isAllowedHost: async () => Promise.reject(new Error("dns down")) });
    await expect(throwing.validate({ baseUrl: BASE, spaceKey: "ENG", token: TOKEN }, ctx)).rejects.toMatchObject({ field: "token", reason: "target_unreachable" });
  });

  it("maps a refused or unreachable probe to generic errors", async () => {
    const v = { baseUrl: BASE, spaceKey: "ENG", token: TOKEN };
    await expect(setup("refused").descriptor.validate(v, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_refused" });
    await expect(setup("unreachable").descriptor.validate(v, ctx)).rejects.toMatchObject({ field: "token", reason: "target_unreachable" });
  });

  it("treats a space key taken in another case (env claims) as a duplicate", async () => {
    await expect(setup().descriptor.validate({ baseUrl: BASE, spaceKey: "eng", token: TOKEN }, { ...ctx, takenKeys: new Set(["Eng"]) })).rejects.toMatchObject({ reason: "duplicate" });
  });
});

describe("ConfluenceSourceDescriptor update (keep-secret rule, R3)", () => {
  it("a blank token keeps the stored credential while baseUrl and email are unchanged, even if the baseUrl is only written differently", async () => {
    const { descriptor, calls } = setup();
    for (const input of [{}, { baseUrl: "https://ACME.atlassian.net:443/wiki/" }, { email: "a@b.co", spaceKey: "eng" }]) {
      const out = await descriptor.validate(input, update());
      expect(out.secret).toBeUndefined();
      expect(out.config).toMatchObject({ baseUrl: BASE, email: "a@b.co" });
    }
    expect(calls).toEqual([]);
  });

  it("a changed baseUrl without a token is rejected (the token would go to a new host)", async () => {
    const { descriptor, calls } = setup();
    await expect(descriptor.validate({ baseUrl: "https://evil.example/wiki" }, update())).rejects.toMatchObject({ field: "token", reason: "credential_required" });
    await expect(descriptor.validate({ baseUrl: "https://evil.example/wiki", token: "" }, update())).rejects.toMatchObject({ field: "token" });
    expect(calls).toEqual([]);
  });

  it("a changed or removed email without a token is rejected", async () => {
    const { descriptor } = setup();
    await expect(descriptor.validate({ email: "other@b.co" }, update())).rejects.toMatchObject({ field: "token" });
    await expect(descriptor.validate({ email: "" }, update())).rejects.toMatchObject({ field: "token" });
  });

  it("a new token with a changed baseUrl is checked against the guard and probed, then replaces the secret", async () => {
    const { descriptor, calls, hostChecks } = setup();
    const out = await descriptor.validate({ baseUrl: "https://wiki.other.example", token: TOKEN }, update());
    expect(out.secret).toEqual({ kind: "confluence_api_token", value: TOKEN });
    expect(hostChecks).toEqual(["https://wiki.other.example/"]);
    expect(calls).toHaveLength(1);
  });

  it("the container key and the mode cannot change", async () => {
    const { descriptor } = setup();
    await expect(descriptor.validate({ spaceKey: "OPS", token: TOKEN }, update())).rejects.toMatchObject({ field: "spaceKey" });
    await expect(descriptor.validate({ mode: "page_subtree", rootPageId: "123", token: TOKEN }, update())).rejects.toMatchObject({ field: "mode" });
  });
});

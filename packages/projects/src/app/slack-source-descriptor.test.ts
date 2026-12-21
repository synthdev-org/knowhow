import { describe, expect, it } from "vitest";

import type { ProbeOutcome, SourceProbe } from "../domain/ports.js";
import { SlackSourceDescriptor } from "./slack-source-descriptor.js";

const TOKEN = "xoxb-123456789012-abcdefghijklmnop";
const CH = "C0123456789";

function setup(outcome: ProbeOutcome = "ok") {
  const calls: Array<Parameters<SourceProbe["probe"]>[0]> = [];
  const descriptor = new SlackSourceDescriptor({ probe: { probe: async (r) => (calls.push(r), outcome) } });
  return { descriptor, calls };
}
const ctx = { tenantId: "t1", takenKeys: new Set<string>() };

describe("SlackSourceDescriptor", () => {
  it("accepts a channel and token, keeps the token out of the config and returns it as a slack_bot_token secret", async () => {
    const { descriptor, calls } = setup();
    const out = await descriptor.validate({ channelId: CH, token: TOKEN, digestGranularity: "week" }, ctx);
    expect(out).toEqual({ containerKey: CH, config: { channelId: CH, digestGranularity: "week" }, secret: { kind: "slack_bot_token", value: TOKEN } });
    expect(JSON.stringify(out.config)).not.toContain(TOKEN);
    expect(calls).toEqual([{ tenantId: "t1", source: "slack", target: { channelId: CH }, token: TOKEN }]);
  });

  it("accepts a private channel id the bot was invited to", async () => {
    expect((await setup().descriptor.validate({ channelId: "G0123456789", token: TOKEN }, ctx)).containerKey).toBe("G0123456789");
  });

  it.each(["D0123456789", "C1", "c0123456789", "C0123456789 ", "C0123456789/../x", "", 5, undefined])("rejects channel id %j", async (channelId) => {
    await expect(setup().descriptor.validate({ channelId, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "channelId" });
  });

  it("requires a token on create", async () => {
    await expect(setup().descriptor.validate({ channelId: CH }, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_required" });
  });

  it.each(["xoxp-123456789012-abcdefghijklmnop", "xoxb-short", "xoxb-bad token with spaces", 42])("rejects a token that is not a bot token (%j) without echoing it", async (token) => {
    const error = await setup().descriptor.validate({ channelId: CH, token }, ctx).catch((e: Error) => e);
    expect(error).toMatchObject({ field: "token", reason: "invalid_credential" });
    expect((error as Error).message).not.toContain(typeof token === "string" ? token.slice(5) : "\u0000");
  });

  it("maps a refused or unreachable probe to generic errors and stores nothing", async () => {
    await expect(setup("refused").descriptor.validate({ channelId: CH, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "token", reason: "credential_refused" });
    await expect(setup("unreachable").descriptor.validate({ channelId: CH, token: TOKEN }, ctx)).rejects.toMatchObject({ field: "token", reason: "target_unreachable" });
  });

  it("rejects a channel another source of the tenant already uses", async () => {
    await expect(setup().descriptor.validate({ channelId: CH, token: TOKEN }, { ...ctx, takenKeys: new Set([CH]) })).rejects.toMatchObject({ field: "channelId", reason: "duplicate" });
  });

  it("rejects unknown keys (strict)", async () => {
    await expect(setup().descriptor.validate({ channelId: CH, token: TOKEN, baseUrl: "https://evil" }, ctx)).rejects.toMatchObject({ field: "baseUrl" });
  });

  it("rejects a bad digest granularity", async () => {
    await expect(setup().descriptor.validate({ channelId: CH, token: TOKEN, digestGranularity: "year" }, ctx)).rejects.toMatchObject({ field: "digestGranularity" });
  });

  describe("update", () => {
    const upd = { ...ctx, currentKey: CH, currentConfig: { channelId: CH } };
    it("a blank token keeps the stored one without probing", async () => {
      const { descriptor, calls } = setup();
      for (const blank of [{}, { token: "" }, { channelId: CH, digestGranularity: "hour" }]) {
        const out = await descriptor.validate(blank, upd);
        expect(out.secret).toBeUndefined();
        expect(out.containerKey).toBe(CH);
      }
      expect(calls).toEqual([]);
    });

    it("a new token is probed against the existing channel and replaces the secret", async () => {
      const { descriptor, calls } = setup();
      const out = await descriptor.validate({ token: TOKEN }, upd);
      expect(out.secret?.value).toBe(TOKEN);
      expect(calls[0]?.target).toEqual({ channelId: CH });
    });

    it("the channel cannot change, with or without a new token", async () => {
      await expect(setup().descriptor.validate({ channelId: "C9999999999" }, upd)).rejects.toMatchObject({ field: "channelId" });
      await expect(setup().descriptor.validate({ channelId: "C9999999999", token: TOKEN }, upd)).rejects.toMatchObject({ field: "channelId" });
    });
  });
});

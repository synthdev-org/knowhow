import { describe, expect, it } from "vitest";

import { normalizeMessageText, renderTranscript, resolveSpeakerLabel } from "./render-transcript.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

describe("resolveSpeakerLabel", () => {
  it("resolves a known user id to its display name", () => {
    expect(resolveSpeakerLabel("U1", new Map([["U1", "Ada"]]))).toBe("Ada");
  });

  it("falls back to the raw user id when no display name is known", () => {
    expect(resolveSpeakerLabel("U1", new Map())).toBe("U1");
  });

  it("labels a message with no author as 'Unknown'", () => {
    expect(resolveSpeakerLabel(null, new Map())).toBe("Unknown");
    expect(resolveSpeakerLabel(undefined, new Map())).toBe("Unknown");
  });
});

describe("normalizeMessageText", () => {
  it("decodes Slack's HTML entity escaping", () => {
    expect(normalizeMessageText("Tom &amp; Jerry &lt;3 &gt; 2", new Map())).toBe("Tom & Jerry <3 > 2");
  });

  it("resolves a user mention to its display name", () => {
    expect(normalizeMessageText("hey <@U1> can you review this?", new Map([["U1", "Ada"]]))).toBe(
      "hey @Ada can you review this?",
    );
  });

  it("falls back to the raw user id for an unresolved mention", () => {
    expect(normalizeMessageText("hey <@U9>", new Map())).toBe("hey @U9");
  });

  it("renders a channel mention as #name", () => {
    expect(normalizeMessageText("see <#C123|general>", new Map())).toBe("see #general");
  });

  it("renders a labeled link as 'label (url)'", () => {
    expect(normalizeMessageText("check <https://example.com|the docs>", new Map())).toBe("check the docs (https://example.com)");
  });

  it("renders a bare link as just the url", () => {
    expect(normalizeMessageText("see <https://example.com>", new Map())).toBe("see https://example.com");
  });
});

describe("renderTranscript", () => {
  const messages: SlackMessageApiPayload[] = [
    { type: "message", ts: "1784887200.000200", user: "U2", text: "sounds good" },
    { type: "message", ts: "1784887200.000100", user: "U1", text: "morning all" },
  ];

  it("renders messages in chronological order, sorting out of input order", () => {
    const transcript = renderTranscript(messages, new Map([["U1", "Ada"], ["U2", "Grace"]]));

    expect(transcript).toBe("Ada: morning all\nGrace: sounds good");
  });

  it("falls back to raw user ids when no display names are given", () => {
    const transcript = renderTranscript(messages, new Map());

    expect(transcript).toBe("U1: morning all\nU2: sounds good");
  });
});

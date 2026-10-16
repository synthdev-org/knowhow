import { describe, expect, it } from "vitest";

import { mapThreadToSourceDocument } from "./map-thread.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

const ROOT: SlackMessageApiPayload = {
  type: "message",
  ts: "1784887200.000100",
  thread_ts: "1784887200.000100",
  user: "U1",
  text: "kicking off a thread",
  reply_count: 1,
};

const REPLY: SlackMessageApiPayload = {
  type: "message",
  ts: "1784887260.000200",
  thread_ts: "1784887200.000100",
  user: "U2",
  text: "replying here",
};

describe("mapThreadToSourceDocument", () => {
  it("maps a thread's messages to a SourceDocument with sourceId channel:rootTs", () => {
    const doc = mapThreadToSourceDocument("C1", [ROOT, REPLY], new Map([["U1", "Ada"], ["U2", "Grace"]]));

    expect(doc.sourceId).toBe("C1:1784887200.000100");
    expect(doc.format).toBe("thread");
    expect(doc.content).toBe("Ada: kicking off a thread\nGrace: replying here");
  });

  it("derives assertedAt from the thread ROOT's ts, regardless of message array order", () => {
    const doc = mapThreadToSourceDocument("C1", [REPLY, ROOT], new Map());

    expect(doc.assertedAt).toBe(new Date(Number(ROOT.ts) * 1000).toISOString());
    // Sanity-checks the fixture actually distinguishes root from reply.
    expect(doc.assertedAt).not.toBe(new Date(Number(REPLY.ts) * 1000).toISOString());
  });

  it("carries no sourceUrl (no Slack permalink lookup in this stage)", () => {
    const doc = mapThreadToSourceDocument("C1", [ROOT], new Map());

    expect(doc.sourceUrl).toBeNull();
  });

  it("records the channel, threadTs, and message count in metadata", () => {
    const doc = mapThreadToSourceDocument("C1", [ROOT, REPLY], new Map());

    expect(doc.metadata).toEqual({ channel: "C1", threadTs: "1784887200.000100", messageCount: 2 });
  });

  it("throws for an empty message array", () => {
    expect(() => mapThreadToSourceDocument("C1", [], new Map())).toThrow(/at least one message/);
  });
});

describe("mapThreadToSourceDocument determinism (WS7 skip-unchanged)", () => {
  it("maps the same thread twice (any message order) to deep-equal title/sourceUrl/metadata", () => {
    const names = new Map([["U1", "Ada"], ["U2", "Grace"]]);
    const a = mapThreadToSourceDocument("C1", [ROOT, REPLY], names);
    const b = mapThreadToSourceDocument("C1", [REPLY, ROOT], names);

    expect({ title: a.title, sourceUrl: a.sourceUrl, metadata: a.metadata }).toEqual({
      title: b.title,
      sourceUrl: b.sourceUrl,
      metadata: b.metadata,
    });
  });
});

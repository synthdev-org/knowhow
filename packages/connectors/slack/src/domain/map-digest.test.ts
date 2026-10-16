import { describe, expect, it } from "vitest";

import { mapDigestToSourceDocument } from "./map-digest.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

const EARLIER: SlackMessageApiPayload = { type: "message", ts: "1784887200.000100", user: "U1", text: "morning all" };
const LATER: SlackMessageApiPayload = { type: "message", ts: "1784901600.000200", user: "U2", text: "afternoon check-in" };

describe("mapDigestToSourceDocument", () => {
  it("maps a bucket's messages to a SourceDocument with sourceId channel:bucketLabel", () => {
    const doc = mapDigestToSourceDocument("C1", "day", "2026-07-24", [EARLIER, LATER], new Map([["U1", "Ada"], ["U2", "Grace"]]));

    expect(doc.sourceId).toBe("C1:2026-07-24");
    expect(doc.format).toBe("thread");
    expect(doc.content).toBe("Ada: morning all\nGrace: afternoon check-in");
  });

  it("derives assertedAt from the MOST RECENT message in the bucket, regardless of input order", () => {
    const doc = mapDigestToSourceDocument("C1", "day", "2026-07-24", [LATER, EARLIER], new Map());

    expect(doc.assertedAt).toBe(new Date(Number(LATER.ts) * 1000).toISOString());
    expect(doc.assertedAt).not.toBe(new Date(Number(EARLIER.ts) * 1000).toISOString());
  });

  it("records the channel, granularity, bucket label, and message count in metadata", () => {
    const doc = mapDigestToSourceDocument("C1", "day", "2026-07-24", [EARLIER, LATER], new Map());

    expect(doc.metadata).toEqual({ channel: "C1", digestGranularity: "day", bucketLabel: "2026-07-24", messageCount: 2 });
  });

  it("carries no sourceUrl (digests have no single Slack permalink)", () => {
    const doc = mapDigestToSourceDocument("C1", "day", "2026-07-24", [EARLIER], new Map());

    expect(doc.sourceUrl).toBeNull();
  });

  it("throws for an empty message array", () => {
    expect(() => mapDigestToSourceDocument("C1", "day", "2026-07-24", [], new Map())).toThrow(/at least one message/);
  });
});

describe("mapDigestToSourceDocument determinism (WS7 skip-unchanged)", () => {
  it("maps the same bucket twice (any message order) to deep-equal title/sourceUrl/metadata", () => {
    const a = mapDigestToSourceDocument("C1", "day", "2026-07-24", [EARLIER, LATER], new Map());
    const b = mapDigestToSourceDocument("C1", "day", "2026-07-24", [LATER, EARLIER], new Map());

    expect({ title: a.title, sourceUrl: a.sourceUrl, metadata: a.metadata }).toEqual({
      title: b.title,
      sourceUrl: b.sourceUrl,
      metadata: b.metadata,
    });
  });
});

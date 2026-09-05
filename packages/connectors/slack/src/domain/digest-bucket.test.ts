import { describe, expect, it } from "vitest";

import {
  digestBucketBounds,
  digestBucketLabel,
  digestQueryOldest,
  digestSourceId,
  groupByDigestBucket,
  threadSourceId,
} from "./digest-bucket.js";

// 2026-07-24T10:00:00.000Z is a Friday.
const FRIDAY_MORNING_TS = "1784887200.000000";

describe("digestBucketLabel", () => {
  it("labels a 'day' bucket as the UTC calendar date", () => {
    expect(digestBucketLabel(FRIDAY_MORNING_TS, "day")).toBe("2026-07-24");
  });

  it("labels an 'hour' bucket as the UTC date plus zero-padded hour", () => {
    expect(digestBucketLabel(FRIDAY_MORNING_TS, "hour")).toBe("2026-07-24T10");
  });

  it("labels a 'week' bucket as its Monday-anchored ISO week start", () => {
    expect(digestBucketLabel(FRIDAY_MORNING_TS, "week")).toBe("2026-07-20");
  });

  it("anchors a Sunday to the PRECEDING Monday, not the same day", () => {
    // 2026-07-26T00:00:00.000Z is a Sunday.
    expect(digestBucketLabel("1785024000.000000", "week")).toBe("2026-07-20");
  });

  it("anchors a Monday to itself", () => {
    // 2026-07-20T00:00:00.000Z is a Monday.
    expect(digestBucketLabel("1784505600.000000", "week")).toBe("2026-07-20");
  });
});

describe("digestBucketBounds", () => {
  it("round-trips a 'day' bucket label to its [startTs, endTs) range", () => {
    const { startTs, endTs } = digestBucketBounds("2026-07-24", "day");

    expect(digestBucketLabel(startTs, "day")).toBe("2026-07-24");
    expect(Number(endTs) - Number(startTs)).toBe(24 * 60 * 60);
  });

  it("round-trips an 'hour' bucket label to its [startTs, endTs) range", () => {
    const { startTs, endTs } = digestBucketBounds("2026-07-24T10", "hour");

    expect(digestBucketLabel(startTs, "hour")).toBe("2026-07-24T10");
    expect(Number(endTs) - Number(startTs)).toBe(60 * 60);
  });

  it("round-trips a 'week' bucket label to its [startTs, endTs) range", () => {
    const { startTs, endTs } = digestBucketBounds("2026-07-20", "week");

    expect(digestBucketLabel(startTs, "week")).toBe("2026-07-20");
    expect(Number(endTs) - Number(startTs)).toBe(7 * 24 * 60 * 60);
  });
});

describe("digestQueryOldest", () => {
  it("nudges the queried lower bound one Slack-ts tick below startTs", () => {
    expect(digestQueryOldest("1784887200.000000")).toBe("1784887199.999999");
  });

  it("stays strictly below startTs so Slack's exclusive `oldest` comparison still includes a message AT startTs", () => {
    const { startTs } = digestBucketBounds("2026-07-24", "day");
    const oldest = digestQueryOldest(startTs);

    // A message exactly on the bucket boundary must satisfy Slack's real
    // (exclusive) "ts > oldest" filter once queried with the nudged bound.
    expect(Number(startTs)).toBeGreaterThan(Number(oldest));
  });
});

describe("digestSourceId / threadSourceId", () => {
  it("composes a digest sourceId as channel:bucketLabel", () => {
    expect(digestSourceId("C123", "2026-07-24")).toBe("C123:2026-07-24");
  });

  it("composes a thread sourceId as channel:threadTs", () => {
    expect(threadSourceId("C123", "1784980800.000000")).toBe("C123:1784980800.000000");
  });
});

describe("groupByDigestBucket", () => {
  it("groups messages by their day bucket, preserving order within a bucket", () => {
    const dayOne = { ts: "1784887200.000000" }; // 2026-07-24T10:00:00Z
    const dayOneLater = { ts: "1784901600.000000" }; // 2026-07-24T14:00:00Z, same day
    const dayTwo = { ts: "1785024000.000000" }; // 2026-07-26T00:00:00Z

    const buckets = groupByDigestBucket([dayOne, dayOneLater, dayTwo], "day");

    expect([...buckets.keys()].sort()).toEqual(["2026-07-24", "2026-07-26"]);
    expect(buckets.get("2026-07-24")).toEqual([dayOne, dayOneLater]);
    expect(buckets.get("2026-07-26")).toEqual([dayTwo]);
  });
});

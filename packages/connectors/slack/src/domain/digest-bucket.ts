// Per-day (default) digest rollup for untreaded messages (spec-connectors.md
// "The four v1 connectors": "unthreaded -> per-day digest"; plan-phase-3.md's
// slack column: "digests channel:date"). Pure functions, no I/O.
//
// JUDGMENT CALL (documented in this stage's final report): the per-source
// decision table's literal example is `channel:date`, sized for the default
// `day` granularity. The additional `digest_granularity: day | hour | week`
// config knob (this stage's brief) needs a bucket label that stays sortable
// and collision-free at every granularity, so `day` keeps the exact
// `YYYY-MM-DD` shape the spec names, `hour` extends it with a `THH` suffix,
// and `week` uses its Monday-anchored ISO start date (still `YYYY-MM-DD`,
// just naming a different day) — all three read as a "date" in the sense the
// table intends, so this is additive, not a departure from the decision.
export type SlackDigestGranularity = "day" | "hour" | "week";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isoDateUtc(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function startOfUtcHour(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours()));
}

/** Monday-anchored ISO week start, UTC. */
function startOfIsoWeekUtc(date: Date): Date {
  const day = startOfUtcDay(date);
  const dayOfWeek = day.getUTCDay(); // 0 = Sunday .. 6 = Saturday
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  return new Date(day.getTime() - daysSinceMonday * 24 * 60 * 60 * 1000);
}

function tsToDate(ts: string): Date {
  return new Date(Number(ts) * 1000);
}

function dateToTs(date: Date): string {
  return (date.getTime() / 1000).toFixed(6);
}

/** The digest bucket a given Slack `ts` falls into, at the given granularity. */
export function digestBucketLabel(ts: string, granularity: SlackDigestGranularity): string {
  const date = tsToDate(ts);
  switch (granularity) {
    case "day":
      return isoDateUtc(startOfUtcDay(date));
    case "hour":
      return `${isoDateUtc(startOfUtcHour(date))}T${pad2(date.getUTCHours())}`;
    case "week":
      return isoDateUtc(startOfIsoWeekUtc(date));
  }
}

/** Inverse of `digestBucketLabel`: the `[startTs, endTs)` Slack-`ts` range a
 *  bucket label covers, used to re-fetch the bucket's FULL message range
 *  (see slack-connector.ts's digest re-assembly — a digest document must
 *  reflect the whole bucket, not just one page's slice of it). */
export function digestBucketBounds(label: string, granularity: SlackDigestGranularity): { startTs: string; endTs: string } {
  let start: Date;
  let end: Date;

  switch (granularity) {
    case "day": {
      const [y, m, d] = label.split("-").map(Number);
      start = new Date(Date.UTC(y, m - 1, d));
      end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      break;
    }
    case "hour": {
      const [datePart, hourPart] = label.split("T");
      const [y, m, d] = datePart.split("-").map(Number);
      const h = Number(hourPart);
      start = new Date(Date.UTC(y, m - 1, d, h));
      end = new Date(start.getTime() + 60 * 60 * 1000);
      break;
    }
    case "week": {
      const [y, m, d] = label.split("-").map(Number);
      start = new Date(Date.UTC(y, m - 1, d));
      end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
      break;
    }
  }

  return { startTs: dateToTs(start), endTs: dateToTs(end) };
}

/** The `oldest` value to actually send to `conversations.history` when
 *  draining a bucket's `[startTs, endTs)` range. Slack's `oldest` param is an
 *  EXCLUSIVE lower bound by default (no `inclusive` param is sent — see
 *  slack-connector.ts's `drainDigestRange`), so querying with `oldest:
 *  startTs` verbatim would silently drop a message whose `ts` lands exactly
 *  on the bucket's lower boundary — it belongs in this bucket per
 *  `digestBucketBounds`'s own half-open contract, but Slack would exclude it
 *  from BOTH this bucket's query (`ts` not `> startTs`) and the previous
 *  bucket's (its `latest: startTs` is exclusive too), losing it from every
 *  digest permanently. Nudging the queried lower bound one Slack-`ts` tick
 *  (one microsecond) below `startTs` makes Slack's exclusive comparison
 *  include `startTs` itself while still excluding the previous bucket's
 *  messages (whose `ts` values are always more than one tick below `startTs`
 *  in practice, and even a message exactly at the nudged value stays
 *  excluded by the same exclusive comparison). */
export function digestQueryOldest(startTs: string): string {
  return (Number(startTs) - 0.000001).toFixed(6);
}

export function digestSourceId(containerKey: string, bucketLabel: string): string {
  return `${containerKey}:${bucketLabel}`;
}

export function threadSourceId(containerKey: string, threadTs: string): string {
  return `${containerKey}:${threadTs}`;
}

/** Groups messages by digest bucket, preserving each bucket's message order.
 *  Callers pass only UNTHREADED messages (thread roots/replies are assembled
 *  as their own documents, never folded into a digest). */
export function groupByDigestBucket<T extends { readonly ts: string }>(
  messages: readonly T[],
  granularity: SlackDigestGranularity,
): Map<string, T[]> {
  const buckets = new Map<string, T[]>();
  for (const message of messages) {
    const label = digestBucketLabel(message.ts, granularity);
    const bucket = buckets.get(label);
    if (bucket) {
      bucket.push(message);
    } else {
      buckets.set(label, [message]);
    }
  }
  return buckets;
}

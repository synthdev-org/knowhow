// Unthreaded-message per-bucket digest -> SourceDocument mapping
// (spec-connectors.md "The four v1 connectors" table: "an UNTHREADED message
// rolls up into a per-day digest"; plan-phase-3.md's slack column: sourceId =
// "channel:date"). Pure function, no I/O — unit-tested directly.
import type { SourceDocument } from "@knowhow/connectors-runtime";

import { compareTs } from "./cursor.js";
import { digestSourceId, type SlackDigestGranularity } from "./digest-bucket.js";
import { renderTranscript } from "./render-transcript.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

/**
 * `messages` must be every unthreaded message in the bucket as of this
 * fetch — `slack-connector.ts`'s `drainDigestRange` re-fetches the bucket's
 * FULL range each time any message in it is seen, rather than passing only
 * this page's slice, so a re-emitted digest never regresses to fewer
 * messages than an earlier sync already captured (see the per-source note:
 * "re-emitting the same sourceId re-ingests idempotently but with higher
 * write churn" — plan-phase-3.md risk log). `assertedAt` uses the MOST
 * RECENT message's `ts` in the bucket (a rolling "last known state" for the
 * bucket, mirroring how confluence's `assertedAt` tracks a page's latest
 * version rather than its original creation).
 */
export function mapDigestToSourceDocument(
  containerKey: string,
  granularity: SlackDigestGranularity,
  bucketLabel: string,
  messages: readonly SlackMessageApiPayload[],
  displayNames: ReadonlyMap<string, string>,
): SourceDocument {
  if (messages.length === 0) {
    throw new Error("mapDigestToSourceDocument: a digest bucket must contain at least one message");
  }

  const sorted = [...messages].sort((a, b) => compareTs(a.ts, b.ts));
  const latest = sorted[sorted.length - 1];

  return {
    sourceId: digestSourceId(containerKey, bucketLabel),
    sourceUrl: null,
    title: null,
    content: renderTranscript(sorted, displayNames),
    format: "thread",
    assertedAt: new Date(Number(latest.ts) * 1000).toISOString(),
    metadata: {
      channel: containerKey,
      digestGranularity: granularity,
      bucketLabel,
      messageCount: sorted.length,
    },
  };
}

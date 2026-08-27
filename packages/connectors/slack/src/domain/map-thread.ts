// Slack thread messages -> SourceDocument mapping (spec-connectors.md "The
// four v1 connectors" table; plan-phase-3.md's slack column: document =
// "thread", sourceId = "channel:thread_ts", asserted_at = "message/thread
// ts"). Pure function, no I/O — unit-tested directly against recorded
// message fixtures.
//
// `SourceDocument` is imported from `@knowhow/connectors-runtime` (never
// redeclared — the same reuse-not-redeclare rule confluence's map-page.ts
// follows), since this module has a module-graph edge only to
// connectors-runtime, never to indexing directly.
import type { SourceDocument } from "@knowhow/connectors-runtime";

import { compareTs, tsToIso } from "./cursor.js";
import { threadSourceId } from "./digest-bucket.js";
import { renderTranscript } from "./render-transcript.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

/**
 * `messages` must be the COMPLETE set of messages in one thread (the root
 * plus every reply — `slack-connector.ts`'s `drainReplies` guarantees this
 * before calling here); a partial thread would silently under-represent the
 * document. `assertedAt` uses the thread ROOT's `ts` (the earliest message,
 * chronologically) per the per-source decision "asserted_at = message/thread
 * ts" — the thread's own identity timestamp, not "now" and not the latest
 * reply (which would make `asserted_at` drift on every new reply even though
 * the thread's identity/root moment never moves).
 */
export function mapThreadToSourceDocument(
  containerKey: string,
  messages: readonly SlackMessageApiPayload[],
  displayNames: ReadonlyMap<string, string>,
): SourceDocument {
  if (messages.length === 0) {
    throw new Error("mapThreadToSourceDocument: a thread must contain at least one message (its root)");
  }

  const sorted = [...messages].sort((a, b) => compareTs(a.ts, b.ts));
  const root = sorted[0];

  return {
    // BARE per-instance sourceId — the runtime instance-qualifies it further
    // before it reaches indexing/ (spec-connectors.md "Instance-scoped
    // document identity"). The channel prefix here is THIS connector's own
    // container-composition, fixed by the per-source decision table
    // ("sourceId = channel:thread_ts"), distinct from that later
    // connector-instance qualification.
    sourceId: threadSourceId(containerKey, root.ts),
    sourceUrl: null,
    title: null,
    content: renderTranscript(sorted, displayNames),
    format: "thread",
    assertedAt: tsToIso(root.ts),
    metadata: {
      channel: containerKey,
      threadTs: root.ts,
      messageCount: sorted.length,
    },
  };
}

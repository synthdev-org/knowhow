// The subset of Slack's `conversations.history`/`conversations.replies`
// message shape this connector actually reads — deliberately narrow, not a
// full API client model (mirrors confluence/'s `ConfluencePageApiPayload`
// doc comment in map-page.ts).
export interface SlackMessageApiPayload {
  readonly type: string;
  /** Present on system messages (channel_join, channel_topic, ...) — these
   *  carry no document content and are filtered out before mapping. */
  readonly subtype?: string;
  readonly ts: string;
  readonly user?: string | null;
  readonly text: string;
  /** Present when this message is part of a thread. Slack's own convention:
   *  a thread ROOT's `thread_ts` equals its own `ts`; a reply's `thread_ts`
   *  points at its root's `ts`. `conversations.history` returns thread roots
   *  inline (with `reply_count`) but never buried replies — those are only
   *  visible via `conversations.replies`. */
  readonly thread_ts?: string | null;
  readonly reply_count?: number;
}

/** A message is a thread ROOT — as opposed to unthreaded, or (defensively,
 *  since `conversations.history` shouldn't return these inline) a bare
 *  reply — when its `thread_ts` equals its own `ts`. */
export function isThreadRoot(message: SlackMessageApiPayload): boolean {
  return message.thread_ts != null && message.thread_ts === message.ts;
}

/** A bare reply inline in a `conversations.history` page (its `thread_ts` is
 *  set but differs from its own `ts`) — not expected in practice, but skipped
 *  defensively rather than mis-filed as unthreaded or double-counted; its
 *  thread root's own `conversations.replies` drain already covers it. */
export function isBareReply(message: SlackMessageApiPayload): boolean {
  return message.thread_ts != null && message.thread_ts !== message.ts;
}

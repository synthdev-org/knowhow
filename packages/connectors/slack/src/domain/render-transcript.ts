// Slack -> speaker-attributed transcript rendering (spec-connectors.md
// "Normalization contract": "Slack threads rendered as a speaker-attributed
// transcript"; plan-phase-3.md's slack column: `format = 'thread'`). This is
// the connector's ONLY transformation job — no chunking, no enrichment
// (indexing/ and enrichment/ own those). Pure functions, no I/O — unit-tested
// directly against recorded message fixtures.
import { compareTs } from "./cursor.js";
import type { SlackMessageApiPayload } from "./slack-message.js";

/** Resolves a display name for a message's author, falling back to the raw
 *  Slack user id when no display name is known (e.g. `users.info` failed or
 *  the message has no `user` — a bot/webhook post). */
export function resolveSpeakerLabel(userId: string | null | undefined, displayNames: ReadonlyMap<string, string>): string {
  if (userId == null) return "Unknown";
  return displayNames.get(userId) ?? userId;
}

/** Slack's `mrkdwn` message text carries a handful of source-specific
 *  escapes/markup that would otherwise leak raw ids/entities into the
 *  normalized transcript:
 *   - HTML entities (`&amp;`, `&lt;`, `&gt;`) — Slack always escapes these
 *     three in `text`, regardless of formatting.
 *   - `<@U123>` user mentions -> `@DisplayName` (or `@U123` if unresolved).
 *   - `<#C123|name>` channel mentions -> `#name`.
 *   - `<https://url|label>` links -> `label (https://url)`; a bare
 *     `<https://url>` (no label) -> just the URL. */
export function normalizeMessageText(text: string, displayNames: ReadonlyMap<string, string>): string {
  return text
    .replace(/<@([A-Z0-9]+)>/g, (_match, userId: string) => `@${displayNames.get(userId) ?? userId}`)
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, (_match, channelName: string) => `#${channelName}`)
    .replace(/<([^<|>]+)\|([^>]*)>/g, (_match, url: string, label: string) => `${label} (${url})`)
    .replace(/<([^<|>]+)>/g, (_match, url: string) => url)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** Renders a set of messages (a thread, or one digest bucket) as a readable
 *  `"Speaker: message"` transcript, one line per message, chronological. */
export function renderTranscript(
  messages: readonly SlackMessageApiPayload[],
  displayNames: ReadonlyMap<string, string>,
): string {
  return [...messages]
    .sort((a, b) => compareTs(a.ts, b.ts))
    .map((message) => `${resolveSpeakerLabel(message.user, displayNames)}: ${normalizeMessageText(message.text, displayNames)}`)
    .join("\n");
}

// A bounded, live check that a bot token can read one channel (Phase 8 R13): one `conversations.history` call with limit 1.
// The outcome is all that leaves: never Slack's error text, status or timing (no oracle). The host is fixed (slack.com), so
// there is no SSRF surface. The token is only ever sent as the Authorization header and is never logged or echoed.
import type { FetchImpl } from "./slack-api-client.js";

export type SlackProbeOutcome = "ok" | "refused" | "unreachable";

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BYTES = 64 * 1024;
/** Slack answers "you cannot read this" with HTTP 200 and one of these codes; anything else (ratelimited, 5xx) is "unreachable". */
const REFUSED = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "channel_not_found", "not_in_channel", "missing_scope", "invalid_channel"]);

export async function probeSlackChannel(channel: string, botToken: string, fetchImpl: FetchImpl = fetch): Promise<SlackProbeOutcome> {
  try {
    const url = new URL("https://slack.com/api/conversations.history");
    url.searchParams.set("channel", channel);
    url.searchParams.set("limit", "1");
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${botToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const body = JSON.parse(await readCapped(response)) as { ok?: boolean; error?: string };
    if (body.ok === true) return "ok";
    return typeof body.error === "string" && REFUSED.has(body.error) ? "refused" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** Reads at most PROBE_MAX_BYTES; a larger body throws (so the probe answers "unreachable"). */
async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PROBE_MAX_BYTES) {
      await reader.cancel();
      throw new Error("probe body too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

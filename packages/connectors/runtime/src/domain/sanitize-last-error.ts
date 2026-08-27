// sanitizeLastError — pure redaction function (docs/specs/spec-connector-
// health.md Decision 3's "last_error sanitization": "redact common secret
// patterns ... from last_error at the read boundary, before returning it to
// any caller"). `last_error` strings originate from third-party connector
// API clients (Confluence/Slack/GitHub/code) and can embed request URLs,
// tokens, or auth headers from the failing call.
//
// This surface is now `read, "ConnectorHealth"` — granted to BOTH `admin`
// and `member` roles (Decision 2), not admin-only — which is why
// plan-deliver-connector-health.md Assumption A6 reads the PRD's own
// "Bearer <token>/token=.../apikey=.../Authorization: ... and similar" as a
// floor, not a ceiling, and expands coverage to shapes actually evidenced by
// the connectors this code sanitizes for:
//   - userinfo embedded in any URL substring (`user:pass@host`);
//   - GitHub PATs (`ghp_`/`github_pat_` — the `github` connector);
//   - Slack bot/user tokens (`xoxb-`/`xoxp-` — the `slack` connector);
//   - Slack's incoming-webhook URL secret, which sits in the URL PATH
//     (`hooks.slack.com/services/<team>/<bot>/<secret>`), not a header or
//     query string, so none of the PRD's four literal patterns would catch
//     it.
// `Basic `-auth redaction was considered and dropped — none of the four
// connector API clients in this codebase use HTTP Basic auth (all four use
// Bearer); adding a pattern for an auth scheme nothing here emits would be
// unevidenced generality.
//
// As a fallback for shapes no named pattern anticipates, any embedded URL's
// query string, userinfo, and fragment are stripped using the native `URL`
// parser (parse, clear `.search`/`.username`/`.password`/`.hash`,
// re-serialize) rather than a second hand-rolled regex — `URL` already
// handles the encoding/IPv6/port edge cases a regex would get wrong, and
// it's the idiomatic tool this codebase already uses elsewhere for URL
// handling (connectors/{github,confluence,slack,webhook} adapters). The
// fragment matters here even though it's never sent over the wire: OAuth
// implicit-flow callbacks embed the access token in the URL fragment
// (`#access_token=...`), and that URL can end up copied verbatim into a
// client-visible error message.
//
// The raw value is never mutated — this function only ever returns a NEW
// sanitized string (or `null` verbatim); the caller (ListConnectorHealth)
// is responsible for never persisting the sanitized form back over the raw
// database row.
//
// connectors/webhook re-exports this same function from this module's
// barrel rather than keeping its own copy — webhook already depends on
// connectors-runtime for other symbols (PushInboxStore, SyncEvent, ...), so
// sharing it introduces no new cross-module dependency.

const REDACTED = "[REDACTED]";

/** Any `http(s)://...` substring embedded in a larger string — deliberately
 *  permissive (stops at whitespace/quote/angle-bracket) since `last_error`
 *  strings are free text, not a single well-formed URL. */
const EMBEDDED_URL_PATTERN = /https?:\/\/[^\s"'<>]+/g;

function stripUrlSecrets(candidate: string): string {
  try {
    const url = new URL(candidate);
    if (url.search === "" && url.username === "" && url.password === "" && url.hash === "") {
      return candidate;
    }
    url.search = "";
    url.username = "";
    url.password = "";
    // The fragment can carry a secret too (e.g. an OAuth implicit-flow
    // callback URL: `#access_token=...&token_type=Bearer`) — never sent to
    // the server, so it's exactly the kind of thing a client-side error
    // handler embeds in a caught error's message.
    url.hash = "";
    return url.toString();
  } catch {
    // Not a well-formed URL (e.g. a trailing punctuation mark swept up by
    // the permissive pattern above) — leave it untouched; the narrower
    // patterns below still get a chance at anything secret-shaped inside it.
    return candidate;
  }
}

export function sanitizeLastError(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }

  let sanitized = raw;

  // Slack's incoming-webhook secret sits in the URL PATH, not a header or
  // query string — the URL fallback below only clears query/userinfo, so
  // this needs its own pattern, run first (path segments survive the
  // fallback's clearing untouched either way, so order relative to it does
  // not matter for correctness, only for readability here).
  sanitized = sanitized.replace(/(hooks\.slack\.com\/services\/)[a-z0-9/]+/gi, `$1${REDACTED}`);

  // Any embedded URL's query string + userinfo, via the native parser.
  sanitized = sanitized.replace(EMBEDDED_URL_PATTERN, stripUrlSecrets);

  // GitHub PATs (the `github` connector) — may appear in a URL PATH segment
  // (survives the fallback above) or bare in free text.
  sanitized = sanitized.replace(/\bghp_[A-Za-z0-9]{10,}\b/g, REDACTED);
  sanitized = sanitized.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, REDACTED);

  // Slack bot/user tokens (the `slack` connector).
  sanitized = sanitized.replace(/\bxox[bp]-[a-z0-9-]+/gi, REDACTED);

  // `Authorization: ...` headers — matches up to two whitespace-separated
  // tokens after the colon so `Authorization: Bearer <token>` redacts as
  // ONE unit (run before the standalone Bearer pattern below, so that
  // pattern is left to catch only a `Bearer <token>` that appears WITHOUT
  // an `Authorization:` prefix, e.g. embedded in free text) — a raw token
  // with no scheme prefix (`Authorization: <token>`) is still caught by the
  // single-word case.
  sanitized = sanitized.replace(/\b(Authorization)\s*:\s*\S+(?:\s+\S+)?/gi, `$1: ${REDACTED}`);

  // `Bearer <token>` appearing WITHOUT an `Authorization:` prefix — every
  // one of the four connector API clients this code sanitizes for uses
  // Bearer auth (see header comment for why `Basic ` was considered and
  // dropped).
  sanitized = sanitized.replace(/\bBearer\s+\S+/gi, `Bearer ${REDACTED}`);

  // `token=...` / `apikey=...` — catches these when they appear outside a
  // parseable URL (e.g. free text like "request failed: token=abc123"); the
  // same-shaped query params INSIDE a URL are already gone via the fallback
  // above. `\w*` before the key name absorbs any prefix (`access_token=`,
  // `refresh_token=`) — a `\b` placed directly before "token"/"apikey"
  // (as opposed to before the whole `\w*` run) would never match here,
  // since the preceding `_` is itself a word character and so no
  // word/non-word boundary exists right before "token".
  sanitized = sanitized.replace(/\b(\w*(?:token|apikey)=)[^&\s]+/gi, `$1${REDACTED}`);

  // Userinfo embedded in text that looks URL-ish but wasn't parseable by
  // `new URL` above (e.g. a malformed/truncated URL fragment).
  sanitized = sanitized.replace(/:\/\/[^/\s:@]+:[^/\s:@]+@/g, `://${REDACTED}@`);

  return sanitized;
}

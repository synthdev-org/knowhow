// Shared scripted-`fetch` test helpers for this module's own test files
// (mirrors confluence/'s `confluence-test-support.ts` naming/pattern). NOT
// exported from the barrel (`index.ts`) — cross-test-file helper internal to
// this module, not part of its public surface.
//
// One channel sync can hit `conversations.history` more than once per outer
// SPI page (once for the outer incremental/full-sweep stream, once per
// touched digest bucket's re-drain — see `slack-connector.ts`), so a stub
// keyed only by Slack's pagination `cursor` (confluence's `start`-keyed
// pattern) would collide between an outer call and an inner digest-drain
// call that both start "from scratch" (`cursor` empty). `historyKeyFor`
// disambiguates by the full `oldest|latest|cursor` triple instead — exactly
// the params that distinguish those calls in the real implementation.
import type { SlackMessageApiPayload } from "../domain/slack-message.js";
import type { FetchImpl } from "./slack-api-client.js";

export interface ScriptedSlackPage {
  readonly messages: readonly SlackMessageApiPayload[];
  readonly hasNext: boolean;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function historyResponseBody(page: ScriptedSlackPage, nextCursorValue: string): unknown {
  return {
    ok: true,
    messages: page.messages,
    has_more: page.hasNext,
    response_metadata: page.hasNext ? { next_cursor: nextCursorValue } : {},
  };
}

export function historyKeyFor(oldest: string | null | undefined, latest: string | null | undefined, cursor: string): string {
  return `${oldest ?? ""}|${latest ?? ""}|${cursor}`;
}

function historyKeyFromUrl(url: URL): string {
  return historyKeyFor(url.searchParams.get("oldest"), url.searchParams.get("latest"), url.searchParams.get("cursor") ?? "");
}

/** Scripts `conversations.history` responses keyed by `historyKeyFor(...)`.
 *  A page that `hasNext` reports `next_cursor: "next:" + thisPage'sKey` —
 *  deterministic, so a test can predict the key of the FOLLOWING page it
 *  must also script (`historyKeyFor(oldest, latest, "next:" + firstKey)`). */
export function scriptedHistoryFetch(pagesByKey: Record<string, ScriptedSlackPage>): FetchImpl {
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/conversations.history")) {
      throw new Error(`scriptedHistoryFetch: unhandled path ${url.pathname}`);
    }
    const key = historyKeyFromUrl(url);
    const page = pagesByKey[key];
    if (!page) throw new Error(`scriptedHistoryFetch: no scripted page for key ${JSON.stringify(key)} (url=${url.toString()})`);
    return jsonResponse(historyResponseBody(page, `next:${key}`));
  };
  return fetchImpl;
}

export function repliesKeyFor(threadTs: string, cursor: string): string {
  return `${threadTs}|${cursor}`;
}

/** Scripts `conversations.replies` responses keyed by `repliesKeyFor(threadTs, cursor)`. */
export function scriptedRepliesFetch(pagesByKey: Record<string, ScriptedSlackPage>): FetchImpl {
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/conversations.replies")) {
      throw new Error(`scriptedRepliesFetch: unhandled path ${url.pathname}`);
    }
    const key = repliesKeyFor(url.searchParams.get("ts") ?? "", url.searchParams.get("cursor") ?? "");
    const page = pagesByKey[key];
    if (!page) throw new Error(`scriptedRepliesFetch: no scripted page for key ${JSON.stringify(key)} (url=${url.toString()})`);
    return jsonResponse(historyResponseBody(page, `next:${key}`));
  };
  return fetchImpl;
}

export function userInfoFetch(namesByUserId: Record<string, string>): FetchImpl {
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/users.info")) {
      throw new Error(`userInfoFetch: unhandled path ${url.pathname}`);
    }
    const userId = url.searchParams.get("user") ?? "";
    const name = namesByUserId[userId];
    const body = name ? { ok: true, user: { profile: { display_name: name } } } : { ok: false, error: "user_not_found" };
    return jsonResponse(body);
  };
  return fetchImpl;
}

/** Dispatches to whichever handler matches the request path — lets a test
 *  compose independent `conversations.history` / `conversations.replies` /
 *  `users.info` stubs into the single `fetchImpl` a `SlackConnector` takes.
 *  Any path with no configured handler throws clearly rather than silently
 *  falling through. */
export function combineFetch(handlers: { history?: FetchImpl; replies?: FetchImpl; users?: FetchImpl }): FetchImpl {
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/conversations.history") && handlers.history) return handlers.history(input, init);
    if (url.pathname.endsWith("/conversations.replies") && handlers.replies) return handlers.replies(input, init);
    if (url.pathname.endsWith("/users.info") && handlers.users) return handlers.users(input, init);
    throw new Error(`combineFetch: no handler configured for ${url.pathname}`);
  };
  return fetchImpl;
}

/** Same as `scriptedHistoryFetch`, but also records every requested URL so a
 *  test can assert on the query params a request actually sent. */
export function recordingScriptedHistoryFetch(
  pagesByKey: Record<string, ScriptedSlackPage>,
): { fetchImpl: FetchImpl; calls: URL[] } {
  const calls: URL[] = [];
  const inner = scriptedHistoryFetch(pagesByKey);
  const fetchImpl: FetchImpl = async (input, init) => {
    calls.push(new URL(String(input)));
    return inner(input, init);
  };
  return { fetchImpl, calls };
}

const DEFAULT_ERROR_BODY: Record<string, unknown> = { ok: false, error: "internal_error" };

export function errorFetch(
  status: number,
  headers: Record<string, string> = {},
  body: Record<string, unknown> = DEFAULT_ERROR_BODY,
): FetchImpl {
  const fetchImpl: FetchImpl = async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  return fetchImpl;
}

export function networkErrorFetch(message: string): FetchImpl {
  const fetchImpl: FetchImpl = async () => {
    throw new Error(message);
  };
  return fetchImpl;
}

export function message(overrides: Partial<SlackMessageApiPayload> = {}): SlackMessageApiPayload {
  return {
    type: "message",
    ts: "1753315200.000100",
    user: "U1",
    text: "hello",
    ...overrides,
  };
}

export function threadRoot(overrides: Partial<SlackMessageApiPayload> = {}): SlackMessageApiPayload {
  const ts = overrides.ts ?? "1753315200.000100";
  return message({ ts, thread_ts: ts, reply_count: 1, ...overrides });
}

export function threadReply(threadTs: string, overrides: Partial<SlackMessageApiPayload> = {}): SlackMessageApiPayload {
  return message({ ts: "1753315201.000200", thread_ts: threadTs, ...overrides });
}

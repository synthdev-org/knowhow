import { describe, expect, it } from "vitest";

import { decodeCursor } from "../domain/cursor.js";
import { digestBucketBounds, digestBucketLabel, digestQueryOldest } from "../domain/digest-bucket.js";
import type { FetchImpl } from "./slack-api-client.js";
import { SlackConnector, type SlackInstanceConfig } from "./slack-connector.js";
import {
  combineFetch,
  errorFetch,
  historyKeyFor,
  message,
  networkErrorFetch,
  recordingScriptedHistoryFetch,
  repliesKeyFor,
  scriptedHistoryFetch,
  scriptedRepliesFetch,
  threadReply,
  threadRoot,
  userInfoFetch,
} from "./slack-test-support.js";

const INSTANCE: SlackInstanceConfig = {
  connectorInstance: "acme-slack",
  tenantId: "acme",
  botToken: "test-token",
  channels: [{ containerKey: "C1" }],
};

function request(overrides: Partial<{ cursor: string | null; limit: number; containerKey: string; tenantId: string }> = {}) {
  return {
    tenantId: overrides.tenantId ?? "acme",
    containerKey: overrides.containerKey ?? "C1",
    cursor: overrides.cursor ?? null,
    limit: overrides.limit ?? 100,
  };
}

/** Always returns `has_more: true` for the given endpoint — used to drive a
 *  runaway-pagination guard (`MAX_INNER_PAGES`) to its boundary. */
function infiniteHasMoreFetch(path: "/conversations.replies" | "/conversations.history"): {
  fetchImpl: FetchImpl;
  callCount: () => number;
} {
  let n = 0;
  const fetchImpl: FetchImpl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith(path)) throw new Error(`infiniteHasMoreFetch: unexpected path ${url.pathname}`);
    n += 1;
    return new Response(
      JSON.stringify({ ok: true, messages: [], has_more: true, response_metadata: { next_cursor: `page-${n}` } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetchImpl, callCount: () => n };
}

/** Records every `users.info` call's requested `user` id — lets a test prove
 *  a lookup was (or, more importantly, was NOT) attempted at all. Resolving
 *  a failed lookup's error is swallowed deep inside `SlackApiClient` (by
 *  design — a display name is cosmetic, never load-bearing), so whether the
 *  connector calls out at all is only observable by recording the call,
 *  not by any thrown error or content difference. */
function recordingUsersFetch(namesByUserId: Record<string, string> = {}): { fetchImpl: FetchImpl; requestedUserIds: string[] } {
  const requestedUserIds: string[] = [];
  const fetchImpl: FetchImpl = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const userId = url.searchParams.get("user") ?? "";
    requestedUserIds.push(userId);
    const name = namesByUserId[userId];
    const body = name ? { ok: true, user: { profile: { display_name: name } } } : { ok: false, error: "user_not_found" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, requestedUserIds };
}

/** Returns `name` the first time a given `user` id is looked up and
 *  `otherName` on every subsequent lookup of that SAME id — lets a test tell
 *  a cache hit (first value reused) apart from a redundant re-fetch (second
 *  value leaking through). */
function onceThenDifferentUsersFetch(name: string, otherName: string): FetchImpl {
  const seen = new Set<string>();
  return async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const userId = url.searchParams.get("user") ?? "";
    const value = seen.has(userId) ? otherName : name;
    seen.add(userId);
    return new Response(JSON.stringify({ ok: true, user: { profile: { display_name: value } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

/** Fails the FIRST `users.info` lookup (Slack's "user_not_found" shape) and
 *  succeeds every lookup after that — lets a test prove a failed lookup is
 *  retried on a later occurrence rather than permanently cached. */
function failsOnceThenSucceedsUsersFetch(name: string): FetchImpl {
  let calls = 0;
  return async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/users.info")) throw new Error(`unexpected path ${url.pathname}`);
    calls += 1;
    const body = calls === 1 ? { ok: false, error: "user_not_found" } : { ok: true, user: { profile: { display_name: name } } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

describe("SlackConnector", () => {
  it("declares descriptor.source 'slack' with no deletion-event support (sweep-only)", () => {
    const connector = new SlackConnector([INSTANCE], combineFetch({}));

    expect(connector.descriptor).toEqual({
      source: "slack",
      supportsIncremental: true,
      supportsDeletionEvents: false,
      containerNoun: "channel",
    });
  });

  it("assembles a complete thread via conversations.replies and emits one thread upsert event", async () => {
    const root = threadRoot({ ts: "1784887200.000100", user: "U1", text: "kicking off a thread" });
    const reply = threadReply(root.ts, { ts: "1784887260.000200", user: "U2", text: "replying here" });

    const outerKey = historyKeyFor(undefined, undefined, "");
    const history = scriptedHistoryFetch({ [outerKey]: { messages: [root], hasNext: false } });
    const replies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root, reply], hasNext: false } });
    const users = userInfoFetch({ U1: "Ada", U2: "Grace" });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies, users }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: `C1:${root.ts}`,
          format: "thread",
          content: "Ada: kicking off a thread\nGrace: replying here",
        }),
      },
    ]);
    expect(response.hasMore).toBe(false);
  });

  it("groups unthreaded messages into a per-day digest, re-draining the full bucket range", async () => {
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "morning all" });
    const m2 = message({ ts: "1784901600.000200", user: "U2", text: "afternoon check-in" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");

    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const history = scriptedHistoryFetch({
      [outerKey]: { messages: [m1, m2], hasNext: false },
      [digestKey]: { messages: [m1, m2], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: `C1:${label}`,
          format: "thread",
          content: "U1: morning all\nU2: afternoon check-in",
        }),
      },
    ]);
    expect(decodeCursor(response.cursor)).toEqual({ sinceTs: m2.ts, historyCursor: null, openThreads: [], runMaxTs: null });
  });

  it("pages across multiple HTTP responses, advancing the historyCursor and honoring hasMore", async () => {
    const rootA = threadRoot({ ts: "1784887200.000100" });
    const rootB = threadRoot({ ts: "1784887300.000100" });

    const firstKey = historyKeyFor(undefined, undefined, "");
    const secondKey = historyKeyFor(undefined, undefined, `next:${firstKey}`);
    const history = scriptedHistoryFetch({
      [firstKey]: { messages: [rootA], hasNext: true },
      [secondKey]: { messages: [rootB], hasNext: false },
    });
    const replies = scriptedRepliesFetch({
      [repliesKeyFor(rootA.ts, "")]: { messages: [rootA], hasNext: false },
      [repliesKeyFor(rootB.ts, "")]: { messages: [rootB], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies }));

    const firstPage = await connector.fetchChanges(request());
    expect(firstPage.hasMore).toBe(true);
    expect(decodeCursor(firstPage.cursor)).toEqual({
      sinceTs: null,
      historyCursor: `next:${firstKey}`,
      openThreads: [{ rootTs: rootA.ts, replyCount: 0 }],
      runMaxTs: rootA.ts,
    });

    const secondPage = await connector.fetchChanges(request({ cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: `C1:${rootB.ts}` }) },
    ]);
    expect(decodeCursor(secondPage.cursor)).toEqual({
      sinceTs: rootB.ts,
      historyCursor: null,
      openThreads: [{ rootTs: rootA.ts, replyCount: 0 }, { rootTs: rootB.ts, replyCount: 0 }],
      runMaxTs: null,
    });
  });

  it("advances sinceTs to the OVERALL max ts seen across all pages of a run, not just the terminal page's own max", async () => {
    // Mirrors Slack's real `conversations.history` ordering: newest messages
    // first, paging toward older ones — the opposite of confluence's
    // ascending CQL ordering. Page 1 (non-terminal) carries the newest
    // message; page 2 (terminal) carries an OLDER one. A correct
    // implementation must still advance `sinceTs` to page 1's newer ts, not
    // regress to page 2's older one (see cursor.ts's `runMaxTs` doc comment
    // for the production bug this guards against).
    const rootNewest = threadRoot({ ts: "1784887300.000100" });
    const rootOldest = threadRoot({ ts: "1784887200.000100" });

    const firstKey = historyKeyFor(undefined, undefined, "");
    const secondKey = historyKeyFor(undefined, undefined, `next:${firstKey}`);
    const history = scriptedHistoryFetch({
      [firstKey]: { messages: [rootNewest], hasNext: true },
      [secondKey]: { messages: [rootOldest], hasNext: false },
    });
    const replies = scriptedRepliesFetch({
      [repliesKeyFor(rootNewest.ts, "")]: { messages: [rootNewest], hasNext: false },
      [repliesKeyFor(rootOldest.ts, "")]: { messages: [rootOldest], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies }));

    const firstPage = await connector.fetchChanges(request());
    expect(firstPage.hasMore).toBe(true);

    const secondPage = await connector.fetchChanges(request({ cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(decodeCursor(secondPage.cursor).sinceTs).toBe(rootNewest.ts);
  });

  it("fetchAll ignores the sinceTs hi-water mark, passing no 'oldest' bound", async () => {
    const root = threadRoot({ ts: "1784887200.000100" });
    const outerKey = historyKeyFor(undefined, undefined, "");
    const { fetchImpl: history, calls } = recordingScriptedHistoryFetch({ [outerKey]: { messages: [root], hasNext: false } });
    const replies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies }));
    // A resumed cursor with a real hi-water mark — fetchAll must still ignore it.
    const resumedCursor = JSON.stringify({ sinceTs: "1784800000.000000", historyCursor: null });

    const response = await connector.fetchAll(request({ cursor: resumedCursor }));

    expect(response.events).toHaveLength(1);
    expect(calls[0].searchParams.get("oldest")).toBeNull();
  });

  it("throws a ConnectorError with kind 'permanent' for a request naming an unconfigured tenant/channel pair", async () => {
    const connector = new SlackConnector([INSTANCE], combineFetch({}));

    await expect(connector.fetchChanges(request({ containerKey: "UNKNOWN" }))).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
    });
  });

  it("names the requested tenant and channel verbatim in the not-configured error message", async () => {
    const connector = new SlackConnector([INSTANCE], combineFetch({}));

    await expect(connector.fetchChanges(request({ containerKey: "UNKNOWN", tenantId: "acme" }))).rejects.toMatchObject({
      message: 'SlackConnector: no configured instance for tenant "acme" channel "UNKNOWN"',
    });
  });

  it("propagates a classified ConnectorError (rate_limited) when the API returns HTTP 429", async () => {
    const connector = new SlackConnector([INSTANCE], errorFetch(429, { "retry-after": "5" }, { ok: false, error: "ratelimited" }));

    await expect(connector.fetchChanges(request())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "rate_limited",
      retryAfterSeconds: 5,
    });
  });

  it("propagates a classified ConnectorError (transient) on a network failure", async () => {
    const connector = new SlackConnector([INSTANCE], networkErrorFetch("ECONNRESET"));

    await expect(connector.fetchChanges(request())).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "transient",
    });
  });

  it("rejects constructing two instances that configure the same channel for the same tenant", () => {
    const other: SlackInstanceConfig = { ...INSTANCE, connectorInstance: "acme-slack-2" };

    expect(() => new SlackConnector([INSTANCE, other])).toThrow(/configured on both instance/);
  });

  it("names both offending instances and the container-key-uniqueness reason in the collision error", () => {
    const other: SlackInstanceConfig = { ...INSTANCE, connectorInstance: "acme-slack-2" };

    expect(() => new SlackConnector([INSTANCE, other])).toThrow(
      'both instance "acme-slack" and "acme-slack-2" — a container key must be unique per tenant for this source ' +
        "(FetchRequest carries no connectorInstance to disambiguate further).",
    );
  });

  it("allows two instances to reuse the same channel id across different tenants", () => {
    const otherTenant: SlackInstanceConfig = { ...INSTANCE, connectorInstance: "beta-slack", tenantId: "beta" };

    expect(() => new SlackConnector([INSTANCE, otherTenant])).not.toThrow();
  });

  it("honors a per-channel digestGranularity override over the instance default", async () => {
    const instance: SlackInstanceConfig = {
      ...INSTANCE,
      digestGranularity: "week",
      channels: [{ containerKey: "C1", digestGranularity: "hour" }],
    };
    const m1 = message({ ts: "1784887200.000100" });
    const hourLabel = digestBucketLabel(m1.ts, "hour");
    const bounds = digestBucketBounds(hourLabel, "hour");

    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const history = scriptedHistoryFetch({
      [outerKey]: { messages: [m1], hasNext: false },
      [digestKey]: { messages: [m1], hasNext: false },
    });

    const connector = new SlackConnector([instance], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: `C1:${hourLabel}` }) },
    ]);
  });

  it("filters out system messages (subtype set) from both the outer page and the digest re-drain", async () => {
    const sys = message({ ts: "1784887150.000050", user: "U3", text: "has joined the channel", subtype: "channel_join" });
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "morning all" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");

    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const history = scriptedHistoryFetch({
      // The outer page carries the system message inline alongside a real one.
      [outerKey]: { messages: [sys, m1], hasNext: false },
      // The digest re-drain independently re-fetches the bucket's full range
      // and would re-encounter the same system message there too.
      [digestKey]: { messages: [sys, m1], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: `C1:${label}`,
          content: "U1: morning all",
        }),
      },
    ]);
  });

  it("skips a bare-reply-shaped message appearing inline in a conversations.history page", async () => {
    // thread_ts is set but differs from its own ts — Slack's history endpoint
    // shouldn't return these inline in practice, but the connector must skip
    // them defensively rather than mis-filing them as unthreaded/digested.
    const bareReply = threadReply("1784887100.000050", { ts: "1784887200.000100", user: "U1", text: "orphaned reply" });

    const outerKey = historyKeyFor(undefined, undefined, "");
    const history = scriptedHistoryFetch({ [outerKey]: { messages: [bareReply], hasNext: false } });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([]);
  });

  it("fetchChanges passes a resumed sinceTs as the history 'oldest' bound (fullSweep stays false)", async () => {
    const root = threadRoot({ ts: "1784887200.000100" });
    const outerKey = historyKeyFor("1784800000.000000", undefined, "");
    const { fetchImpl: history, calls } = recordingScriptedHistoryFetch({ [outerKey]: { messages: [root], hasNext: false } });
    const replies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });
    const resumedCursor = JSON.stringify({ sinceTs: "1784800000.000000", historyCursor: null });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies }));
    await connector.fetchChanges(request({ cursor: resumedCursor }));

    expect(calls[0].searchParams.get("oldest")).toBe("1784800000.000000");
  });

  it("does not let a filtered system message's timestamp advance the returned cursor's hi-water mark", async () => {
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "morning all" });
    // Later than m1, but a system message — must be filtered before it can
    // touch maxSeenTs, even though it sorts after m1 in the page.
    const sysLater = message({ ts: "1784887999.000999", user: "U3", text: "has left the channel", subtype: "channel_leave" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");

    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const history = scriptedHistoryFetch({
      [outerKey]: { messages: [m1, sysLater], hasNext: false },
      [digestKey]: { messages: [m1, sysLater], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(decodeCursor(response.cursor)).toEqual({ sinceTs: m1.ts, historyCursor: null, openThreads: [], runMaxTs: null });
  });

  it("re-detects and re-emits a tracked thread that gained replies after its root scrolled out of the incremental window", async () => {
    // Bug this test guards against: `conversations.history`'s `oldest=cursor`
    // delta mechanism only ever re-surfaces a thread by its ROOT message's
    // `ts`, which never changes when a reply is added — so once a thread's
    // root has been synced past (sinceTs advances beyond it), a naive
    // incremental sync would never notice it gaining new replies again until
    // the next whole-source sweep. See cursor.ts's `SlackOpenThread` doc
    // comment.
    const root = threadRoot({ ts: "1784887200.000100" });
    const firstOuterKey = historyKeyFor(undefined, undefined, "");
    const firstHistory = scriptedHistoryFetch({ [firstOuterKey]: { messages: [root], hasNext: false } });
    const firstReplies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });

    const firstSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: firstHistory, replies: firstReplies }));
    const firstResponse = await firstSyncConnector.fetchChanges(request());
    const firstCursor = decodeCursor(firstResponse.cursor);
    expect(firstCursor.openThreads).toEqual([{ rootTs: root.ts, replyCount: 0 }]);

    // Second incremental sync: no NEW messages/threads at all (the outer
    // history page — bounded by the new sinceTs — comes back empty), but the
    // tracked thread has since gained two replies.
    const secondOuterKey = historyKeyFor(root.ts, undefined, "");
    const secondHistory = scriptedHistoryFetch({ [secondOuterKey]: { messages: [], hasNext: false } });
    const reply1 = threadReply(root.ts, { ts: "1784887250.000100", user: "U2", text: "first reply" });
    const reply2 = threadReply(root.ts, { ts: "1784887300.000100", user: "U3", text: "second reply" });
    const secondReplies = scriptedRepliesFetch({
      [repliesKeyFor(root.ts, "")]: { messages: [root, reply1, reply2], hasNext: false },
    });

    const secondSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: secondHistory, replies: secondReplies }));
    const secondResponse = await secondSyncConnector.fetchChanges(request({ cursor: firstResponse.cursor }));

    expect(secondResponse.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({
          sourceId: `C1:${root.ts}`,
          content: "U1: hello\nU2: first reply\nU3: second reply",
        }),
      },
    ]);
    expect(decodeCursor(secondResponse.cursor).openThreads).toEqual([{ rootTs: root.ts, replyCount: 2 }]);
  });

  it("stops tracking a thread once a recheck finds it has gone quiet (no new replies)", async () => {
    const root = threadRoot({ ts: "1784887200.000100" });
    const firstOuterKey = historyKeyFor(undefined, undefined, "");
    const firstHistory = scriptedHistoryFetch({ [firstOuterKey]: { messages: [root], hasNext: false } });
    const firstReplies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });
    const firstSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: firstHistory, replies: firstReplies }));
    const firstResponse = await firstSyncConnector.fetchChanges(request());

    const secondOuterKey = historyKeyFor(root.ts, undefined, "");
    const secondHistory = scriptedHistoryFetch({ [secondOuterKey]: { messages: [], hasNext: false } });
    // Re-drained with the SAME single message as before — no growth.
    const secondReplies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });
    const secondSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: secondHistory, replies: secondReplies }));

    const secondResponse = await secondSyncConnector.fetchChanges(request({ cursor: firstResponse.cursor }));

    expect(secondResponse.events).toEqual([]);
    expect(decodeCursor(secondResponse.cursor).openThreads).toEqual([]);
  });

  it("drops a tracked thread from tracking (without failing the sync) when it's no longer reachable", async () => {
    const root = threadRoot({ ts: "1784887200.000100" });
    const firstOuterKey = historyKeyFor(undefined, undefined, "");
    const firstHistory = scriptedHistoryFetch({ [firstOuterKey]: { messages: [root], hasNext: false } });
    const firstReplies = scriptedRepliesFetch({ [repliesKeyFor(root.ts, "")]: { messages: [root], hasNext: false } });
    const firstSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: firstHistory, replies: firstReplies }));
    const firstResponse = await firstSyncConnector.fetchChanges(request());

    // A new, unrelated message arrives this round too, proving one
    // unreachable tracked thread doesn't abort the rest of the sync.
    const m1 = message({ ts: "1784887500.000100", user: "U4", text: "unrelated new message" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");
    const secondOuterKey = historyKeyFor(root.ts, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const secondHistory = scriptedHistoryFetch({
      [secondOuterKey]: { messages: [m1], hasNext: false },
      [digestKey]: { messages: [m1], hasNext: false },
    });
    const secondReplies = errorFetch(200, {}, { ok: false, error: "thread_not_found" });

    const secondSyncConnector = new SlackConnector([INSTANCE], combineFetch({ history: secondHistory, replies: secondReplies }));
    const secondResponse = await secondSyncConnector.fetchChanges(request({ cursor: firstResponse.cursor }));

    expect(secondResponse.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: `C1:${label}` }) },
    ]);
    expect(decodeCursor(secondResponse.cursor).openThreads).toEqual([]);
  });

  it("makes exactly MAX_INNER_PAGES(1000) conversations.replies calls before aborting a runaway thread drain", async () => {
    const root = threadRoot({ ts: "1784887200.000100" });
    const outerKey = historyKeyFor(undefined, undefined, "");
    const history = scriptedHistoryFetch({ [outerKey]: { messages: [root], hasNext: false } });
    const { fetchImpl: replies, callCount } = infiniteHasMoreFetch("/conversations.replies");

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies }));

    await expect(connector.fetchChanges(request())).rejects.toThrow(
      `SlackConnector: conversations.replies for thread "${root.ts}" exceeded 1000 pages`,
    );
    expect(callCount()).toBe(1000);
  });

  it("makes exactly MAX_INNER_PAGES(1000) conversations.history calls before aborting a runaway digest-bucket drain", async () => {
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "hi" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");

    let digestCalls = 0;
    const history: FetchImpl = async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get("oldest") === digestQueryOldest(bounds.startTs)) {
        digestCalls += 1;
        return new Response(
          JSON.stringify({ ok: true, messages: [], has_more: true, response_metadata: { next_cursor: `p${digestCalls}` } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, messages: [m1], has_more: false, response_metadata: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));

    await expect(connector.fetchChanges(request())).rejects.toThrow(
      `SlackConnector: conversations.history digest range "${label}" exceeded 1000 pages`,
    );
    expect(digestCalls).toBe(1000);
  });

  it("re-drains the digest bucket using the bucket's own [startTs, endTs) bounds and the request's limit", async () => {
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "morning all" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");
    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const { fetchImpl: history, calls } = recordingScriptedHistoryFetch({
      [outerKey]: { messages: [m1], hasNext: false },
      [digestKey]: { messages: [m1], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    await connector.fetchChanges(request({ limit: 42 }));

    const digestCall = calls.find((u) => u.searchParams.get("oldest") === digestQueryOldest(bounds.startTs));
    expect(digestCall?.searchParams.get("latest")).toBe(bounds.endTs);
    expect(digestCall?.searchParams.get("limit")).toBe("42");
  });

  it("regression: queries the digest range with 'oldest' nudged one tick below startTs, not startTs itself, so a message exactly on the bucket's lower boundary isn't silently excluded by Slack's exclusive-'oldest' default", async () => {
    const m1 = message({ ts: "1784887200.000100", user: "U1", text: "morning all" });
    const label = digestBucketLabel(m1.ts, "day");
    const bounds = digestBucketBounds(label, "day");
    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const { fetchImpl: history, calls } = recordingScriptedHistoryFetch({
      [outerKey]: { messages: [m1], hasNext: false },
      [digestKey]: { messages: [m1], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    await connector.fetchChanges(request());

    const digestCall = calls.find((u) => u.searchParams.get("latest") === bounds.endTs);
    // Pre-fix, this call sent `oldest: bounds.startTs` verbatim, which Slack's
    // real API treats as an EXCLUSIVE lower bound — silently dropping any
    // message whose `ts` lands exactly on the bucket boundary from every
    // digest, forever.
    expect(digestCall?.searchParams.get("oldest")).not.toBe(bounds.startTs);
    expect(digestCall?.searchParams.get("oldest")).toBe(digestQueryOldest(bounds.startTs));
  });

  it("sorts re-drained digest messages chronologically even when pages arrive out of order", async () => {
    const early = message({ ts: "1784887200.000100", user: "U1", text: "first" });
    const late = message({ ts: "1784887260.000200", user: "U2", text: "second" });
    const label = digestBucketLabel(early.ts, "day");
    const bounds = digestBucketBounds(label, "day");

    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey1 = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const digestKey2 = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, `next:${digestKey1}`);
    const history = scriptedHistoryFetch({
      [outerKey]: { messages: [early, late], hasNext: false },
      // Digest re-drain pages arrive out of chronological order.
      [digestKey1]: { messages: [late], hasNext: true },
      [digestKey2]: { messages: [early], hasNext: false },
    });

    const connector = new SlackConnector([INSTANCE], combineFetch({ history }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({ sourceId: `C1:${label}`, content: "U1: first\nU2: second" }),
      },
    ]);
  });

  it("never looks up a display name for a message with no author and no @mentions", async () => {
    const anonymous = message({ ts: "1784887200.000100", user: undefined, text: "no author here" });
    const label = digestBucketLabel(anonymous.ts, "day");
    const bounds = digestBucketBounds(label, "day");
    const outerKey = historyKeyFor(undefined, undefined, "");
    const digestKey = historyKeyFor(digestQueryOldest(bounds.startTs), bounds.endTs, "");
    const history = scriptedHistoryFetch({
      [outerKey]: { messages: [anonymous], hasNext: false },
      [digestKey]: { messages: [anonymous], hasNext: false },
    });

    const { fetchImpl: users, requestedUserIds } = recordingUsersFetch();
    const connector = new SlackConnector([INSTANCE], combineFetch({ history, users }));
    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ content: "Unknown: no author here" }) },
    ]);
    expect(requestedUserIds).toEqual([]);
  });

  it("resolves a display name once per user id per connector instance, reusing it on a later occurrence", async () => {
    const rootA = threadRoot({ ts: "1784887200.000100", user: "U1", text: "first thread" });
    const rootB = threadRoot({ ts: "1784887300.000100", user: "U1", text: "second thread" });

    const firstKey = historyKeyFor(undefined, undefined, "");
    const secondKey = historyKeyFor(undefined, undefined, `next:${firstKey}`);
    const history = scriptedHistoryFetch({
      [firstKey]: { messages: [rootA], hasNext: true },
      [secondKey]: { messages: [rootB], hasNext: false },
    });
    const replies = scriptedRepliesFetch({
      [repliesKeyFor(rootA.ts, "")]: { messages: [rootA], hasNext: false },
      [repliesKeyFor(rootB.ts, "")]: { messages: [rootB], hasNext: false },
    });
    const users = onceThenDifferentUsersFetch("Ada", "SomeoneElse");

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies, users }));
    const firstPage = await connector.fetchChanges(request());
    const secondPage = await connector.fetchChanges(request({ cursor: firstPage.cursor }));

    expect(firstPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ content: "Ada: first thread" }) }]);
    expect(secondPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ content: "Ada: second thread" }) }]);
  });

  it("retries an unresolved display name on a later occurrence instead of permanently caching the failure", async () => {
    const rootA = threadRoot({ ts: "1784887200.000100", user: "U9", text: "first thread" });
    const rootB = threadRoot({ ts: "1784887300.000100", user: "U9", text: "second thread" });

    const firstKey = historyKeyFor(undefined, undefined, "");
    const secondKey = historyKeyFor(undefined, undefined, `next:${firstKey}`);
    const history = scriptedHistoryFetch({
      [firstKey]: { messages: [rootA], hasNext: true },
      [secondKey]: { messages: [rootB], hasNext: false },
    });
    const replies = scriptedRepliesFetch({
      [repliesKeyFor(rootA.ts, "")]: { messages: [rootA], hasNext: false },
      [repliesKeyFor(rootB.ts, "")]: { messages: [rootB], hasNext: false },
    });
    const users = failsOnceThenSucceedsUsersFetch("Grace");

    const connector = new SlackConnector([INSTANCE], combineFetch({ history, replies, users }));
    const firstPage = await connector.fetchChanges(request());
    expect(firstPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ content: "U9: first thread" }) }]);

    const secondPage = await connector.fetchChanges(request({ cursor: firstPage.cursor }));
    expect(secondPage.events).toEqual([{ type: "upsert", document: expect.objectContaining({ content: "Grace: second thread" }) }]);
  });
});

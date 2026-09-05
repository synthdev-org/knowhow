// Runs THIS connector's own scripted fixtures through connectors/runtime's
// reusable fake-connector CONFORMANCE SUITE (plan-phase-3.md: "Run your
// connector through the fake-connector conformance suite ... using YOUR OWN
// recorded fixtures — this proves you honor the SPI's guarantees, not just
// your own mapping logic"). Every `makeConnector()` below builds a REAL
// `SlackConnector` wired to a scripted `fetch` stub — never `FakeConnector`
// itself — so this suite exercises this module's actual paging/cursor/
// thread-assembly/digest code, not a restatement of the harness's own
// self-test.
import type { FetchRequest } from "@knowhow/connectors-runtime";
import { runConnectorConformanceSuite } from "@knowhow/connectors-runtime";

import { SlackConnector, type SlackInstanceConfig } from "./slack-connector.js";
import { combineFetch, errorFetch, historyKeyFor, repliesKeyFor, scriptedHistoryFetch, scriptedRepliesFetch, threadRoot } from "./slack-test-support.js";

function instance(overrides: Partial<SlackInstanceConfig> = {}): SlackInstanceConfig {
  return {
    connectorInstance: "acme-slack",
    tenantId: "acme",
    botToken: "test-token",
    channels: [{ containerKey: "C1" }],
    ...overrides,
  };
}

function request(overrides: Partial<FetchRequest> = {}): FetchRequest {
  return { tenantId: "acme", containerKey: "C1", cursor: null, limit: 100, ...overrides };
}

const rootA = threadRoot({ ts: "1784887200.000100" });
const rootB = threadRoot({ ts: "1784887300.000100" });
const rootC = threadRoot({ ts: "1784887400.000100" });

const firstKey = historyKeyFor(undefined, undefined, "");
const secondKey = historyKeyFor(undefined, undefined, `next:${firstKey}`);

function twoPageConnector(): SlackConnector {
  const history = scriptedHistoryFetch({
    [firstKey]: { messages: [rootA], hasNext: true },
    [secondKey]: { messages: [rootB], hasNext: false },
  });
  const replies = scriptedRepliesFetch({
    [repliesKeyFor(rootA.ts, "")]: { messages: [rootA], hasNext: false },
    [repliesKeyFor(rootB.ts, "")]: { messages: [rootB], hasNext: false },
  });
  return new SlackConnector([instance()], combineFetch({ history, replies }));
}

runConnectorConformanceSuite({
  label: "slack",

  paging: {
    makeConnector: twoPageConnector,
    request: request(),
    expectedPageCount: 2,
    expectedTotalEvents: 2,
  },

  cursorResume: {
    makeConnector: twoPageConnector,
    freshRequest: request(),
    // The first page (one root, hasNext: true) advances the historyCursor to
    // `next:<firstKey>` — the persisted-cursor value a prior partial sync
    // would have saved. It also would have recorded rootA as a newly
    // discovered, still-possibly-growing thread (see cursor.ts's
    // `SlackOpenThread` doc comment) — the resumed cursor must carry that
    // forward too, or this fixture would compare a straight-through run
    // against a resumed run that silently lost track of rootA.
    resumeRequest: request({
      cursor: JSON.stringify({ sinceTs: null, historyCursor: `next:${firstKey}`, openThreads: [{ rootTs: rootA.ts, replyCount: 0 }] }),
    }),
  },

  deletionSweep: {
    // Slack never reports deletions directly (descriptor.supportsDeletionEvents
    // is false) — the delta stream legitimately emits zero delete events;
    // this fixture proves that, rather than exercising a mapping this
    // connector deliberately doesn't have.
    makeDeltaConnector: twoPageConnector,
    deltaRequest: request(),
    expectedDeletedSourceIds: [],

    liveContainers: [
      {
        makeConnector: () => {
          const history = scriptedHistoryFetch({ [firstKey]: { messages: [rootA], hasNext: false } });
          const replies = scriptedRepliesFetch({ [repliesKeyFor(rootA.ts, "")]: { messages: [rootA], hasNext: false } });
          return new SlackConnector([instance({ channels: [{ containerKey: "C1" }] })], combineFetch({ history, replies }));
        },
        request: request({ containerKey: "C1" }),
      },
      {
        makeConnector: () => {
          const history = scriptedHistoryFetch({ [firstKey]: { messages: [rootC], hasNext: false } });
          const replies = scriptedRepliesFetch({ [repliesKeyFor(rootC.ts, "")]: { messages: [rootC], hasNext: false } });
          return new SlackConnector(
            [instance({ connectorInstance: "acme-slack-c2", channels: [{ containerKey: "C2" }] })],
            combineFetch({ history, replies }),
          );
        },
        request: request({ containerKey: "C2" }),
      },
    ],
    // `C1:<stale thread ts>` was indexed by an earlier sync but is no longer
    // part of the live set either channel's fetchAll enumerates — the sweep
    // must delete it. rootA/rootC's sourceIds remain live.
    indexedSourceIds: [`C1:${rootA.ts}`, `C2:${rootC.ts}`, "C1:1784800000.000000"],
    expectedSweepDeletes: ["C1:1784800000.000000"],
  },

  errorKinds: [
    {
      kind: "auth",
      makeConnector: () => new SlackConnector([instance()], errorFetch(200, {}, { ok: false, error: "invalid_auth" })),
      request: request(),
    },
    {
      kind: "rate_limited",
      makeConnector: () => new SlackConnector([instance()], errorFetch(429, { "retry-after": "12" }, { ok: false, error: "ratelimited" })),
      request: request(),
      expectedRetryAfterSeconds: 12,
    },
    {
      kind: "transient",
      makeConnector: () => new SlackConnector([instance()], errorFetch(503, {}, { ok: false, error: "internal_error" })),
      request: request(),
    },
    {
      kind: "permanent",
      makeConnector: () => new SlackConnector([instance()], errorFetch(200, {}, { ok: false, error: "channel_not_found" })),
      request: request(),
    },
  ],
});

// Runs THIS connector's own recorded/scripted fixtures through
// connectors/runtime's reusable fake-connector CONFORMANCE SUITE
// (plan-phase-3.md: "Run your connector through the fake-connector
// conformance suite ... using YOUR OWN recorded fixtures — this proves you
// honor the SPI's guarantees, not just your own mapping logic"). Every
// `makeConnector()` below builds a REAL `GitHubConnector` wired to a
// scripted `fetch` stub — never `FakeConnector` itself — so this suite
// exercises this module's actual paging/cursor/mapping code, not a
// restatement of the harness's own self-test.
import type { FetchRequest } from "@knowhow/connectors-runtime";
import { runConnectorConformanceSuite } from "@knowhow/connectors-runtime";

import { encodeCursor } from "../domain/cursor.js";
import { GitHubConnector, type GitHubInstanceConfig } from "./github-connector.js";
import { errorFetch, openIssue, scriptedFetch } from "./github-test-support.js";

const INSTANCE: GitHubInstanceConfig = {
  connectorInstance: "acme-github",
  tenantId: "acme",
  baseUrl: "https://api.github.com",
  apiToken: "test-token",
  containerKeys: ["acme/widgets"],
};

function request(overrides: Partial<FetchRequest> = {}): FetchRequest {
  return { tenantId: "acme", containerKey: "acme/widgets", cursor: null, limit: 25, ...overrides };
}

const i1 = openIssue({ number: 1, updated_at: "2026-06-01T10:00:00.000Z" });
const i2 = openIssue({ number: 2, updated_at: "2026-06-01T10:05:00.000Z" });

runConnectorConformanceSuite({
  label: "github",

  paging: {
    makeConnector: () =>
      new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1], hasNext: true }, 2: { issues: [i2], hasNext: false } })),
    request: request(),
    expectedPageCount: 2,
    expectedTotalEvents: 2,
  },

  cursorResume: {
    makeConnector: () =>
      new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1], hasNext: true }, 2: { issues: [i2], hasNext: false } })),
    freshRequest: request(),
    // The first page (one result, page=1) advances the page cursor to
    // page=2 — the persisted-cursor value a prior partial sync would have
    // saved.
    resumeRequest: request({ cursor: encodeCursor({ since: null, page: 2 }) }),
  },

  // GitHub's issues API never reports removals directly
  // (supportsDeletionEvents: false) — `fetchChanges` therefore emits no
  // delta `delete` events, and this connector relies entirely on the
  // whole-source sweep-diff for deletion correctness.
  deletionSweep: {
    makeDeltaConnector: () => new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1], hasNext: false } })),
    deltaRequest: request(),
    expectedDeletedSourceIds: [],

    liveContainers: [
      {
        makeConnector: () => new GitHubConnector([INSTANCE], scriptedFetch({ 1: { issues: [i1, i2], hasNext: false } })),
        request: request(),
      },
    ],
    // "acme/widgets#issue/3" was indexed by an earlier sync but is no
    // longer part of the live set fetchAll enumerates (e.g. the issue was
    // deleted outright at the source) — the sweep must delete it.
    indexedSourceIds: ["acme/widgets#issue/1", "acme/widgets#issue/2", "acme/widgets#issue/3"],
    expectedSweepDeletes: ["acme/widgets#issue/3"],
  },

  errorKinds: [
    {
      kind: "auth",
      makeConnector: () => new GitHubConnector([INSTANCE], errorFetch(401)),
      request: request(),
    },
    {
      kind: "rate_limited",
      makeConnector: () => new GitHubConnector([INSTANCE], errorFetch(429, { "retry-after": "12" })),
      request: request(),
      expectedRetryAfterSeconds: 12,
    },
    {
      kind: "transient",
      makeConnector: () => new GitHubConnector([INSTANCE], errorFetch(503)),
      request: request(),
    },
    {
      kind: "permanent",
      makeConnector: () => new GitHubConnector([INSTANCE], errorFetch(400)),
      request: request(),
    },
  ],
});

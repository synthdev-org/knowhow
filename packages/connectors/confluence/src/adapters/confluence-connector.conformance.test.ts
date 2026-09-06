// Runs THIS connector's own recorded/scripted fixtures through
// connectors/runtime's reusable fake-connector CONFORMANCE SUITE
// (plan-phase-3.md: "Run your connector through the fake-connector
// conformance suite ... using YOUR OWN recorded fixtures — this proves you
// honor the SPI's guarantees, not just your own mapping logic"). Every
// `makeConnector()` below builds a REAL `ConfluenceConnector` wired to a
// scripted `fetch` stub — never `FakeConnector` itself — so this suite
// exercises this module's actual paging/cursor/mapping code, not a
// restatement of the harness's own self-test.
import type { FetchRequest } from "@knowhow/connectors-runtime";
import { runConnectorConformanceSuite } from "@knowhow/connectors-runtime";

import { encodeCursor } from "../domain/cursor.js";
import { ConfluenceConnector, type ConfluenceInstanceConfig } from "./confluence-connector.js";
import { currentPage, errorFetch, scriptedFetch, trashedPage } from "./confluence-test-support.js";

const INSTANCE: ConfluenceInstanceConfig = {
  connectorInstance: "acme-confluence",
  tenantId: "acme",
  baseUrl: "https://acme.atlassian.net/wiki",
  apiToken: "test-token",
  containers: [{ containerKey: "ARCH", mode: "space" }],
};

function request(overrides: Partial<FetchRequest> = {}): FetchRequest {
  return { tenantId: "acme", containerKey: "ARCH", cursor: null, limit: 25, ...overrides };
}

const p1 = currentPage({ id: "1", version: { number: 1, when: "2026-06-01T10:00:00.000Z" } });
const p2 = currentPage({ id: "2", version: { number: 1, when: "2026-06-01T10:05:00.000Z" } });
const p3Trashed = trashedPage({ id: "3", version: { number: 2, when: "2026-06-01T10:10:00.000Z" } });

runConnectorConformanceSuite({
  label: "confluence",

  paging: {
    makeConnector: () => new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1], hasNext: true }, 1: { results: [p2], hasNext: false } })),
    request: request(),
    expectedPageCount: 2,
    expectedTotalEvents: 2,
  },

  cursorResume: {
    makeConnector: () => new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1], hasNext: true }, 1: { results: [p2], hasNext: false } })),
    freshRequest: request(),
    // The first page (one result, start=0) advances the offset cursor to
    // start=1 — the persisted-cursor value a prior partial sync would have
    // saved.
    resumeRequest: request({ cursor: encodeCursor({ since: null, start: 1, runMaxSeen: null }) }),
  },

  deletionSweep: {
    makeDeltaConnector: () =>
      new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1, p3Trashed], hasNext: false } })),
    deltaRequest: request(),
    expectedDeletedSourceIds: ["3"],

    liveContainers: [
      {
        makeConnector: () => new ConfluenceConnector([INSTANCE], scriptedFetch({ 0: { results: [p1, p2], hasNext: false } })),
        request: request(),
      },
    ],
    // "3" was indexed by an earlier sync but is no longer part of the live
    // (current) set fetchAll enumerates — the sweep must delete it.
    indexedSourceIds: ["1", "2", "3"],
    expectedSweepDeletes: ["3"],
  },

  errorKinds: [
    {
      kind: "auth",
      makeConnector: () => new ConfluenceConnector([INSTANCE], errorFetch(401)),
      request: request(),
    },
    {
      kind: "rate_limited",
      makeConnector: () => new ConfluenceConnector([INSTANCE], errorFetch(429, { "retry-after": "12" })),
      request: request(),
      expectedRetryAfterSeconds: 12,
    },
    {
      kind: "transient",
      makeConnector: () => new ConfluenceConnector([INSTANCE], errorFetch(503)),
      request: request(),
    },
    {
      kind: "permanent",
      makeConnector: () => new ConfluenceConnector([INSTANCE], errorFetch(400)),
      request: request(),
    },
  ],
});

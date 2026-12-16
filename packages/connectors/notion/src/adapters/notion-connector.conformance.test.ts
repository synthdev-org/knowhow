// The SPI conformance suite against the real connector over a scripted fetch.
// The suite drives `fetchChanges`, which for Notion deliberately does nothing
// (spec-notion-connector.md), so it is routed to `fetchAll` here to exercise
// the real paging, cursor and error code. The one delta-deletion scenario
// uses the real `fetchChanges`: it emits no deletes.
import { runConnectorConformanceSuite, type Connector, type FetchRequest } from "@knowhow/connectors-runtime";

import { NotionConnector } from "./notion-connector.js";
import { childOf, fakeNotion, id, pageRoutes, pageTag, type Routes } from "./notion-test-support.js";

const routes: Routes = { ...pageRoutes(1, undefined, pageTag(2)), ...pageRoutes(2, childOf(1)) };

const real = (r: Routes = routes) =>
  new NotionConnector(
    [{ connectorInstance: "acme-notion", tenantId: "acme", apiToken: "t", containers: [{ containerKey: "kb", rootId: id(1), rootType: "page" }] }],
    fakeNotion(r).fetch,
    { now: () => 0, sleep: async () => {} },
  );

const walking = (r?: Routes): Connector => {
  const connector = real(r);
  return { descriptor: connector.descriptor, fetchChanges: (q) => connector.fetchAll(q), fetchAll: (q) => connector.fetchAll(q) };
};

const request: FetchRequest = { tenantId: "acme", containerKey: "kb", cursor: null, limit: 1 };
const failing = (status: number, headers?: Record<string, string>) => () => walking({ [`GET /v1/pages/${id(1)}`]: { status, headers } });

/** The cursor after the first response: the root emitted, its child still queued. */
const resumeCursor = JSON.stringify({ queue: [{ kind: "page", id: id(2), from: id(1) }], visited: [id(1)] });

runConnectorConformanceSuite({
  label: "notion",
  paging: { makeConnector: () => walking(), request, expectedPageCount: 2, expectedTotalEvents: 2 },
  cursorResume: { makeConnector: () => walking(), freshRequest: request, resumeRequest: { ...request, cursor: resumeCursor } },
  deletionSweep: {
    makeDeltaConnector: () => real(),
    deltaRequest: request,
    expectedDeletedSourceIds: [],
    liveContainers: [{ makeConnector: () => real(), request }],
    indexedSourceIds: [id(1), id(2), id(3)],
    expectedSweepDeletes: [id(3)],
  },
  errorKinds: [
    { kind: "auth", makeConnector: failing(401), request },
    { kind: "rate_limited", makeConnector: failing(429, { "retry-after": "12" }), request, expectedRetryAfterSeconds: 12 },
    { kind: "transient", makeConnector: failing(503), request },
    { kind: "permanent", makeConnector: failing(404), request },
  ],
});

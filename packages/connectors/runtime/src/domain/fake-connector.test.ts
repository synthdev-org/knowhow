// Unit tests for FakeConnector itself (docs/plans/plan-phase-3.md "The
// fake-connector contract harness" — "a smoke test proving FakeConnector
// correctly replays its script"). Exercises the class directly, independent
// of the conformance suite (see conformance-suite.test.ts for the suite's
// own self-test).

import { describe, expect, it } from "vitest";

import { ConnectorError } from "./connector-error.js";
import { FakeConnector } from "./fake-connector.js";
import type { FetchRequest, SourceDocument } from "./spi.js";

function makeDoc(sourceId: string): SourceDocument {
  return {
    sourceId,
    sourceUrl: null,
    title: null,
    content: `content for ${sourceId}`,
    format: "plaintext",
    assertedAt: "2026-01-01T00:00:00.000Z",
    metadata: {},
  };
}

function request(cursor: string | null): FetchRequest {
  return { tenantId: "t1", containerKey: "c1", cursor, limit: 100 };
}

describe("FakeConnector", () => {
  it("returns the scripted first page for a from-scratch (cursor:null) request", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchChanges: [{ events: [{ type: "upsert", document: makeDoc("1") }], cursor: "page-1", hasMore: false }],
    });

    const response = await connector.fetchChanges(request(null));

    expect(response).toEqual({
      events: [{ type: "upsert", document: makeDoc("1") }],
      cursor: "page-1",
      hasMore: false,
    });
  });

  it("chains page N's returned cursor into the request that must be made to get page N+1", async () => {
    const connector = new FakeConnector({
      fetchChanges: [
        { events: [{ type: "upsert", document: makeDoc("1") }], cursor: "page-1", hasMore: true },
        { events: [{ type: "upsert", document: makeDoc("2") }], cursor: "page-2", hasMore: false },
      ],
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
    });

    const first = await connector.fetchChanges(request(null));
    expect(first.cursor).toBe("page-1");
    expect(first.hasMore).toBe(true);

    const second = await connector.fetchChanges(request(first.cursor));
    expect(second).toEqual({
      events: [{ type: "upsert", document: makeDoc("2") }],
      cursor: "page-2",
      hasMore: false,
    });
  });

  it("resuming directly at a persisted mid-chain cursor (skipping page 1) returns page 2 straight away", async () => {
    const connector = new FakeConnector({
      fetchChanges: [
        { events: [{ type: "upsert", document: makeDoc("1") }], cursor: "page-1", hasMore: true },
        { events: [{ type: "upsert", document: makeDoc("2") }], cursor: "page-2", hasMore: false },
      ],
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
    });

    const resumed = await connector.fetchChanges(request("page-1"));

    expect(resumed.events).toEqual([{ type: "upsert", document: makeDoc("2") }]);
  });

  it("a fresh instance replays cursor:null identically regardless of another instance's progress", async () => {
    const script = [
      { events: [{ type: "upsert" as const, document: makeDoc("1") }], cursor: "page-1", hasMore: true },
      { events: [{ type: "upsert" as const, document: makeDoc("2") }], cursor: "page-2", hasMore: false },
    ];
    const descriptor = { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" };

    const first = new FakeConnector({ fetchChanges: script, descriptor });
    await first.fetchChanges(request(null));
    await first.fetchChanges(request("page-1"));

    const second = new FakeConnector({ fetchChanges: script, descriptor });
    const restarted = await second.fetchChanges(request(null));

    expect(restarted.events).toEqual([{ type: "upsert", document: makeDoc("1") }]);
  });

  it("fetchChanges and fetchAll are scripted independently", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchChanges: [{ events: [], cursor: "changes-1", hasMore: false }],
      fetchAll: [{ events: [{ type: "upsert", document: makeDoc("full") }], cursor: "all-1", hasMore: false }],
    });

    expect((await connector.fetchChanges(request(null))).cursor).toBe("changes-1");
    expect((await connector.fetchAll(request(null))).cursor).toBe("all-1");
  });

  it("throws the scripted ConnectorError instead of returning a page", async () => {
    const thrown = new ConnectorError("rate_limited", "slow down", { retryAfterSeconds: 30 });
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchChanges: [{ throws: thrown }],
    });

    await expect(connector.fetchChanges(request(null))).rejects.toBe(thrown);
  });

  it("throws a descriptive error (not a silent hang) when no scripted step matches the request cursor", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchChanges: [{ events: [], cursor: "page-1", hasMore: false }],
    });

    await expect(connector.fetchChanges(request("some-unscripted-cursor"))).rejects.toThrow(/no scripted response/i);
  });

  it("the unmatched-cursor error on fetchChanges names the method, the request cursor, and the container", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchChanges: [{ events: [], cursor: "page-1", hasMore: false }],
    });

    await expect(connector.fetchChanges(request("some-unscripted-cursor"))).rejects.toThrow(
      'FakeConnector.fetchChanges: no scripted response for request cursor "some-unscripted-cursor" (container=c1)',
    );
  });

  it("the unmatched-cursor error on fetchAll names fetchAll (not fetchChanges) and the container", async () => {
    const connector = new FakeConnector({
      descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
      fetchAll: [{ events: [], cursor: "page-1", hasMore: false }],
    });

    await expect(connector.fetchAll(request("some-unscripted-cursor"))).rejects.toThrow(
      'FakeConnector.fetchAll: no scripted response for request cursor "some-unscripted-cursor" (container=c1)',
    );
  });

  it("rejects a script where two different pages would both be reached by the same request cursor (a fixture-authoring mistake)", () => {
    // Page 1 (key: null) hands out cursor "loop"; page 2 (key: "loop") ALSO
    // hands out cursor "loop" — so page 3, also keyed "loop", collides with
    // page 2. An author scripting this almost certainly meant each page to
    // advance to a distinct cursor.
    expect(
      () =>
        new FakeConnector({
          descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
          fetchChanges: [
            { events: [], cursor: "loop", hasMore: true },
            { events: [], cursor: "loop", hasMore: true },
            { events: [], cursor: "loop", hasMore: false },
          ],
        }),
    ).toThrow(
      'FakeConnector: duplicate scripted step for request cursor "loop" — each chained page must produce a distinct next cursor',
    );
  });

  it("scripting a normal step directly after a throws step collides with the throw's unresolved cursor (per module contract: a retry, not a chained page, is how a throw is followed up)", () => {
    // The throws step at key `null` doesn't advance the chain cursor (it has
    // no page to hand out), so the very next scripted entry is *also* keyed
    // at `null` — an immediate duplicate-key collision, exactly as the
    // module's own design comment describes ("scripting a step after a
    // throw ... would trip the duplicate-key check").
    const err = new ConnectorError("rate_limited", "slow down", { retryAfterSeconds: 30 });

    expect(
      () =>
        new FakeConnector({
          descriptor: { source: "fake", supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "thing" },
          fetchChanges: [{ throws: err }, { events: [], cursor: "page-1", hasMore: false }],
        }),
    ).toThrow('FakeConnector: duplicate scripted step for request cursor null — each chained page must produce a distinct next cursor');
  });
});

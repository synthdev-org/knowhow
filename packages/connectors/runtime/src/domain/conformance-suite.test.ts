// Self-test for the fake-connector contract harness (docs/plans/plan-phase-3.md
// "The fake-connector contract harness": "a smoke test proving ... the
// conformance-suite factory correctly passes when run against a well-behaved
// FakeConnector script and correctly FAILS when run against a deliberately-
// broken one (e.g. one that loses the cursor between pages) — this is the
// harness proving itself trustworthy before anyone else depends on it").
//
// Two halves:
//  1. `runConnectorConformanceSuite` is invoked below with a fully
//     well-behaved `FakeConnector`-backed fixture set — every scenario it
//     registers must pass in this repo's own CI run, proving the "passes
//     against a well-behaved script" half.
//  2. A separate `describe` block calls the suite's individual scenario
//     checks directly (exported from conformance-suite.ts precisely so this
//     is possible) against deliberately-broken, hand-written `Connector`
//     implementations, asserting each one REJECTS — proving the "fails
//     against a broken one" half without ever registering a failing `it()`
//     in this repo's real test run.

import { describe, expect, it, vi } from "vitest";

import {
  checkCursorNullResyncIsIdempotent,
  checkCursorResumeReachesSameTerminalState,
  checkDeltaDeletionMapping,
  checkErrorKindScenario,
  checkIncompleteLiveSetSkipGuard,
  checkPagingScenario,
  checkWholeSourceSweepDiff,
  type ConformanceSuiteFixtures,
  runConnectorConformanceSuite,
} from "./conformance-suite.js";
import { ConnectorError } from "./connector-error.js";
import { FakeConnector } from "./fake-connector.js";
import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse, SourceDocument } from "./spi.js";

const DESCRIPTOR: ConnectorDescriptor = {
  source: "fake",
  supportsIncremental: true,
  supportsDeletionEvents: true,
  containerNoun: "container",
};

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

function request(overrides: Partial<FetchRequest> = {}): FetchRequest {
  return { tenantId: "acme", containerKey: "space-1", cursor: null, limit: 100, ...overrides };
}

// ---------------------------------------------------------------------------
// 1. The suite, run for real against a well-behaved FakeConnector — every
//    generated `it()` below must be green.
// ---------------------------------------------------------------------------

const wellBehavedFixtures: ConformanceSuiteFixtures = {
  label: "well-behaved FakeConnector (harness self-test)",

  paging: {
    makeConnector: () =>
      new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          { events: [{ type: "upsert", document: makeDoc("1") }, { type: "upsert", document: makeDoc("2") }], cursor: "c1", hasMore: true },
          { events: [{ type: "upsert", document: makeDoc("3") }], cursor: "c2", hasMore: false },
        ],
      }),
    request: request(),
    expectedPageCount: 2,
    expectedTotalEvents: 3,
  },

  cursorResume: {
    makeConnector: () =>
      new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          { events: [{ type: "upsert", document: makeDoc("1") }, { type: "upsert", document: makeDoc("2") }], cursor: "c1", hasMore: true },
          { events: [{ type: "upsert", document: makeDoc("3") }], cursor: "c2", hasMore: false },
        ],
      }),
    freshRequest: request(),
    resumeRequest: request({ cursor: "c1" }),
  },

  deletionSweep: {
    makeDeltaConnector: () =>
      new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          {
            events: [{ type: "upsert", document: makeDoc("1") }, { type: "delete", sourceId: "2" }],
            cursor: "delta-1",
            hasMore: false,
          },
        ],
      }),
    deltaRequest: request(),
    expectedDeletedSourceIds: ["2"],

    liveContainers: [
      {
        makeConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchAll: [
              {
                events: [{ type: "upsert", document: makeDoc("1") }, { type: "upsert", document: makeDoc("3") }],
                cursor: "all-a-1",
                hasMore: false,
              },
            ],
          }),
        request: request({ containerKey: "space-a" }),
      },
      {
        makeConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchAll: [{ events: [{ type: "upsert", document: makeDoc("4") }], cursor: "all-b-1", hasMore: false }],
          }),
        request: request({ containerKey: "space-b" }),
      },
    ],
    // "1" and "3" are live (container A); "2" and "5" are indexed but no
    // longer live anywhere -> expected deletes. "4" is live but not
    // previously indexed (a healed upsert, not a delete).
    indexedSourceIds: ["1", "2", "3", "5"],
    expectedSweepDeletes: ["2", "5"],
  },

  errorKinds: (["auth", "rate_limited", "transient", "permanent"] as const).map((kind) => ({
    kind,
    makeConnector: () =>
      new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          {
            throws: new ConnectorError(kind, `boom (${kind})`, kind === "rate_limited" ? { retryAfterSeconds: 30 } : undefined),
          },
        ],
      }),
    request: request(),
    ...(kind === "rate_limited" ? { expectedRetryAfterSeconds: 30 } : {}),
  })),
};

runConnectorConformanceSuite(wellBehavedFixtures);

// ---------------------------------------------------------------------------
// 2. The suite's checks, proven to correctly FAIL against deliberately-
//    broken hand-written Connectors — called directly (not through
//    `runConnectorConformanceSuite`, which would register a failing `it()`
//    in this repo's real run) so the assertion itself can live inside a
//    passing test: "this rejects" IS the expected, correct behavior here.
// ---------------------------------------------------------------------------

describe("conformance suite correctly fails against broken connectors", () => {
  it("checkPagingScenario rejects against a connector that loses the cursor between pages (ignores req.cursor, loops forever)", async () => {
    class CursorLosingConnector implements Connector {
      readonly descriptor = DESCRIPTOR;
      async fetchChanges(_req: FetchRequest): Promise<FetchResponse> {
        // BUG: ignores the incoming cursor entirely and always hands back
        // "page 1" again with hasMore: true — the paging loop can never
        // terminate because the cursor never actually advances.
        return { events: [{ type: "upsert", document: makeDoc("1") }], cursor: "page-1", hasMore: true };
      }
      fetchAll(req: FetchRequest): Promise<FetchResponse> {
        return this.fetchChanges(req);
      }
    }

    await expect(
      checkPagingScenario({
        makeConnector: () => new CursorLosingConnector(),
        request: request(),
        expectedPageCount: 2,
        expectedTotalEvents: 2,
      }),
    ).rejects.toThrow();
  });

  it("checkCursorResumeReachesSameTerminalState rejects against a connector whose resumed sync lands on a different terminal cursor than a from-scratch sync", async () => {
    class CursorResumeBrokenConnector implements Connector {
      readonly descriptor = DESCRIPTOR;
      async fetchChanges(req: FetchRequest): Promise<FetchResponse> {
        if (req.cursor === null) {
          return { events: [{ type: "upsert", document: makeDoc("1") }], cursor: "c1", hasMore: true };
        }
        if (req.cursor === "c1") {
          return { events: [{ type: "upsert", document: makeDoc("2") }], cursor: "c2", hasMore: false };
        }
        // BUG: a cursor value that didn't come verbatim from this
        // connector's own prior response (e.g. round-tripped through
        // storage and subtly altered) is mishandled as "already fully
        // synced", landing on a bogus terminal cursor that a from-scratch
        // sync never reaches.
        return { events: [], cursor: "wrong-terminal-cursor", hasMore: false };
      }
      fetchAll(req: FetchRequest): Promise<FetchResponse> {
        return this.fetchChanges(req);
      }
    }

    await expect(
      checkCursorResumeReachesSameTerminalState({
        makeConnector: () => new CursorResumeBrokenConnector(),
        freshRequest: request(),
        resumeRequest: request({ cursor: "c1-reloaded-from-storage" }),
      }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 3. Boundary values and mismatch behavior of the individual scenario checks
//    that the two sections above don't exercise: the paging loop guard's
//    exact ceiling and message, comparing the FINAL (not an intermediate)
//    cursor, order-independent set comparisons, the incomplete-live-set
//    guard's interaction with delete events during live-set enumeration, and
//    exactly which parts of a thrown `ConnectorError` the error-kind check
//    does (and deliberately does not) verify.
// ---------------------------------------------------------------------------

/** A connector that always advances its cursor by exactly one page and stops
 *  (`hasMore: false`) once `terminatesAtPage` is reached — `Infinity` means
 *  it never terminates, for exercising the paging loop's own runaway guard. */
class FixedPageCountConnector implements Connector {
  readonly descriptor = DESCRIPTOR;
  constructor(private readonly terminatesAtPage: number) {}

  async fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    const pageNumber = req.cursor === null ? 1 : Number(req.cursor.slice("page-".length)) + 1;
    return {
      events: [{ type: "upsert", document: makeDoc(`page-${pageNumber}`) }],
      cursor: `page-${pageNumber}`,
      hasMore: pageNumber < this.terminatesAtPage,
    };
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return this.fetchChanges(req);
  }
}

function emptyDeletionSweepFields() {
  return {
    makeDeltaConnector: () => new FakeConnector({ descriptor: DESCRIPTOR, fetchChanges: [] }),
    deltaRequest: request(),
    expectedDeletedSourceIds: [],
  };
}

describe("conformance suite scenario checks: boundary values and mismatch behavior", () => {
  it("checkPagingScenario resolves when a connector terminates by returning hasMore:false on exactly its 1000th page", async () => {
    await expect(
      checkPagingScenario({
        makeConnector: () => new FixedPageCountConnector(1000),
        request: request(),
        expectedPageCount: 1000,
        expectedTotalEvents: 1000,
      }),
    ).resolves.toBeUndefined();
  });

  it("checkPagingScenario rejects with the exact loop-guard message when a connector never sets hasMore:false within 1000 pages", async () => {
    await expect(
      checkPagingScenario({
        makeConnector: () => new FixedPageCountConnector(Number.POSITIVE_INFINITY),
        request: request(),
        expectedPageCount: 1,
        expectedTotalEvents: 1,
      }),
    ).rejects.toThrow(
      "conformance suite: fetchChanges paging loop exceeded 1000 pages without hasMore:false — " +
        "likely a broken cursor chain (the connector may be ignoring the request cursor)",
    );
  });

  it("checkCursorResumeReachesSameTerminalState compares the LAST cursor of a from-scratch run, not an intermediate one", async () => {
    const threePageScript = () =>
      new FakeConnector({
        descriptor: DESCRIPTOR,
        fetchChanges: [
          { events: [{ type: "upsert", document: makeDoc("1") }], cursor: "c1", hasMore: true },
          { events: [{ type: "upsert", document: makeDoc("2") }], cursor: "c2", hasMore: true },
          { events: [{ type: "upsert", document: makeDoc("3") }], cursor: "c3", hasMore: false },
        ],
      });

    await expect(
      checkCursorResumeReachesSameTerminalState({
        makeConnector: threePageScript,
        freshRequest: request(),
        resumeRequest: request({ cursor: "c1" }),
      }),
    ).resolves.toBeUndefined();
  });

  it("checkCursorNullResyncIsIdempotent rejects when two independent fresh syncs of the same connector produce different results", async () => {
    let instanceCount = 0;
    class FlakyFreshSyncConnector implements Connector {
      readonly descriptor = DESCRIPTOR;
      private readonly instanceId = ++instanceCount;
      // BUG: a from-scratch (cursor: null) sync is not actually idempotent —
      // each fresh connector instance returns a DIFFERENT document depending
      // on incidental construction order, instead of the same one every time.
      async fetchChanges(_req: FetchRequest): Promise<FetchResponse> {
        return {
          events: [{ type: "upsert", document: makeDoc(`instance-${this.instanceId}`) }],
          cursor: "c1",
          hasMore: false,
        };
      }
      fetchAll(req: FetchRequest): Promise<FetchResponse> {
        return this.fetchChanges(req);
      }
    }

    await expect(
      checkCursorNullResyncIsIdempotent({
        makeConnector: () => new FlakyFreshSyncConnector(),
        freshRequest: request(),
        resumeRequest: request({ cursor: "c1" }),
      }),
    ).rejects.toThrow();
  });

  it("checkDeltaDeletionMapping rejects when the connector's delete events don't match the fixture's expected sourceIds", async () => {
    await expect(
      checkDeltaDeletionMapping({
        ...emptyDeletionSweepFields(),
        makeDeltaConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchChanges: [{ events: [{ type: "delete", sourceId: "2" }], cursor: "delta-1", hasMore: false }],
          }),
        deltaRequest: request(),
        expectedDeletedSourceIds: ["not-2"],
        liveContainers: [],
        indexedSourceIds: [],
        expectedSweepDeletes: [],
      }),
    ).rejects.toThrow();
  });

  it("checkDeltaDeletionMapping matches delete events against the expected set regardless of ordering", async () => {
    await expect(
      checkDeltaDeletionMapping({
        ...emptyDeletionSweepFields(),
        makeDeltaConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchChanges: [
              {
                events: [
                  { type: "delete", sourceId: "z" },
                  { type: "delete", sourceId: "a" },
                  { type: "delete", sourceId: "m" },
                ],
                cursor: "delta-1",
                hasMore: false,
              },
            ],
          }),
        deltaRequest: request(),
        // Same set as emitted above, deliberately authored in a DIFFERENT
        // (also non-alphabetical) order — only passes if both sides are
        // sorted before comparison.
        expectedDeletedSourceIds: ["m", "z", "a"],
        liveContainers: [],
        indexedSourceIds: [],
        expectedSweepDeletes: [],
      }),
    ).resolves.toBeUndefined();
  });

  it("checkWholeSourceSweepDiff rejects when the computed delete plan doesn't match the fixture's expected set", async () => {
    await expect(
      checkWholeSourceSweepDiff({
        ...emptyDeletionSweepFields(),
        liveContainers: [
          {
            makeConnector: () =>
              new FakeConnector({
                descriptor: DESCRIPTOR,
                fetchAll: [{ events: [{ type: "upsert", document: makeDoc("1") }], cursor: "c1", hasMore: false }],
              }),
            request: request(),
          },
        ],
        indexedSourceIds: ["1", "2"],
        expectedSweepDeletes: ["not-2"],
      }),
    ).rejects.toThrow();
  });

  it("checkWholeSourceSweepDiff matches the delete plan against the expected set regardless of ordering, from a genuinely empty starting live set", async () => {
    await expect(
      checkWholeSourceSweepDiff({
        ...emptyDeletionSweepFields(),
        liveContainers: [
          {
            makeConnector: () =>
              new FakeConnector({
                descriptor: DESCRIPTOR,
                fetchAll: [
                  {
                    events: [
                      { type: "upsert", document: makeDoc("a") },
                      { type: "upsert", document: makeDoc("z") },
                    ],
                    cursor: "c1",
                    hasMore: false,
                  },
                ],
              }),
            request: request(),
          },
        ],
        // "a" and "z" are live; the rest are stale and expected to be
        // deleted. Authored in non-alphabetical order, and including a
        // sentinel id that must NOT already appear "live" from some
        // leftover initial state — only passes if the live-set accumulator
        // starts genuinely empty AND both sides are sorted before compare.
        indexedSourceIds: ["a", "z", "m", "b", "Stryker was here"],
        expectedSweepDeletes: ["m", "b", "Stryker was here"],
      }),
    ).resolves.toBeUndefined();
  });

  it("checkWholeSourceSweepDiff ignores delete events (not just non-upserts in general) when building the live set from a container's fetchAll enumeration", async () => {
    await expect(
      checkWholeSourceSweepDiff({
        ...emptyDeletionSweepFields(),
        liveContainers: [
          {
            makeConnector: () =>
              new FakeConnector({
                descriptor: DESCRIPTOR,
                fetchAll: [
                  {
                    events: [
                      { type: "upsert", document: makeDoc("1") },
                      { type: "delete", sourceId: "irrelevant-to-live-set-enumeration" },
                    ],
                    cursor: "c1",
                    hasMore: false,
                  },
                ],
              }),
            request: request(),
          },
        ],
        indexedSourceIds: ["1", "2"],
        expectedSweepDeletes: ["2"],
      }),
    ).resolves.toBeUndefined();
  });

  it("checkErrorKindScenario rejects when the connector throws a ConnectorError of a different kind than the fixture expects", async () => {
    await expect(
      checkErrorKindScenario({
        kind: "auth",
        makeConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchChanges: [{ throws: new ConnectorError("transient", "boom") }],
          }),
        request: request(),
      }),
    ).rejects.toThrow();
  });

  it("checkErrorKindScenario rejects when the fixture's expected retryAfterSeconds doesn't match the thrown error's value", async () => {
    await expect(
      checkErrorKindScenario({
        kind: "rate_limited",
        makeConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchChanges: [{ throws: new ConnectorError("rate_limited", "boom", { retryAfterSeconds: 99 }) }],
          }),
        request: request(),
        expectedRetryAfterSeconds: 30,
      }),
    ).rejects.toThrow();
  });

  it("checkWholeSourceSweepDiff rejects when a live container's fetchAll rejects (its outcome is 'errored', tripping the incomplete-live-set guard)", async () => {
    await expect(
      checkWholeSourceSweepDiff({
        ...emptyDeletionSweepFields(),
        liveContainers: [
          {
            makeConnector: () =>
              new FakeConnector({
                descriptor: DESCRIPTOR,
                fetchAll: [{ throws: new ConnectorError("transient", "source unavailable this cycle") }],
              }),
            request: request(),
          },
        ],
        indexedSourceIds: ["1", "2"],
        expectedSweepDeletes: ["1", "2"],
      }),
    ).rejects.toThrow();
  });

  it("checkIncompleteLiveSetSkipGuard performs real assertions when called directly (not a silent no-op) and doesn't throw for the well-behaved planSweepDeletes calls it exercises", () => {
    // Deliberately NOT wrapped in its own `expect(() => ...)` — that would
    // itself register an assertion and inflate the "after" count below
    // regardless of what `checkIncompleteLiveSetSkipGuard`'s own body did,
    // defeating the point of measuring its internal assertion count.
    const before = expect.getState().assertionCalls;
    let threw = false;
    try {
      checkIncompleteLiveSetSkipGuard();
    } catch {
      threw = true;
    }
    const after = expect.getState().assertionCalls;

    expect(threw).toBe(false);
    // A no-op stub would satisfy the check above just as trivially as the
    // real implementation — this is the actual proof that the function's
    // own body ran its `expect(...)` calls rather than being gutted to an
    // empty block.
    expect(after).toBeGreaterThan(before);
  });

  it("checkErrorKindScenario resolves without checking retryAfterSeconds when the fixture doesn't specify an expected value", async () => {
    await expect(
      checkErrorKindScenario({
        kind: "rate_limited",
        makeConnector: () =>
          new FakeConnector({
            descriptor: DESCRIPTOR,
            fetchChanges: [{ throws: new ConnectorError("rate_limited", "boom", { retryAfterSeconds: 99 }) }],
          }),
        request: request(),
        // expectedRetryAfterSeconds intentionally omitted: this fixture
        // doesn't care what retryAfterSeconds the source sent.
      }),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4. `runConnectorConformanceSuite` itself: sections 1-3 above only ever
//    prove the individually-exported `checkXxx` functions behave correctly.
//    `runConnectorConformanceSuite` layers a `describe`/`it` REGISTRATION on
//    top of those — a black-box Vitest run of section 1 can't tell "every
//    generated it() ran and genuinely delegated to its matching checkXxx"
//    apart from "every generated it() was silently gutted to a no-op" (both
//    look identical: zero failures). This block makes that registration
//    tree directly inspectable by loading a FRESH copy of the module with
//    vitest's own `describe`/`it` swapped for a capturing stand-in (`expect`
//    is passed through untouched, so captured callbacks still make genuine
//    vitest assertions when invoked).
// ---------------------------------------------------------------------------

type CapturedRegistration =
  | { kind: "describe"; title: string }
  | { kind: "it"; title: string; run: () => unknown };

/**
 * Loads a fresh instance of conformance-suite.ts with vitest's global
 * `describe`/`it` replaced by a capturing stand-in, calls
 * `runConnectorConformanceSuite` against it, and returns the flat, ordered
 * registration tree it produced (without ever registering those `it`s in
 * THIS repo's real Vitest run — they're captured, not executed, until the
 * caller explicitly invokes `.run()`).
 */
async function captureConformanceSuiteRegistration(
  fixtures: ConformanceSuiteFixtures,
): Promise<CapturedRegistration[]> {
  const captured: CapturedRegistration[] = [];

  vi.doMock("vitest", async () => {
    const actual = await vi.importActual<typeof import("vitest")>("vitest");
    return {
      ...actual,
      describe: (title: string, fn: () => void) => {
        captured.push({ kind: "describe", title });
        fn();
      },
      it: (title: string, fn: () => unknown) => {
        captured.push({ kind: "it", title, run: fn });
      },
    };
  });

  try {
    vi.resetModules();
    const fresh = await import("./conformance-suite.js");
    fresh.runConnectorConformanceSuite(fixtures);
  } finally {
    vi.doUnmock("vitest");
    vi.resetModules();
  }

  return captured;
}

describe("runConnectorConformanceSuite: the describe/it wiring itself (not just the exported check functions)", () => {
  let wiringProbeInstanceCount = 0;

  class WiringProbeCursorConnector implements Connector {
    readonly descriptor = DESCRIPTOR;
    private readonly instanceId = ++wiringProbeInstanceCount;
    async fetchChanges(_req: FetchRequest): Promise<FetchResponse> {
      // Deliberately non-deterministic across fresh instances — breaks BOTH
      // "resume reaches the same terminal cursor as from-scratch" and
      // "cursor:null resync is idempotent". Every fixture below is
      // deliberately wrong so its generated it() MUST reject if (and only
      // if) the callback truly delegates to the real check function.
      return {
        events: [{ type: "upsert", document: makeDoc(`wiring-probe-${this.instanceId}`) }],
        cursor: `wiring-probe-terminal-${this.instanceId}`,
        hasMore: false,
      };
    }
    fetchAll(req: FetchRequest): Promise<FetchResponse> {
      return this.fetchChanges(req);
    }
  }

  const brokenFixtures: ConformanceSuiteFixtures = {
    label: "wiring probe (deliberately broken — every scenario below is expected to fail)",

    paging: {
      makeConnector: () =>
        new FakeConnector({
          descriptor: DESCRIPTOR,
          fetchChanges: [{ events: [{ type: "upsert", document: makeDoc("1") }], cursor: "c1", hasMore: false }],
        }),
      request: request(),
      expectedPageCount: 999,
      expectedTotalEvents: 999,
    },

    cursorResume: {
      makeConnector: () => new WiringProbeCursorConnector(),
      freshRequest: request(),
      resumeRequest: request({ cursor: "c1" }),
    },

    deletionSweep: {
      makeDeltaConnector: () =>
        new FakeConnector({
          descriptor: DESCRIPTOR,
          fetchChanges: [{ events: [{ type: "delete", sourceId: "2" }], cursor: "d1", hasMore: false }],
        }),
      deltaRequest: request(),
      expectedDeletedSourceIds: ["not-2"],
      liveContainers: [
        {
          makeConnector: () =>
            new FakeConnector({
              descriptor: DESCRIPTOR,
              fetchAll: [{ events: [{ type: "upsert", document: makeDoc("1") }], cursor: "c1", hasMore: false }],
            }),
          request: request(),
        },
      ],
      indexedSourceIds: ["1", "2"],
      expectedSweepDeletes: ["not-2"],
    },

    errorKinds: (["auth", "rate_limited", "transient", "permanent"] as const).map((kind) => ({
      kind,
      // Always throws a DIFFERENT kind than the fixture declares, so every
      // generated error-kind it() is guaranteed to reject.
      makeConnector: () =>
        new FakeConnector({
          descriptor: DESCRIPTOR,
          fetchChanges: [
            { throws: new ConnectorError(kind === "permanent" ? "auth" : "permanent", `boom (${kind})`) },
          ],
        }),
      request: request(),
    })),
  };

  it("registers exactly the documented describe/it tree (labels, nesting, and per-error-kind its) in order", async () => {
    const captured = await captureConformanceSuiteRegistration(brokenFixtures);

    expect(captured.map((entry) => ({ kind: entry.kind, title: entry.title }))).toEqual([
      { kind: "describe", title: `Connector SPI conformance: ${brokenFixtures.label}` },
      {
        kind: "it",
        title: "pages through fetchChanges until hasMore is false, feeding page-N's cursor into page N+1",
      },
      {
        kind: "it",
        title: "resumes from a persisted cursor and reaches the same terminal state as a from-scratch sync",
      },
      {
        kind: "it",
        title: "re-syncing from cursor:null is idempotent — reaches the identical terminal state every time",
      },
      { kind: "it", title: "maps delta delete events to the expected sourceIds" },
      { kind: "it", title: "sweep-diffs the whole-source unioned live set against the indexed set" },
      {
        kind: "it",
        title:
          "suppresses the whole-source delete phase (incomplete-live-set skip guard) when any contributor is non-ok",
      },
      { kind: "describe", title: "error kinds" },
      { kind: "it", title: "fetchChanges rejects with a ConnectorError of kind 'auth'" },
      { kind: "it", title: "fetchChanges rejects with a ConnectorError of kind 'rate_limited'" },
      { kind: "it", title: "fetchChanges rejects with a ConnectorError of kind 'transient'" },
      { kind: "it", title: "fetchChanges rejects with a ConnectorError of kind 'permanent'" },
    ]);
  });

  it("every generated it() callback actually delegates to (and makes real assertions inside) its matching checkXxx scenario function, not a no-op stub", async () => {
    const captured = await captureConformanceSuiteRegistration(brokenFixtures);
    const its = captured.filter(
      (entry): entry is Extract<CapturedRegistration, { kind: "it" }> => entry.kind === "it",
    );

    // 6 top-level scenario its + 1 per error kind (4) = 10.
    expect(its).toHaveLength(10);

    for (const entry of its) {
      const isSkipGuard = entry.title.startsWith("suppresses the whole-source delete phase");

      // Deliberately NOT wrapped in its own `expect(...)` here — invoking
      // `entry.run()` inside an `expect(...).resolves`/`.rejects` chain
      // would itself register an assertion and inflate the "after" count
      // below regardless of whether the callback's OWN body did anything,
      // defeating the point of measuring its internal assertion count (this
      // is exactly what let a gutted-to-`{}` skip-guard callback survive on
      // the first pass: it never rejects either way, so only the assertion
      // count can tell the two apart).
      const before = expect.getState().assertionCalls;
      let outcome: "resolved" | "rejected" = "resolved";
      try {
        await entry.run();
      } catch {
        outcome = "rejected";
      }
      const after = expect.getState().assertionCalls;

      if (isSkipGuard) {
        // Fixture-independent: a correctly-wired, correctly-implemented
        // guard always passes here.
        expect(outcome).toBe("resolved");
      } else {
        // Every other fixture above is deliberately broken — a real
        // delegation to the matching checkXxx function MUST reject.
        expect(outcome).toBe("rejected");
      }

      // A no-op stub callback would satisfy the branch above trivially
      // (resolving cleanly, or "rejecting" never happens either way) without
      // this: proves the callback body actually ran its underlying
      // checkXxx's assertions rather than being gutted to an empty block.
      expect(after).toBeGreaterThan(before);
    }
  });
});

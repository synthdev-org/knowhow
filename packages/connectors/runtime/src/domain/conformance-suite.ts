// The reusable conformance-suite half of the freeze-#3 handoff artifact
// (docs/plans/plan-phase-3.md "The fake-connector contract harness";
// spec-connectors.md "Deletion correctness" + SPI section). Given any
// `Connector` implementation (typically a `FakeConnector` — `fake-connector.ts`
// — scripted with a plugin's own recorded fixtures translated into
// `SyncEvent`s, but the suite itself only depends on the `Connector`
// interface, never on `FakeConnector` concretely), runs the four normative
// scenarios and asserts the documented properties. This is what every future
// connector plugin runs its fixtures through to prove SPI conformance
// (rule-testing.md's pyramid classifies this as UNIT-level — see this
// module's doc comment continuation below — distinct from a per-connector
// *integration* contract test against the real source API).
//
// PYRAMID NOTE: this suite drives its own minimal paging-loop replay
// (`drainAllPages` below) rather than depending on `connectors/runtime/app`'s
// real `SyncContainer` use case (a later, separate stage). That is
// deliberate, not an oversight: this domain-only slice must be self-contained
// and freeze-#3's handoff artifact must be usable by connector plugins
// before the app-layer kernel exists. `SyncContainer`'s own unit tests (a
// later stage) independently exercise the SAME paging semantics against a
// `FakeConnector` script, but as their own test, not by calling this
// function — the two are deliberately decoupled so a bug in one doesn't
// mask a bug in the other.

import { describe, expect, it } from "vitest";

import type { ConnectorErrorKind } from "./connector-error.js";
import { type ContainerFetchOutcome, planSweepDeletes } from "./sweep-diff.js";
import type { Connector, FetchRequest, SyncEvent } from "./spi.js";

async function drainAllPages(
  connector: Connector,
  method: "fetchChanges" | "fetchAll",
  request: FetchRequest,
): Promise<{ events: SyncEvent[]; cursors: string[] }> {
  const events: SyncEvent[] = [];
  const cursors: string[] = [];
  let cursor = request.cursor;
  let hasMore = true;
  let pagesSeen = 0;

  while (hasMore) {
    pagesSeen += 1;
    if (pagesSeen > 1_000) {
      throw new Error(
        `conformance suite: ${method} paging loop exceeded 1000 pages without hasMore:false — ` +
          "likely a broken cursor chain (the connector may be ignoring the request cursor)",
      );
    }
    const response = await connector[method]({ ...request, cursor });
    events.push(...response.events);
    cursors.push(response.cursor);
    cursor = response.cursor;
    hasMore = response.hasMore;
  }

  return { events, cursors };
}

// -- Scenario 1: paging ------------------------------------------------------

export interface ConformancePagingFixture {
  /** Fresh `Connector` instance for this scenario; called once. */
  makeConnector(): Connector;
  /** `cursor` should be `null` — a from-scratch first sync. */
  request: FetchRequest;
  expectedPageCount: number;
  expectedTotalEvents: number;
}

// -- Scenario 2: cursor-resume ------------------------------------------------

export interface ConformanceCursorResumeFixture {
  /** Called once per scenario assertion, each time returning a FRESH
   *  `Connector` instance (so per-instance mutable state, if any, can never
   *  leak between the "from scratch" and "resumed" runs). */
  makeConnector(): Connector;
  /** `cursor: null` — the from-scratch baseline this scenario compares against. */
  freshRequest: FetchRequest;
  /** A cursor value that occurs partway through the from-scratch paging
   *  chain (e.g. the first page's returned cursor) — simulates a cursor
   *  persisted by an earlier, partial sync. */
  resumeRequest: FetchRequest;
}

// -- Scenario 3: deletion-sweep -----------------------------------------------

export interface ConformanceDeletionSweepFixture {
  /** A connector whose `fetchChanges` emits a mix of `upsert`/`delete`
   *  events — exercises delta deletion mapping. */
  makeDeltaConnector(): Connector;
  deltaRequest: FetchRequest;
  expectedDeletedSourceIds: string[];

  /** One entry per container contributing to the whole-source sweep's
   *  `fetchAll` union. A container fixture may itself script a thrown
   *  `ConnectorError` to exercise the incomplete-live-set skip guard with a
   *  REAL erroring container, not just the guard's pure-function unit test. */
  liveContainers: Array<{ makeConnector(): Connector; request: FetchRequest }>;
  indexedSourceIds: string[];
  expectedSweepDeletes: string[];
}

// -- Scenario 4: error kinds --------------------------------------------------

export interface ConformanceErrorKindFixture {
  kind: ConnectorErrorKind;
  makeConnector(): Connector;
  request: FetchRequest;
  expectedRetryAfterSeconds?: number;
}

export interface ConformanceSuiteFixtures {
  /** Names the generated `describe` block — typically the connector's
   *  source name (`"confluence"`) or `"FakeConnector smoke test"` for this
   *  module's own self-test. */
  label: string;
  paging: ConformancePagingFixture;
  cursorResume: ConformanceCursorResumeFixture;
  deletionSweep: ConformanceDeletionSweepFixture;
  /** Normatively should cover all four `ConnectorErrorKind` values — the
   *  suite itself doesn't enforce completeness (a connector may legitimately
   *  be unable to provoke every kind from a real source), but omitting one
   *  is a gap worth noticing in review. */
  errorKinds: ConformanceErrorKindFixture[];
}

// ---------------------------------------------------------------------------
// The individual scenario checks, exported as plain async functions
// (throwing/rejecting via vitest's `expect` on failure) rather than only as
// anonymous callbacks buried inside `it(...)`. This is deliberate: it is
// what lets this harness "prove itself trustworthy" (this phase's brief) —
// a meta-test can call these directly against a deliberately-broken
// connector and assert the promise REJECTS, something impossible if the
// assertions only existed inside vitest's own `it()` registration.
// `runConnectorConformanceSuite` below is a thin `describe`/`it` wrapper
// around exactly these functions — the real behavior lives here.
// ---------------------------------------------------------------------------

export async function checkPagingScenario(fixture: ConformancePagingFixture): Promise<void> {
  const connector = fixture.makeConnector();
  const { events, cursors } = await drainAllPages(connector, "fetchChanges", fixture.request);

  expect(cursors).toHaveLength(fixture.expectedPageCount);
  expect(events).toHaveLength(fixture.expectedTotalEvents);
}

/** Property 1 of "cursor-resume": a sync resumed from a persisted cursor
 *  reaches the SAME terminal cursor as running the whole thing from
 *  scratch. */
export async function checkCursorResumeReachesSameTerminalState(
  fixture: ConformanceCursorResumeFixture,
): Promise<void> {
  const fromScratch = await drainAllPages(fixture.makeConnector(), "fetchChanges", fixture.freshRequest);
  const fromResume = await drainAllPages(fixture.makeConnector(), "fetchChanges", fixture.resumeRequest);

  expect(fromResume.cursors.at(-1)).toBe(fromScratch.cursors.at(-1));
}

/** Property 2 of "cursor-resume": `cursor: null` re-syncs from scratch and
 *  is idempotent — running it twice (on two independent fresh instances)
 *  produces the identical page/event sequence. */
export async function checkCursorNullResyncIsIdempotent(fixture: ConformanceCursorResumeFixture): Promise<void> {
  const first = await drainAllPages(fixture.makeConnector(), "fetchChanges", fixture.freshRequest);
  const second = await drainAllPages(fixture.makeConnector(), "fetchChanges", fixture.freshRequest);

  expect(second.cursors).toEqual(first.cursors);
  expect(second.events).toEqual(first.events);
}

/** Delta `delete` `SyncEvent`s map to the expected sourceIds. */
export async function checkDeltaDeletionMapping(fixture: ConformanceDeletionSweepFixture): Promise<void> {
  const { events } = await drainAllPages(fixture.makeDeltaConnector(), "fetchChanges", fixture.deltaRequest);
  const deletedSourceIds = events
    .filter((event): event is Extract<SyncEvent, { type: "delete" }> => event.type === "delete")
    .map((event) => event.sourceId);

  expect([...deletedSourceIds].sort((a, b) => a.localeCompare(b))).toEqual(
    [...fixture.expectedDeletedSourceIds].sort((a, b) => a.localeCompare(b)),
  );
}

/** The whole-source `fetchAll` union, diffed against the indexed set, issues
 *  exactly the expected deletes (every contributing container is
 *  well-behaved in this fixture — the incomplete-live-set guard itself is
 *  covered separately, as a pure-function check with no I/O). */
export async function checkWholeSourceSweepDiff(fixture: ConformanceDeletionSweepFixture): Promise<void> {
  const liveSourceIds: string[] = [];
  const outcomes: ContainerFetchOutcome[] = [];

  for (const container of fixture.liveContainers) {
    try {
      const { events } = await drainAllPages(container.makeConnector(), "fetchAll", container.request);
      for (const event of events) {
        if (event.type === "upsert") {
          liveSourceIds.push(event.document.sourceId);
        }
      }
      outcomes.push("ok");
    } catch {
      outcomes.push("errored");
    }
  }

  const plan = planSweepDeletes(liveSourceIds, fixture.indexedSourceIds, outcomes);

  expect(plan.skipped).toBe(false);
  expect([...plan.toDelete].sort((a, b) => a.localeCompare(b))).toEqual(
    [...fixture.expectedSweepDeletes].sort((a, b) => a.localeCompare(b)),
  );
}

/** The incomplete-live-set skip guard suppresses ALL deletes when any
 *  contributor is non-ok. Not fixture-driven (no connector I/O) — exercises
 *  `planSweepDeletes` directly, so it holds regardless of which connector
 *  the suite is run against. */
export function checkIncompleteLiveSetSkipGuard(): void {
  const healthy = planSweepDeletes(["a"], ["a", "b"], ["ok"]);
  expect(healthy.skipped).toBe(false);
  // Also assert the healthy-path DELETE PLAN itself (not just `skipped`) —
  // otherwise this scenario's own liveSourceIds/indexedSourceIds fixture
  // values are never actually checked against `diffSweepDeletes`'s output,
  // which is the whole point of "not-skipped" (compare to the two guarded
  // calls below, which correctly assert `.toDelete` too).
  expect(healthy.toDelete).toEqual(["b"]);

  const withAFailure = planSweepDeletes(["a"], ["a", "b"], ["ok", "errored"]);
  expect(withAFailure.skipped).toBe(true);
  expect(withAFailure.toDelete).toEqual([]);

  const withAQuarantine = planSweepDeletes(["a"], ["a", "b"], ["ok", "quarantined"]);
  expect(withAQuarantine.skipped).toBe(true);
  expect(withAQuarantine.toDelete).toEqual([]);
}

/** `fetchChanges` rejects with a `ConnectorError` of the expected `kind`
 *  (and `retryAfterSeconds`, when the fixture expects one). */
export async function checkErrorKindScenario(fixture: ConformanceErrorKindFixture): Promise<void> {
  const connector = fixture.makeConnector();

  await expect(connector.fetchChanges(fixture.request)).rejects.toMatchObject({
    name: "ConnectorError",
    kind: fixture.kind,
    ...(fixture.expectedRetryAfterSeconds !== undefined ? { retryAfterSeconds: fixture.expectedRetryAfterSeconds } : {}),
  });
}

/**
 * Registers a `describe` block (via vitest's global `describe`/`it`) running
 * all four normative SPI conformance scenarios against `fixtures`. Call this
 * from inside a `*.test.ts` file — it does not run standalone.
 */
export function runConnectorConformanceSuite(fixtures: ConformanceSuiteFixtures): void {
  describe(`Connector SPI conformance: ${fixtures.label}`, () => {
    it("pages through fetchChanges until hasMore is false, feeding page-N's cursor into page N+1", async () => {
      await checkPagingScenario(fixtures.paging);
    });

    it("resumes from a persisted cursor and reaches the same terminal state as a from-scratch sync", async () => {
      await checkCursorResumeReachesSameTerminalState(fixtures.cursorResume);
    });

    it("re-syncing from cursor:null is idempotent — reaches the identical terminal state every time", async () => {
      await checkCursorNullResyncIsIdempotent(fixtures.cursorResume);
    });

    it("maps delta delete events to the expected sourceIds", async () => {
      await checkDeltaDeletionMapping(fixtures.deletionSweep);
    });

    it("sweep-diffs the whole-source unioned live set against the indexed set", async () => {
      await checkWholeSourceSweepDiff(fixtures.deletionSweep);
    });

    it("suppresses the whole-source delete phase (incomplete-live-set skip guard) when any contributor is non-ok", () => {
      checkIncompleteLiveSetSkipGuard();
    });

    describe("error kinds", () => {
      for (const errorFixture of fixtures.errorKinds) {
        it(`fetchChanges rejects with a ConnectorError of kind '${errorFixture.kind}'`, async () => {
          await checkErrorKindScenario(errorFixture);
        });
      }
    });
  });
}

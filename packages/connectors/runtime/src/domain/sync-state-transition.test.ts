// Unit tests for nextSyncState (sync-state-transition.ts) — the single
// sync-state transition every SyncContainer persistence site routes through.
// Covers each event of the discriminated union, the progress-aware failure
// counting, the mode-dependent cursor decision on a connector error, and the
// quarantined => nextAttemptAt === null invariant enforcement.

import { describe, expect, it } from "vitest";

import {
  RETRY_BACKOFF_BASE_MS,
  TRANSIENT_FAILURE_QUARANTINE_CEILING,
} from "./retry-policy.js";
import type { SyncState } from "./sync-state.js";
import { nextSyncState, resetQuarantine, type SyncRunContext } from "./sync-state-transition.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONNECTOR_INSTANCE = "acme-confluence";
const CONTAINER_KEY = "ARCH";
const NOW = new Date("2026-07-24T00:00:00.000Z");

function makeContext(overrides?: Partial<SyncRunContext>): SyncRunContext {
  return {
    tenantId: TENANT_ID,
    connectorInstance: CONNECTOR_INSTANCE,
    containerKey: CONTAINER_KEY,
    mode: "incremental",
    cadence: "fetch",
    runCursor: null,
    madeProgress: false,
    documentsDelivered: 0,
    documentsFailed: 0,
    now: NOW,
    // 0.5 -> computeNextAttemptDelayMs's "no jitter" midpoint.
    randomFraction: () => 0.5,
    ...overrides,
  };
}

function makePriorState(overrides?: Partial<SyncState>): SyncState {
  return {
    tenantId: TENANT_ID,
    connectorInstance: CONNECTOR_INSTANCE,
    containerKey: CONTAINER_KEY,
    cursor: null,
    lastIncrementalAt: null,
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    consecutiveReschedules: 0,
    consecutiveErrorRuns: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastErrorOrigin: null,
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("nextSyncState — page-success", () => {
  it("persists the page cursor and clears any pending backoff on a NON-terminal page, carrying the prior counters forward", () => {
    const prior = makePriorState({
      cursor: "old",
      consecutiveFailures: 3,
      consecutiveReschedules: 2,
      nextAttemptAt: "2026-07-24T00:05:00.000Z",
    });

    const { write } = nextSyncState(prior, makeContext(), {
      type: "page-success",
      pageCursor: "page-1",
      isTerminalPage: false,
      lastDocumentError: null,
    });

    expect(write.cursor).toBe("page-1");
    expect(write.nextAttemptAt).toBeNull(); // mid-paging progress clears backoff
    expect(write.consecutiveFailures).toBe(3); // counters only reset on the terminal page
    expect(write.consecutiveReschedules).toBe(2);
    expect(write.lastIncrementalAt).toBeNull(); // only the terminal page stamps the cadence clock
    expect(write.lastSweepAt).toBeNull();
  });

  describe("cursor persistence by mode", () => {
    const page = (pageCursor: string, isTerminalPage: boolean) =>
      ({ type: "page-success", pageCursor, isTerminalPage, lastDocumentError: null }) as const;

    it("full mode, first sync: a NON-terminal page persists null, never the mid-enumeration cursor", () => {
      const { write } = nextSyncState(null, makeContext({ mode: "full", runCursor: "off:1" }), page("off:1", false));
      expect(write.cursor).toBeNull();
    });

    it("full mode, sweep on an established container: a NON-terminal page keeps the prior watermark", () => {
      const prior = makePriorState({ cursor: "wm:3" });
      const { write } = nextSyncState(prior, makeContext({ mode: "full", cadence: "sweep", runCursor: "off:2" }), page("off:2", false));
      expect(write.cursor).toBe("wm:3");
    });

    it("full mode: the TERMINAL page persists the new cursor as the watermark", () => {
      const prior = makePriorState({ cursor: "wm:3" });
      const { write } = nextSyncState(prior, makeContext({ mode: "full", cadence: "sweep" }), page("wm:9", true));
      expect(write.cursor).toBe("wm:9");
    });

    it("incremental mode: a NON-terminal page still persists the page cursor so a crash resumes", () => {
      const prior = makePriorState({ cursor: "wm:3" });
      const { write } = nextSyncState(prior, makeContext({ mode: "incremental" }), page("wm:4", false));
      expect(write.cursor).toBe("wm:4");
    });
  });

  it("resets both counters and stamps lastIncrementalAt (fetch cadence) on the terminal page", () => {
    const prior = makePriorState({ consecutiveFailures: 3, consecutiveReschedules: 2, lastSweepAt: "2026-01-02T00:00:00.000Z" });

    const { write } = nextSyncState(prior, makeContext({ cadence: "fetch" }), {
      type: "page-success",
      pageCursor: "final",
      isTerminalPage: true,
      lastDocumentError: null,
    });

    expect(write.consecutiveFailures).toBe(0);
    expect(write.consecutiveReschedules).toBe(0);
    expect(write.lastIncrementalAt).toBe(NOW.toISOString());
    expect(write.lastSweepAt).toBe("2026-01-02T00:00:00.000Z"); // the OTHER cadence's clock is untouched
  });

  it("stamps lastSweepAt instead of lastIncrementalAt on the terminal page of a sweep-cadence run", () => {
    const { write } = nextSyncState(null, makeContext({ cadence: "sweep", mode: "full" }), {
      type: "page-success",
      pageCursor: "final",
      isTerminalPage: true,
      lastDocumentError: null,
    });

    expect(write.lastSweepAt).toBe(NOW.toISOString());
    expect(write.lastIncrementalAt).toBeNull();
  });

  it("never un-quarantines on success — the prior quarantined flag carries through", () => {
    const prior = makePriorState({ quarantined: true });

    const { write } = nextSyncState(prior, makeContext(), {
      type: "page-success",
      pageCursor: "c1",
      isTerminalPage: true,
      lastDocumentError: null,
    });

    expect(write.quarantined).toBe(true);
    expect(write.nextAttemptAt).toBeNull();
  });

  it("surfaces a per-document failure via lastError without failing the page", () => {
    const { write } = nextSyncState(null, makeContext(), {
      type: "page-success",
      pageCursor: "c1",
      isTerminalPage: true,
      lastDocumentError: "malformed document",
    });

    expect(write.lastError).toBe("malformed document");
  });
});

describe("nextSyncState — last-run counts and error origin", () => {
  const ctx = () => makeContext({ documentsDelivered: 7, documentsFailed: 2 });

  it("a page-success with a document error records the counts and origin 'documents'", () => {
    const { write } = nextSyncState(null, ctx(), { type: "page-success", pageCursor: "c", isTerminalPage: true, lastDocumentError: "doc-1: boom" });
    expect(write).toMatchObject({ lastRunDocumentsDelivered: 7, lastRunDocumentsFailed: 2, lastErrorOrigin: "documents" });
  });

  it("a clean page-success clears the origin", () => {
    const { write } = nextSyncState(makePriorState({ lastError: "x", lastErrorOrigin: "run" }), ctx(), { type: "page-success", pageCursor: "c", isTerminalPage: true, lastDocumentError: null });
    expect(write.lastErrorOrigin).toBeNull();
  });

  it("a connector-error records the counts so far and origin 'run'", () => {
    const { write } = nextSyncState(null, ctx(), { type: "connector-error", errorKind: "transient", errorMessage: "down" });
    expect(write).toMatchObject({ lastRunDocumentsDelivered: 7, lastRunDocumentsFailed: 2, lastErrorOrigin: "run" });
  });

  it("backfill-budget-exhausted carries the prior counts and origin forward", () => {
    const prior = makePriorState({ lastRunDocumentsDelivered: 4, lastRunDocumentsFailed: 1, lastErrorOrigin: "documents" });
    const { write } = nextSyncState(prior, ctx(), { type: "backfill-budget-exhausted", message: "budget" });
    expect(write).toMatchObject({ lastRunDocumentsDelivered: 4, lastRunDocumentsFailed: 1, lastErrorOrigin: "documents" });
  });
});

describe("nextSyncState — connector-error", () => {
  it("increments failure/reschedule counters from the prior state when the run made NO progress", () => {
    const prior = makePriorState({ consecutiveFailures: 2, consecutiveReschedules: 2 });

    const { write, retryAction } = nextSyncState(prior, makeContext({ madeProgress: false }), {
      type: "connector-error",
      errorKind: "transient",
      errorMessage: "boom",
    });

    expect(retryAction).toBe("retry");
    expect(write.consecutiveFailures).toBe(3);
    expect(write.consecutiveReschedules).toBe(3);
    expect(write.lastError).toBe("boom");
  });

  it("restarts the failure/reschedule streaks from zero when the run delivered progress before failing — a progressing container is healthy, not stuck", () => {
    const prior = makePriorState({
      cursor: "c0",
      consecutiveFailures: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
      consecutiveReschedules: 8,
    });

    const { write, retryAction } = nextSyncState(
      prior,
      makeContext({ madeProgress: true, runCursor: "c5" }),
      { type: "connector-error", errorKind: "transient", errorMessage: "boom after progress" },
    );

    // One more no-progress failure would have quarantined; progress resets
    // the streak so this counts as the FIRST failure of a new streak.
    expect(retryAction).toBe("retry");
    expect(write.quarantined).toBe(false);
    expect(write.consecutiveFailures).toBe(1);
    expect(write.consecutiveReschedules).toBe(1);
    // ... and the backoff delay restarts from the base, not near the cap.
    expect(write.nextAttemptAt).toBe(new Date(NOW.getTime() + RETRY_BACKOFF_BASE_MS).toISOString());
  });

  it("quarantines with a null nextAttemptAt when a no-progress transient failure reaches the ceiling", () => {
    const prior = makePriorState({ consecutiveFailures: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1 });

    const { write, retryAction } = nextSyncState(prior, makeContext({ madeProgress: false }), {
      type: "connector-error",
      errorKind: "transient",
      errorMessage: "still failing",
    });

    expect(retryAction).toBe("quarantine");
    expect(write.quarantined).toBe(true);
    expect(write.nextAttemptAt).toBeNull(); // the invariant, by construction
    expect(write.consecutiveFailures).toBe(TRANSIENT_FAILURE_QUARANTINE_CEILING);
  });

  it("honors a rate_limited Retry-After hint without moving consecutiveFailures OR the backoff exponent", () => {
    const prior = makePriorState({ consecutiveFailures: 2, consecutiveReschedules: 4 });

    const { write, retryAction } = nextSyncState(prior, makeContext({ randomFraction: () => 0 }), {
      type: "connector-error",
      errorKind: "rate_limited",
      errorMessage: "slow down",
      retryAfterSeconds: 30,
    });

    expect(retryAction).toBe("reschedule");
    expect(write.consecutiveFailures).toBe(2);
    // A hinted reschedule must not inflate the exponential-backoff exponent
    // (retry-policy.ts — Finding: hint streaks poisoning later backoff).
    expect(write.consecutiveReschedules).toBe(4);
    // randomFraction 0 -> extend-only jitter multiplier exactly 1.0 -> the hint verbatim.
    expect(write.nextAttemptAt).toBe(new Date(NOW.getTime() + 30_000).toISOString());
  });

  describe("cursor survival (which cursor the failure persists)", () => {
    it("mode 'incremental': keeps the local run cursor — already-persisted page progress is never rolled back", () => {
      const prior = makePriorState({ cursor: "watermark" });

      const { write } = nextSyncState(
        prior,
        makeContext({ mode: "incremental", runCursor: "page-2-cursor", madeProgress: true }),
        { type: "connector-error", errorKind: "transient", errorMessage: "boom" },
      );

      expect(write.cursor).toBe("page-2-cursor");
    });

    it("mode 'full' with a prior incremental watermark: RESTORES the watermark — a mid-enumeration cursor must not clobber it", () => {
      const prior = makePriorState({ cursor: "watermark" });

      const { write } = nextSyncState(
        prior,
        makeContext({ mode: "full", cadence: "sweep", runCursor: "full-offset-200", madeProgress: true }),
        { type: "connector-error", errorKind: "transient", errorMessage: "boom mid-sweep" },
      );

      // The interrupted sweep loses nothing (full mode always restarts from
      // a null cursor), but the container's incremental watermark survives,
      // so the next fetch-cadence run stays a cheap incremental diff instead
      // of a near-total re-enumeration.
      expect(write.cursor).toBe("watermark");
    });

    it("mode 'full' error before any page: restores the prior watermark rather than persisting the initial null", () => {
      const prior = makePriorState({ cursor: "watermark" });

      const { write } = nextSyncState(
        prior,
        makeContext({ mode: "full", cadence: "sweep", runCursor: null, madeProgress: false }),
        { type: "connector-error", errorKind: "transient", errorMessage: "boom on first page" },
      );

      expect(write.cursor).toBe("watermark");
    });

    it("mode 'full' first sync (no prior cursor): persists null, NOT the mid-enumeration run cursor — SyncContainer always restarts full mode from null, so keeping the run cursor would only corrupt RunDueSyncs's isFirstSync check", () => {
      const { write } = nextSyncState(
        null,
        makeContext({ mode: "full", runCursor: "full-offset-100", madeProgress: true }),
        { type: "connector-error", errorKind: "transient", errorMessage: "boom" },
      );

      expect(write.cursor).toBeNull();
    });
  });
});

describe("nextSyncState — backfill-budget-exhausted", () => {
  it("keeps a real earlier error instead of replacing it with the throttle message", () => {
    const prior = makePriorState({ lastError: "credentials revoked" });

    const { write } = nextSyncState(prior, makeContext({ mode: "full" }), {
      type: "backfill-budget-exhausted",
      message: "budget exhausted",
    });

    expect(write.lastError).toBe("credentials revoked");
  });

  it("carries every health/backoff field forward unchanged, and for mode 'incremental' records the run cursor", () => {
    const prior = makePriorState({
      cursor: "old",
      lastIncrementalAt: "2026-01-01T00:00:00.000Z",
      lastSweepAt: "2026-01-02T00:00:00.000Z",
      consecutiveFailures: 4,
      consecutiveReschedules: 2,
      nextAttemptAt: "2026-01-03T00:00:00.000Z",
    });

    const { write, retryAction } = nextSyncState(
      prior,
      makeContext({ mode: "incremental", runCursor: "page-2" }),
      { type: "backfill-budget-exhausted", message: "budget exhausted" },
    );

    expect(retryAction).toBeUndefined();
    expect(write.cursor).toBe("page-2");
    // Throttling is pacing, not a failure: it must not surface as "Recent error".
    expect(write.lastError).toBeNull();
    expect(write.lastIncrementalAt).toBe("2026-01-01T00:00:00.000Z");
    expect(write.lastSweepAt).toBe("2026-01-02T00:00:00.000Z");
    expect(write.consecutiveFailures).toBe(4);
    expect(write.consecutiveReschedules).toBe(2);
    expect(write.quarantined).toBe(false);
    expect(write.nextAttemptAt).toBe("2026-01-03T00:00:00.000Z");
  });

  it("mode 'full' (a sweep's healing pass on an established container) restores the prior incremental watermark instead of clobbering it with the mid-enumeration run cursor", () => {
    const prior = makePriorState({ cursor: "watermark" });

    const { write } = nextSyncState(
      prior,
      makeContext({ mode: "full", cadence: "sweep", runCursor: "full-offset-200" }),
      { type: "backfill-budget-exhausted", message: "budget exhausted" },
    );

    expect(write.cursor).toBe("watermark");
  });

  it("defaults every carried field for a first-ever attempt (no prior row)", () => {
    const { write } = nextSyncState(null, makeContext({ mode: "full" }), {
      type: "backfill-budget-exhausted",
      message: "budget exhausted",
    });

    expect(write.cursor).toBeNull();
    expect(write.lastIncrementalAt).toBeNull();
    expect(write.lastSweepAt).toBeNull();
    expect(write.consecutiveFailures).toBe(0);
    expect(write.consecutiveReschedules).toBe(0);
    expect(write.quarantined).toBe(false);
    expect(write.nextAttemptAt).toBeNull();
  });
});

describe("nextSyncState — quarantined => nextAttemptAt === null invariant", () => {
  it("nulls a carried-forward nextAttemptAt when the prior row was quarantined — the invariant is enforced by construction, even against a prior row that violated it", () => {
    // A prior row pairing quarantined:true with a non-null nextAttemptAt is
    // a state the retry-policy write path never produces (sync-state.ts's
    // invariant doc) — synthesized here to prove the transition REPAIRS the
    // pairing rather than propagating the violation.
    const violatingPrior = makePriorState({
      quarantined: true,
      nextAttemptAt: "2026-01-03T00:00:00.000Z",
    });

    const { write } = nextSyncState(violatingPrior, makeContext({ mode: "full" }), {
      type: "backfill-budget-exhausted",
      message: "budget exhausted",
    });

    expect(write.quarantined).toBe(true);
    expect(write.nextAttemptAt).toBeNull();
  });

  it("holds across every event type that can persist quarantined:true", () => {
    const quarantinedPrior = makePriorState({ quarantined: true, nextAttemptAt: "2026-01-03T00:00:00.000Z" });

    const success = nextSyncState(quarantinedPrior, makeContext(), {
      type: "page-success",
      pageCursor: "c1",
      isTerminalPage: false,
      lastDocumentError: null,
    });
    expect(success.write.quarantined).toBe(true);
    expect(success.write.nextAttemptAt).toBeNull();

    const authError = nextSyncState(makePriorState(), makeContext(), {
      type: "connector-error",
      errorKind: "auth",
      errorMessage: "credentials revoked",
    });
    expect(authError.write.quarantined).toBe(true);
    expect(authError.write.nextAttemptAt).toBeNull();
  });
});

describe("resetQuarantine", () => {
  it("resets quarantined/consecutiveFailures/consecutiveErrorRuns and carries every other field forward verbatim", () => {
    const priorState = makePriorState({
      quarantined: true,
      nextAttemptAt: null,
      cursor: "c-42",
      lastIncrementalAt: "2026-07-01T00:00:00.000Z",
      lastSweepAt: "2026-07-02T00:00:00.000Z",
      lastError: "credentials revoked",
      consecutiveFailures: 5,
      consecutiveReschedules: 3,
      consecutiveErrorRuns: 5,
    });

    const write = resetQuarantine(priorState);

    expect(write).toEqual({
      tenantId: TENANT_ID,
      connectorInstance: CONNECTOR_INSTANCE,
      containerKey: CONTAINER_KEY,
      cursor: "c-42",
      lastIncrementalAt: "2026-07-01T00:00:00.000Z",
      lastSweepAt: "2026-07-02T00:00:00.000Z",
      lastError: "credentials revoked",
      consecutiveReschedules: 3,
      nextAttemptAt: null,
      consecutiveFailures: 0,
      consecutiveErrorRuns: 0,
      quarantined: false,
      lastRunDocumentsDelivered: 0,
      lastRunDocumentsFailed: 0,
      lastErrorOrigin: null,
    });
  });

  it("nulls nextAttemptAt explicitly even if a prior row somehow violated the invariant, rather than propagating a stale carried-forward value", () => {
    const violatingPrior = makePriorState({ quarantined: true, nextAttemptAt: "2026-01-03T00:00:00.000Z" });

    const write = resetQuarantine(violatingPrior);

    expect(write.quarantined).toBe(false);
    expect(write.nextAttemptAt).toBeNull();
  });
});

// The single sync-state transition (the "exactly one place ... that decides
// what the next row looks like" that `SyncStateStore.upsert`'s doc comment in
// sync-state.ts calls for). `SyncContainer`'s three RUN-driven persistence
// sites — the backfill-budget-exhausted reschedule, the ConnectorError
// retry-policy outcome, and the per-page success persist — route through
// `nextSyncState`'s `SyncStateEvent` union instead of hand-assembling full
// `SyncStateWrite` rows with comment-enforced carry-forward semantics. A
// fourth, non-run persistence site — `ClearConnectorQuarantine`'s
// operator-triggered reset — routes through this file's own `resetQuarantine`
// instead (below): not a `SyncStateEvent`, since it has no `SyncRunContext`
// to speak of, but still owned here rather than hand-assembled by the app
// layer. Pure, no I/O (architecture rule 2): every source of variance (`now`,
// `randomFraction`) is injected via the context, mirroring
// `computeNextAttemptDelayMs`'s own contract.
//
// Centralizing here is what makes the `quarantined => nextAttemptAt === null`
// invariant (documented as NOT type-enforced in `SyncState.nextAttemptAt`'s
// doc comment) enforceable at all: every write this module produces —
// including `resetQuarantine`'s — passes through one
// `enforceQuarantineInvariant` constructor, so no persistence site can pair
// `quarantined: true` with a scheduled retry, whether by carrying a stale
// prior `nextAttemptAt` forward or by computing a fresh one.

import type { ConnectorErrorKind } from "./connector-error.js";
import {
  computeNextAttemptDelayMs,
  decideOutcomeForError,
  decideOutcomeForSuccess,
  type RetryAction,
} from "./retry-policy.js";
import type { SyncState, SyncStateWrite } from "./sync-state.js";

/** Structurally identical to `app/types.ts`'s `SyncMode` — redeclared here
 *  because the domain must not import app-layer types (architecture rule 2,
 *  depend inward only); TypeScript's structural typing makes the app's value
 *  assignable directly. */
export type SyncRunMode = "incremental" | "full";

/** Structurally identical to `app/sync-container.ts`'s `SyncCadence` — same
 *  redeclaration rationale as `SyncRunMode` above. */
export type SyncRunCadence = "fetch" | "sweep";

/**
 * Everything about the in-flight run that the transition needs beyond the
 * event itself: row identity, which fetch method/cadence the run is using,
 * how far the run's own paging loop has advanced, and the injected
 * time/randomness sources (rule-testing rule 6 — deterministic in tests).
 */
export interface SyncRunContext {
  readonly tenantId: string;
  readonly connectorInstance: string;
  readonly containerKey: string;
  readonly mode: SyncRunMode;
  readonly cadence: SyncRunCadence;
  /** The paging loop's CURRENT local cursor: the last page cursor this run
   *  successfully delivered and persisted, or the run's starting cursor if
   *  no page has completed yet (`null` for `mode: 'full'`, the prior stored
   *  cursor for `mode: 'incremental'`). */
  readonly runCursor: string | null;
  /** `true` once at least one page has been fetched, delivered, AND had its
   *  cursor persisted this run — the cross-run progress signal. A run that
   *  demonstrably moved the container forward before failing is not the
   *  same health signal as one that couldn't fetch a single page (see the
   *  `connector-error` branch below). */
  readonly madeProgress: boolean;
  /** Documents delivered / failed so far in THIS run; persisted as the row's last-run counts. */
  readonly documentsDelivered: number;
  readonly documentsFailed: number;
  readonly now: Date;
  /** Same `[0, 1)` contract as `Math.random()` — feeds
   *  `computeNextAttemptDelayMs`'s jitter. */
  readonly randomFraction: () => number;
}

/** The three things that can end (or punctuate) a `SyncContainer` run, each
 *  of which must persist a full next-row decision. */
export type SyncStateEvent =
  | {
      /** The proactive backfill page budget denied the next `fetchAll` page.
       *  Scheduling noise, not a failure signal: every health/backoff field
       *  carries forward from the prior row unchanged. */
      readonly type: "backfill-budget-exhausted";
      readonly message: string;
    }
  | {
      /** The connector itself threw a typed `ConnectorError` — dispatch it
       *  through the domain retry policy (`decideOutcomeForError` +
       *  `computeNextAttemptDelayMs`) and persist the resulting quarantine/
       *  reschedule/retry state. */
      readonly type: "connector-error";
      readonly errorKind: ConnectorErrorKind;
      readonly errorMessage: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      /** One page was fetched and delivered. Non-terminal pages persist
       *  progress (cursor + cleared backoff); the terminal page additionally
       *  stamps the cadence clock and resets the failure counters
       *  (`decideOutcomeForSuccess`). */
      readonly type: "page-success";
      readonly pageCursor: string;
      readonly isTerminalPage: boolean;
      readonly lastDocumentError: string | null;
    };

export interface SyncStateTransition {
  readonly write: SyncStateWrite;
  /** Present only for `connector-error` events — the retry policy's action,
   *  which the caller maps to its own outcome status
   *  (`quarantined`/`rescheduled`/`retrying`). */
  readonly retryAction?: RetryAction;
}

/**
 * Decide the complete next `connector_sync_state` row for one run event.
 * See the module doc above for why this is the ONLY place allowed to
 * construct a `SyncStateWrite` on the runtime's scheduling paths.
 */
export function nextSyncState(
  priorState: SyncState | null,
  ctx: SyncRunContext,
  event: SyncStateEvent,
): SyncStateTransition {
  const identity = {
    tenantId: ctx.tenantId,
    connectorInstance: ctx.connectorInstance,
    containerKey: ctx.containerKey,
  };

  switch (event.type) {
    case "backfill-budget-exhausted": {
      // No new page was fetched this iteration, so the cursor carries
      // forward whatever this run already persisted (or the run's starting
      // cursor, if this is the very first page). Budget exhaustion is
      // scheduling noise, not a failure signal — like `rate_limited`, it
      // neither increments nor resets any counter, and any pending backoff
      // from a PRIOR ConnectorError carries forward unchanged.
      //
      // Cursor survival mirrors the `connector-error` branch below exactly
      // (same `survivingCursor` helper) — a `mode: 'full'` run (first sync
      // OR a whole-source sweep's healing pass) always restarts its local
      // cursor at `null` regardless of what gets persisted here
      // (`SyncContainer.execute`'s `let cursor = mode === "full" ? null :
      // ...`), so persisting `ctx.runCursor` for full mode would never
      // actually be read back to resume anything — it would only corrupt
      // `RunDueSyncs`'s `isFirstSync` check (a first-sync container would
      // wrongly look already-synced) and, for a sweep on an
      // already-established container, clobber the real incremental
      // watermark with a throwaway mid-enumeration offset.
      return {
        write: enforceQuarantineInvariant({
          ...identity,
          cursor: survivingCursor(priorState, ctx),
          lastIncrementalAt: priorState?.lastIncrementalAt ?? null,
          lastSweepAt: priorState?.lastSweepAt ?? null,
          // Not recorded as an error: deriveConnectorStatus treats any lastError as "Recent error".
          lastError: priorState?.lastError ?? null,
          consecutiveFailures: priorState?.consecutiveFailures ?? 0,
          consecutiveReschedules: priorState?.consecutiveReschedules ?? 0,
          consecutiveErrorRuns: priorState?.consecutiveErrorRuns ?? 0,
          quarantined: priorState?.quarantined ?? false,
          nextAttemptAt: priorState?.nextAttemptAt ?? null,
          lastRunDocumentsDelivered: priorState?.lastRunDocumentsDelivered ?? 0,
          lastRunDocumentsFailed: priorState?.lastRunDocumentsFailed ?? 0,
          lastErrorOrigin: priorState?.lastErrorOrigin ?? null,
        }),
      };
    }

    case "connector-error": {
      // Progress-aware failure counting: a run that delivered page(s) and
      // durably advanced the cursor before failing has demonstrated the
      // container is fundamentally reachable and progressing — so its
      // failure/reschedule streaks restart from zero here (as if the
      // mid-run progress were the "successful sync" spec-connectors.md #5
      // resets on), and this error counts as the FIRST of a new streak.
      // Without this, an incremental container with a large/growing backlog
      // that advances its cursor every run but errors before the terminal
      // page would still escalate to max backoff and hit the
      // TRANSIENT_FAILURE_QUARANTINE_CEILING — quarantining (terminal,
      // operator-only) a container that is demonstrably healthy. Only runs
      // that fail without fetching a single page keep accumulating toward
      // quarantine. (Refines spec-connectors.md #5's per-sync counting,
      // which never addresses partial progress; the ceiling's stated intent
      // — "a container that never recovers stops consuming schedule
      // slots" — only describes genuinely stuck containers.)
      const consecutiveFailuresBefore = ctx.madeProgress
        ? 0
        : (priorState?.consecutiveFailures ?? 0);
      const consecutiveReschedulesBefore = ctx.madeProgress
        ? 0
        : (priorState?.consecutiveReschedules ?? 0);
      // Deliberately NOT progress-aware, unlike the two counters above — see
      // SyncState.consecutiveErrorRuns's doc comment: this is what catches
      // a container that makes partial progress and then fails on every
      // single run, which the progress-reset counters alone can never
      // distinguish from a healthy one.
      const consecutiveErrorRunsBefore = priorState?.consecutiveErrorRuns ?? 0;

      const outcome = decideOutcomeForError(
        event.errorKind,
        {
          consecutiveFailuresBefore,
          consecutiveReschedulesBefore,
          consecutiveErrorRunsBefore,
        },
        event.retryAfterSeconds,
      );
      const delayMs = computeNextAttemptDelayMs(
        outcome.action,
        outcome.consecutiveReschedules,
        outcome.retryAfterSeconds,
        ctx.randomFraction,
      );
      const nextAttemptAt =
        delayMs === null
          ? null
          : new Date(ctx.now.getTime() + delayMs).toISOString();

      // Which cursor survives the failure depends on the mode — see
      // `survivingCursor`'s doc comment for the full reasoning.
      const cursor = survivingCursor(priorState, ctx);

      return {
        write: enforceQuarantineInvariant({
          ...identity,
          cursor,
          lastIncrementalAt: priorState?.lastIncrementalAt ?? null,
          lastSweepAt: priorState?.lastSweepAt ?? null,
          lastError: event.errorMessage,
          consecutiveFailures: outcome.consecutiveFailures,
          consecutiveReschedules: outcome.consecutiveReschedules,
          consecutiveErrorRuns: outcome.consecutiveErrorRuns,
          quarantined: outcome.quarantined,
          nextAttemptAt,
          lastRunDocumentsDelivered: ctx.documentsDelivered,
          lastRunDocumentsFailed: ctx.documentsFailed,
          lastErrorOrigin: "run",
        }),
        retryAction: outcome.action,
      };
    }

    case "page-success": {
      const nowIso = ctx.now.toISOString();
      const successOutcome = event.isTerminalPage
        ? decideOutcomeForSuccess()
        : null;

      return {
        write: enforceQuarantineInvariant({
          ...identity,
          // A full-mode run's mid-enumeration cursor is never persisted
          // (see `survivingCursor`); only its terminal page's cursor is the
          // new watermark. Incremental pages persist so a crash resumes.
          cursor:
            ctx.mode === "full" && !event.isTerminalPage
              ? survivingCursor(priorState, ctx)
              : event.pageCursor,
          // Only the terminal page stamps the run's own cadence clock —
          // and only that cadence's field (see `SyncCadence`'s doc comment
          // in sync-container.ts for why the two clocks must never be
          // conflated).
          lastIncrementalAt:
            ctx.cadence === "fetch" && event.isTerminalPage
              ? nowIso
              : (priorState?.lastIncrementalAt ?? null),
          lastSweepAt:
            ctx.cadence === "sweep" && event.isTerminalPage
              ? nowIso
              : (priorState?.lastSweepAt ?? null),
          lastError: event.lastDocumentError,
          // Counters reset only on the TERMINAL page (decideOutcomeForSuccess);
          // non-terminal pages carry the pre-run values forward. Mid-run
          // progress still counts toward health — but through the
          // `connector-error` branch's `madeProgress` reset above, not by
          // zeroing counters page-by-page here.
          consecutiveFailures:
            successOutcome?.consecutiveFailures ??
            priorState?.consecutiveFailures ??
            0,
          consecutiveReschedules:
            successOutcome?.consecutiveReschedules ??
            priorState?.consecutiveReschedules ??
            0,
          consecutiveErrorRuns:
            successOutcome?.consecutiveErrorRuns ??
            priorState?.consecutiveErrorRuns ??
            0,
          // A successful sync never un-quarantines (decideOutcomeForSuccess
          // is deliberately silent on this field) — carry the prior value
          // through unchanged.
          quarantined: priorState?.quarantined ?? false,
          // A successful page always clears any pending backoff — even a
          // non-terminal page (mid-paging progress is itself evidence the
          // container is healthy again), not just the terminal one.
          nextAttemptAt: null,
          lastRunDocumentsDelivered: ctx.documentsDelivered,
          lastRunDocumentsFailed: ctx.documentsFailed,
          lastErrorOrigin: event.lastDocumentError === null ? null : "documents",
        }),
      };
    }
  }
}

/**
 * Which cursor survives a `connector-error`, `backfill-budget-exhausted`, or
 * non-terminal `page-success` event, given the mode:
 *
 * - `mode: 'incremental'`: the local run cursor — pages already delivered
 *   and persisted earlier in this same run must not be rolled back
 *   (at-least-once delivery: rolling back would redeliver them on the next
 *   attempt).
 * - `mode: 'full'` (BOTH a container's first sync AND a whole-source
 *   sweep's `fetchAll` healing pass on an already-established container):
 *   always the PRIOR stored cursor (`null` for a first sync, the real
 *   incremental watermark for a sweep) — NEVER `ctx.runCursor`.
 *   `SyncContainer.execute` never reads a `mode: 'full'` run's resume point
 *   from this persisted column (a throttled pass resumes from its own
 *   in-memory `fullRunResume` entry instead), so a mid-enumeration
 *   `runCursor` is never read back from here — persisting it would only
 *   (a) clobber a sweep's real incremental watermark with a throwaway
 *   offset, forcing the next fetch-cadence run to re-enumerate nearly the
 *   whole source, or (b) for a first sync with no watermark yet, leave a
 *   non-`null` `cursor` that makes `RunDueSyncs`'s `isFirstSync` check
 *   (`state === null || state.cursor === null`) wrongly conclude the first
 *   sync already completed, flipping the next attempt to `mode:
 *   'incremental'` and feeding a `fetchAll` pagination offset into
 *   `fetchChanges` as if it were a real watermark.
 */
function survivingCursor(
  priorState: SyncState | null,
  ctx: SyncRunContext,
): string | null {
  return ctx.mode === "full" ? (priorState?.cursor ?? null) : ctx.runCursor;
}

/** The one constructor-level enforcement of `SyncState.nextAttemptAt`'s
 *  documented invariant: quarantine is terminal, never a scheduled retry, so
 *  `quarantined: true` always pairs with `nextAttemptAt: null` — including
 *  when a branch above carries a prior row's fields forward and that prior
 *  row (however it arose) violated the pairing. */
function enforceQuarantineInvariant(write: SyncStateWrite): SyncStateWrite {
  if (write.quarantined && write.nextAttemptAt !== null) {
    return { ...write, nextAttemptAt: null };
  }
  return write;
}

/**
 * Operator-triggered "clear quarantine" reset (docs/specs/spec-connector-
 * health.md Decision 3; plan-deliver-connector-health.md WP5) — deliberately
 * NOT a `SyncStateEvent` variant: it doesn't arise from a `SyncContainer`
 * RUN at all, so there is no `SyncRunContext` for it (no mode/cadence/
 * cursor/progress to speak of; an admin clicking "Clear quarantine" has
 * started no sync). Still owned HERE, not by `ClearConnectorQuarantine`,
 * so this file remains the one place that ever constructs a
 * `SyncStateWrite` (this module's own doc comment above) — closing the
 * exact risk that comment warns about, rather than leaving the app-layer
 * use case to hand-assemble its own row and merely reason, in a comment,
 * about why that particular hand-assembly happens to be safe.
 *
 * Resets exactly three fields — `quarantined` (-> `false`),
 * `consecutiveFailures` (-> `0`), `consecutiveErrorRuns` (-> `0`) — per
 * Decision 3's exact field list, and carries every other field forward from
 * `priorState` verbatim, EXCEPT `nextAttemptAt`, which this sets to `null`
 * explicitly rather than carrying forward. `priorState.nextAttemptAt` is
 * already guaranteed `null` whenever `priorState.quarantined` is `true` (the
 * exact precondition `ClearConnectorQuarantine` checks before calling this) —
 * every write this domain module ever produces enforces `enforceQuarantine
 * Invariant` above, and this is the only writer — so this is not a behavior
 * change on the correct-invariant path. Writing it explicitly, rather than
 * relying on `enforceQuarantineInvariant` (which only fires when the NEW
 * write's own `quarantined` is `true` — not the case here, since this reset
 * always writes `false`), means a reset can never silently propagate a
 * stale `nextAttemptAt` even if some future bug lets that invariant slip
 * upstream.
 */
export function resetQuarantine(priorState: SyncState): SyncStateWrite {
  return {
    tenantId: priorState.tenantId,
    connectorInstance: priorState.connectorInstance,
    containerKey: priorState.containerKey,
    cursor: priorState.cursor,
    lastIncrementalAt: priorState.lastIncrementalAt,
    lastSweepAt: priorState.lastSweepAt,
    lastError: priorState.lastError,
    consecutiveReschedules: priorState.consecutiveReschedules,
    nextAttemptAt: null,
    consecutiveFailures: 0,
    consecutiveErrorRuns: 0,
    quarantined: false,
    lastRunDocumentsDelivered: priorState.lastRunDocumentsDelivered,
    lastRunDocumentsFailed: priorState.lastRunDocumentsFailed,
    lastErrorOrigin: priorState.lastErrorOrigin,
  };
}

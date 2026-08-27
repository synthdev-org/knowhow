// Retry/backoff dispatch policy (docs/plans/plan-phase-3.md "At-least-once
// delivery + retry/backoff + ConnectorError handling"; spec-connectors.md
// "The runtime (kernel) responsibilities" #5). Pure, no I/O — the runtime's
// app-layer (`SyncContainer`) calls `decideOutcomeForError`/
// `decideOutcomeForSuccess` to get the `.action`/`.consecutiveFailures`/
// `.quarantined` decision, then `computeNextAttemptDelayMs` (below) to turn
// that decision into an actual delay, and persists both via
// `SyncStateStore.upsert` (`nextAttemptAt` alongside the rest).
//
// CORRECTED (this comment previously said timing was deferred to "the
// scheduler adapter (a later stage)" — that stage was never built, and
// nothing else in this codebase computes a delay, so a failing container was
// simply retried on the very next fixed-interval tick, forever, with no
// backoff at all): timing is decided HERE, by `computeNextAttemptDelayMs`,
// and enforced by `RunDueSyncs`'s per-container due-ness check
// (`run-due-syncs.ts`), which skips a container whose persisted
// `nextAttemptAt` is still in the future even once `syncIntervalMs` has
// separately elapsed. There is no separate "scheduler adapter" timing layer;
// the interval scheduler (`adapters/scheduler/interval-scheduler.ts`) still
// just ticks at a fixed cadence and calls `RunDueSyncs.execute()` — due-ness
// (now including backoff) is entirely `RunDueSyncs`'s and this module's
// concern, not the interval driver's.

import type { ConnectorErrorKind } from "./connector-error.js";
import type { SyncState } from "./sync-state.js";

/** A still-failing `transient` container is quarantined once it reaches this
 *  many consecutive failures — "on the same terminal footing as
 *  auth/permanent" (spec-connectors.md #5). Fixed at 10 per this phase's
 *  brief; not currently config-overridable (a later stage's judgment call to
 *  make if ever needed). */
export const TRANSIENT_FAILURE_QUARANTINE_CEILING = 10;

/** A container that has gone this many CONSECUTIVE runs without a single
 *  fully completed (terminal-page) sync is quarantined, regardless of
 *  `consecutiveFailures`/`consecutiveReschedules` (see
 *  `SyncState.consecutiveErrorRuns`'s doc comment for why those two alone
 *  can't catch this case: partial progress resets them every run). Set well
 *  above `TRANSIENT_FAILURE_QUARANTINE_CEILING` — a container making partial
 *  progress every run is meaningfully healthier than one that never
 *  progresses at all, so it's given much more rope before being flagged,
 *  but not infinite rope. */
export const CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING = 50;

export type RetryAction = "quarantine" | "reschedule" | "retry";

export interface RetryOutcome {
  readonly action: RetryAction;
  /** The new `consecutiveFailures` value the caller should persist. */
  readonly consecutiveFailures: number;
  /** The new `consecutiveReschedules` value the caller should persist —
   *  DISTINCT from `consecutiveFailures` (see that field's doc comment and
   *  this function's "JUDGMENT CALL" comment below). Counts consecutive
   *  outcomes whose delay came from OUR OWN exponential-backoff formula:
   *  it increments on a `'retry'` and on a hint-less `'reschedule'`
   *  (including a hint-less `rate_limited`, which deliberately never moves
   *  `consecutiveFailures`), feeding `computeNextAttemptDelayMs`'s
   *  exponential-backoff-fallback branch so a source that keeps
   *  rate-limiting without ever sending a `Retry-After` hint still backs off
   *  further over time, instead of being polled at the same cadence forever.
   *  It does NOT increment on a HINTED `'reschedule'`: the delay there is
   *  the source's own `Retry-After` instruction, not an escalation of our
   *  formula, and this counter is the EXPONENT of that formula — inflating
   *  it on hinted reschedules would make the next hint-less failure start
   *  its backoff near `RETRY_BACKOFF_MAX_MS` instead of
   *  `RETRY_BACKOFF_BASE_MS`, punishing a container for having politely
   *  honored explicit hints. Left unchanged (not incremented) on a
   *  `'quarantine'` outcome — a quarantined container is never
   *  auto-rescheduled, so the value is moot from that point on. */
  readonly consecutiveReschedules: number;
  /** The new `consecutiveErrorRuns` value the caller should persist — see
   *  `SyncState.consecutiveErrorRuns`'s doc comment. Always
   *  `consecutiveErrorRunsBefore + 1` on a `connector-error` outcome
   *  (unlike `consecutiveFailures`/`consecutiveReschedules`, never reset by
   *  `madeProgress`), and can independently force `quarantined: true` once
   *  it crosses `CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING`. */
  readonly consecutiveErrorRuns: number;
  /** Whether the container's `quarantined` flag should now be `true`. Once
   *  `true`, nothing in this module ever produces `false` again — un-
   *  quarantining is a deliberate operator action outside this phase's scope. */
  readonly quarantined: boolean;
  /** Only set when `action === 'reschedule'` — how long to wait before the
   *  next attempt, taken from the source's own rate-limit hint. */
  readonly retryAfterSeconds?: number;
}

/** The three "before this failure" counters `decideOutcomeForError` needs.
 *  Grouped into one named object (rather than three consecutive positional
 *  `number` parameters, as an earlier revision of this function had) so a
 *  future edit that reorders them is a compile error at every call site,
 *  not a silent transposition — mirrors `sync-state-transition.ts`'s own
 *  `nextSyncState`, which takes structured `priorState`/`ctx`/`event`
 *  objects for the same reason. */
export interface ErrorCountersBefore {
  readonly consecutiveFailuresBefore: number;
  readonly consecutiveReschedulesBefore: number;
  readonly consecutiveErrorRunsBefore: number;
}

/**
 * Decide what to do about one `ConnectorError`, given the container's
 * `consecutiveFailures` and `consecutiveReschedules` counts BEFORE this
 * failure.
 *
 * JUDGMENT CALL (the spec fixes the four kind-level outcomes but is silent
 * on whether `rate_limited` counts toward the `transient` ceiling): a
 * `rate_limited` response is the source telling us to slow down, not
 * evidence the container is unhealthy, so it neither increments nor resets
 * `consecutiveFailures` — it is scheduling noise, not a failure signal.
 * `auth`/`permanent` quarantine unconditionally regardless of the counter
 * (that is precisely what "immediately" means in the spec), but the counter
 * is still incremented for observability (`last_error`/failure-count
 * bookkeeping a later stage surfaces). Only `transient` failures accumulate
 * toward `TRANSIENT_FAILURE_QUARANTINE_CEILING`.
 *
 * `consecutiveReschedules` is a SEPARATE counter for backoff-delay
 * escalation (see `RetryOutcome.consecutiveReschedules`'s doc comment) —
 * it must stay independent of the `consecutiveFailures` logic above, or a
 * hint-less `rate_limited` outcome would either (a) never escalate its own
 * delay (the bug this counter exists to fix) or (b) inflate
 * `consecutiveFailures` and risk quarantining the container from an
 * unrelated later `transient` failure.
 */
export function decideOutcomeForError(
  kind: ConnectorErrorKind,
  {
    consecutiveFailuresBefore,
    consecutiveReschedulesBefore,
    consecutiveErrorRunsBefore,
  }: ErrorCountersBefore,
  retryAfterSeconds?: number,
): RetryOutcome {
  const base = ((): Omit<
    RetryOutcome,
    "consecutiveReschedules" | "consecutiveErrorRuns"
  > => {
    switch (kind) {
      case "auth":
      case "permanent":
        return {
          action: "quarantine",
          consecutiveFailures: consecutiveFailuresBefore + 1,
          quarantined: true,
        };

      case "rate_limited":
        return {
          action: "reschedule",
          consecutiveFailures: consecutiveFailuresBefore,
          quarantined: false,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        };

      case "transient": {
        const consecutiveFailures = consecutiveFailuresBefore + 1;
        const hitCeiling =
          consecutiveFailures >= TRANSIENT_FAILURE_QUARANTINE_CEILING;
        return {
          action: hitCeiling ? "quarantine" : "retry",
          consecutiveFailures,
          quarantined: hitCeiling,
        };
      }
    }
  })();

  // Increments only for outcomes whose delay comes from OUR exponential
  // backoff ('retry', or a hint-less 'reschedule'). A HINTED reschedule
  // waits exactly what the source's Retry-After told us — it never touches
  // the exponential formula, so it must not advance the formula's exponent
  // either: a streak of honored hints would otherwise make the NEXT
  // hint-less transient failure start near RETRY_BACKOFF_MAX_MS instead of
  // RETRY_BACKOFF_BASE_MS (see RetryOutcome.consecutiveReschedules's doc
  // comment). Left unchanged on 'quarantine' too (moot — a quarantined
  // container is never rescheduled again).
  const escalatesExponentialBackoff =
    base.action === "retry" ||
    (base.action === "reschedule" && retryAfterSeconds === undefined);
  const consecutiveReschedules = escalatesExponentialBackoff
    ? consecutiveReschedulesBefore + 1
    : consecutiveReschedulesBefore;

  // Every connector-error outcome is another run that did NOT end in a
  // fully completed sync — increment regardless of kind/action, and
  // regardless of whatever `madeProgress` did to consecutiveFailures above
  // (see SyncState.consecutiveErrorRuns's doc comment for why this counter
  // must NOT be progress-aware). Once it crosses the chronic ceiling, force
  // quarantine even for a container that looks "healthy" by the
  // progress-reset counters alone — already-quarantined outcomes (auth/
  // permanent, or a transient that already hit its own ceiling) are simply
  // confirmed, not double-escalated.
  const consecutiveErrorRuns = consecutiveErrorRunsBefore + 1;
  const hitChronicCeiling =
    consecutiveErrorRuns >= CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING;

  if (hitChronicCeiling && !base.quarantined) {
    // Strip retryAfterSeconds (only meaningful for action: 'reschedule') —
    // forcing quarantine here must not leave a stale hint on the outcome.
    return {
      action: "quarantine",
      consecutiveFailures: base.consecutiveFailures,
      quarantined: true,
      consecutiveReschedules,
      consecutiveErrorRuns,
    };
  }

  return { ...base, consecutiveReschedules, consecutiveErrorRuns };
}

/** Any successful sync resets `consecutiveFailures` to 0 (spec-connectors.md
 *  #5, verbatim), and likewise resets `consecutiveReschedules` to 0 — a
 *  healthy container's next failure should escalate its backoff delay from
 *  scratch, not from wherever a prior failure streak left off. Deliberately
 *  says nothing about `quarantined` — a quarantined container is never
 *  scheduled in the first place, so a "successful sync" outcome for one
 *  cannot occur this phase; the field is simply not this function's
 *  concern. */
export function decideOutcomeForSuccess(): Pick<
  RetryOutcome,
  "consecutiveFailures" | "consecutiveReschedules" | "consecutiveErrorRuns"
> {
  return {
    consecutiveFailures: 0,
    consecutiveReschedules: 0,
    consecutiveErrorRuns: 0,
  };
}

/** The starting delay for exponential backoff, before jitter (30 seconds).
 *  Small enough that a genuinely transient blip (a one-off network hiccup)
 *  recovers quickly, but large enough not to hammer a struggling source on
 *  the very next tick — the exact failure mode this function exists to fix
 *  (previously: an immediate retry on the next fixed-interval scheduler tick,
 *  forever, with no growing delay at all). */
export const RETRY_BACKOFF_BASE_MS = 30_000;

/** The ceiling exponential backoff grows to and stays at (1 hour), before
 *  jitter. Chosen to match `TRANSIENT_FAILURE_QUARANTINE_CEILING`'s intent —
 *  a container that keeps failing this long is already headed for
 *  quarantine (10 consecutive `transient` failures at this doubling rate
 *  crosses an hour well before the ceiling), so capping here mostly bounds
 *  how long a still-recovering-but-not-yet-quarantined container waits
 *  between attempts, not a load-shedding concern in its own right. */
export const RETRY_BACKOFF_MAX_MS = 3_600_000;

/** +/-20% jitter fraction applied to every non-null delay this function
 *  returns — spreads out retries from many containers that failed at
 *  roughly the same moment (e.g. a shared upstream outage) instead of all
 *  re-attempting in lockstep on the same tick, a classic thundering-herd
 *  concern for exponential backoff. */
const JITTER_FRACTION = 0.2;

/** Applies +/-`JITTER_FRACTION` jitter to `baseDelayMs` using the injected
 *  `randomFraction` (expected to return a value in `[0, 1)`, the same
 *  contract as `Math.random()`). `randomFraction() === 0` yields the
 *  smallest possible delay (`baseDelayMs * (1 - JITTER_FRACTION)`);
 *  `randomFraction()` approaching `1` approaches the largest
 *  (`baseDelayMs * (1 + JITTER_FRACTION)`); `0.5` yields `baseDelayMs`
 *  unchanged. Rounded to the nearest millisecond. Only for delays WE
 *  invented (exponential backoff) — a source-mandated wait must use
 *  `applyExtendOnlyJitter` below, since scheduling even 1ms early violates
 *  the source's instruction. */
function applyJitter(
  baseDelayMs: number,
  randomFraction: () => number,
): number {
  const jitterMultiplier = 1 + JITTER_FRACTION * (2 * randomFraction() - 1);
  return Math.round(baseDelayMs * jitterMultiplier);
}

/** Extend-only jitter for source-mandated waits (a `Retry-After` hint): maps
 *  `randomFraction`'s `[0, 1)` onto a `[1.0, 1 + JITTER_FRACTION)`
 *  multiplier, so the jittered delay is never LESS than `baseDelayMs`.
 *  Symmetric `applyJitter` would let a retry fire up to 20% before the
 *  server-mandated window expired — re-hitting a rate-limited API inside
 *  the very window it told us to stay out of. The thundering-herd spread
 *  still works (many containers hinted at the same moment still fan out
 *  over the +20% band); it just fans out AFTER the mandated wait, never
 *  before. `randomFraction() === 0` yields exactly `baseDelayMs`. */
function applyExtendOnlyJitter(
  baseDelayMs: number,
  randomFraction: () => number,
): number {
  const jitterMultiplier = 1 + JITTER_FRACTION * randomFraction();
  return Math.round(baseDelayMs * jitterMultiplier);
}

/**
 * The single owner of "is this container schedulable yet, or is it still
 * waiting out a backoff delay?" — `true` when the state carries a
 * `nextAttemptAt` that is still strictly in the future at `now`. A missing
 * row (`null`/`undefined` state) or a `null` `nextAttemptAt` is never
 * backoff-pending. Both scheduling paths (`RunDueSyncs`'s per-container
 * fetch gate and `runWholeSourceSweep`'s per-container sweep gate) consult
 * this predicate rather than re-deriving the comparison inline, so the
 * definition of "still backing off" cannot drift between cadences.
 */
export function isBackoffPending(
  state: Pick<SyncState, "nextAttemptAt"> | null | undefined,
  now: Date,
): boolean {
  if (!state?.nextAttemptAt) return false;
  return new Date(state.nextAttemptAt).getTime() > now.getTime();
}

/**
 * The single owner of "is this container excluded from scheduling right
 * now?" — `true` when the container is `quarantined` (terminal; only an
 * operator can undo it) OR still `isBackoffPending` (a scheduled retry delay
 * hasn't elapsed yet). Both scheduling paths (`RunDueSyncs`'s per-container
 * fetch gate and per-source sweep due-ness check, and `runWholeSourceSweep`'s
 * per-container sweep gate) consult this predicate instead of re-deriving
 * the `quarantined || isBackoffPending` combination inline, for the same
 * reason `isBackoffPending` itself is centralized — so the rule cannot drift
 * between call sites. Callers that need to distinguish WHY a container was
 * excluded (e.g. to record a `'quarantined'` vs `'deferred'` outcome) still
 * inspect `state?.quarantined` themselves for that classification; this
 * function only answers the yes/no gating question.
 */
export function isExcludedFromScheduling(
  state: Pick<SyncState, "quarantined" | "nextAttemptAt"> | null | undefined,
  now: Date,
): boolean {
  return Boolean(state?.quarantined) || isBackoffPending(state, now);
}

/**
 * Decide how long to wait before the next attempt at a failed container,
 * given the `RetryAction` a `decideOutcomeForError` call already produced.
 * Pure and deterministic (architecture rule 2 — domain must not depend on
 * non-deterministic globals; rule-testing rule 6's "no non-deterministic
 * waits" applies equally to jitter): every source of variance —
 * `randomFraction` — is injected, never read from `Math.random()` directly
 * in this function's body.
 *
 * - `action === 'quarantine'`: returns `null` — a quarantined container is
 *   never auto-rescheduled (see `RetryOutcome.quarantined`'s doc comment);
 *   only an operator can bring it back.
 * - `action === 'reschedule'` with `retryAfterSeconds` present (the
 *   `rate_limited` case with a source-supplied hint): honors that hint,
 *   converted to milliseconds, with EXTEND-ONLY jitter applied
 *   (`applyExtendOnlyJitter`) — the source told us exactly how long to
 *   wait, so exponential backoff would be actively wrong here, and so
 *   would symmetric jitter: the delay may stretch past the hint (up to
 *   +20%) but never land before it.
 * - Otherwise (`'retry'`, or a hint-less `'reschedule'`): exponential
 *   backoff from `RETRY_BACKOFF_BASE_MS`, doubling per
 *   `consecutiveReschedulesAfter` and capped at `RETRY_BACKOFF_MAX_MS`, with
 *   jitter applied. Keyed on `consecutiveReschedulesAfter` — NOT
 *   `consecutiveFailuresAfter` — so a hint-less `rate_limited` reschedule
 *   (which never moves `consecutiveFailures`, per `decideOutcomeForError`'s
 *   doc comment) still escalates its own delay on repeated occurrences,
 *   instead of being stuck at the same ~`RETRY_BACKOFF_BASE_MS` cadence
 *   forever.
 */
export function computeNextAttemptDelayMs(
  action: RetryAction,
  consecutiveReschedulesAfter: number,
  retryAfterSeconds: number | undefined,
  randomFraction: () => number,
): number | null {
  if (action === "quarantine") return null;

  if (action === "reschedule" && retryAfterSeconds !== undefined) {
    return applyExtendOnlyJitter(retryAfterSeconds * 1000, randomFraction);
  }

  const exponentialDelayMs =
    RETRY_BACKOFF_BASE_MS * 2 ** Math.max(consecutiveReschedulesAfter - 1, 0);
  const cappedDelayMs = Math.min(exponentialDelayMs, RETRY_BACKOFF_MAX_MS);
  return applyJitter(cappedDelayMs, randomFraction);
}

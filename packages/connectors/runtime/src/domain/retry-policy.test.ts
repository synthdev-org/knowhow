// Unit tests for retry-policy.ts (docs/plans/plan-phase-3.md "At-least-once
// delivery + retry/backoff + ConnectorError handling"; the phase brief's
// "Retry/backoff dispatch" testing requirement: every ConnectorError kind's
// outcome, the consecutive_failures ceiling (10) triggering quarantine for a
// persistently-transient container, reset-to-0 on success).

import { describe, expect, it } from "vitest";

import {
  CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING,
  computeNextAttemptDelayMs,
  decideOutcomeForError,
  decideOutcomeForSuccess,
  isBackoffPending,
  isExcludedFromScheduling,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  TRANSIENT_FAILURE_QUARANTINE_CEILING,
} from "./retry-policy.js";

function fixedRandomFraction(value: number): () => number {
  return () => value;
}

describe("decideOutcomeForError", () => {
  it("quarantines immediately on 'auth', regardless of the current failure count", () => {
    const outcome = decideOutcomeForError("auth", {
      consecutiveFailuresBefore: 0,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.action).toBe("quarantine");
    expect(outcome.quarantined).toBe(true);
  });

  it("quarantines immediately on 'permanent', regardless of the current failure count", () => {
    const outcome = decideOutcomeForError("permanent", {
      consecutiveFailuresBefore: 3,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.action).toBe("quarantine");
    expect(outcome.quarantined).toBe(true);
  });

  it("still increments consecutiveFailures on an unconditional auth/permanent quarantine", () => {
    expect(
      decideOutcomeForError("auth", {
        consecutiveFailuresBefore: 5,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore: 0,
      }).consecutiveFailures,
    ).toBe(6);
    expect(
      decideOutcomeForError("permanent", {
        consecutiveFailuresBefore: 5,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore: 0,
      }).consecutiveFailures,
    ).toBe(6);
  });

  it("reschedules at retryAfterSeconds on 'rate_limited', without quarantining", () => {
    const outcome = decideOutcomeForError(
      "rate_limited",
      {
        consecutiveFailuresBefore: 2,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore: 0,
      },
      30,
    );

    expect(outcome.action).toBe("reschedule");
    expect(outcome.quarantined).toBe(false);
    expect(outcome.retryAfterSeconds).toBe(30);
  });

  it("leaves consecutiveFailures unchanged on 'rate_limited' — it is scheduling noise, not a failure signal", () => {
    expect(
      decideOutcomeForError(
        "rate_limited",
        {
          consecutiveFailuresBefore: 4,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 0,
        },
        30,
      ).consecutiveFailures,
    ).toBe(4);
  });

  it("retries with backoff on 'transient' below the quarantine ceiling", () => {
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: 0,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.action).toBe("retry");
    expect(outcome.quarantined).toBe(false);
    expect(outcome.consecutiveFailures).toBe(1);
  });

  it("quarantines a 'transient' failure once consecutiveFailures reaches the ceiling of 10", () => {
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.consecutiveFailures).toBe(
      TRANSIENT_FAILURE_QUARANTINE_CEILING,
    );
    expect(outcome.action).toBe("quarantine");
    expect(outcome.quarantined).toBe(true);
  });

  it("does not quarantine a 'transient' failure one below the ceiling", () => {
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: TRANSIENT_FAILURE_QUARANTINE_CEILING - 2,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.consecutiveFailures).toBe(
      TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
    );
    expect(outcome.action).toBe("retry");
    expect(outcome.quarantined).toBe(false);
  });

  it("stays quarantined for a 'transient' failure arriving after the ceiling was already exceeded", () => {
    const outcome = decideOutcomeForError("transient", {
      consecutiveFailuresBefore: TRANSIENT_FAILURE_QUARANTINE_CEILING + 4,
      consecutiveReschedulesBefore: 0,
      consecutiveErrorRunsBefore: 0,
    });

    expect(outcome.action).toBe("quarantine");
    expect(outcome.quarantined).toBe(true);
  });

  describe("consecutiveReschedules (backoff-delay escalation counter, distinct from consecutiveFailures)", () => {
    it("increments on a 'transient' retry (a non-quarantine outcome)", () => {
      expect(
        decideOutcomeForError("transient", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 0,
        }).consecutiveReschedules,
      ).toBe(1);
      expect(
        decideOutcomeForError("transient", {
          consecutiveFailuresBefore: 1,
          consecutiveReschedulesBefore: 3,
          consecutiveErrorRunsBefore: 0,
        }).consecutiveReschedules,
      ).toBe(4);
    });

    it("increments on repeated hint-less 'rate_limited' outcomes, even though consecutiveFailures stays flat", () => {
      const first = decideOutcomeForError("rate_limited", {
        consecutiveFailuresBefore: 4,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore: 0,
      });
      expect(first.consecutiveFailures).toBe(4);
      expect(first.consecutiveReschedules).toBe(1);

      const second = decideOutcomeForError("rate_limited", {
        consecutiveFailuresBefore: first.consecutiveFailures,
        consecutiveReschedulesBefore: first.consecutiveReschedules,
        consecutiveErrorRunsBefore: first.consecutiveErrorRuns,
      });
      expect(second.consecutiveFailures).toBe(4);
      expect(second.consecutiveReschedules).toBe(2);
    });

    // SEMANTICS CHANGE: this previously pinned the opposite ("increments on
    // a hinted 'rate_limited' outcome too"). That was wrong in consequence:
    // the counter is the EXPONENT of computeNextAttemptDelayMs's exponential
    // formula, and a hinted reschedule never uses that formula (its delay is
    // the source's own Retry-After) — so incrementing on hints only inflated
    // the delay of the NEXT hint-less failure, pushing a container that had
    // politely honored a streak of hints straight toward the 1-hour cap.
    it("leaves consecutiveReschedules unchanged on a HINTED 'rate_limited' reschedule — honoring an explicit Retry-After must not inflate a later hint-less failure's backoff", () => {
      expect(
        decideOutcomeForError(
          "rate_limited",
          {
            consecutiveFailuresBefore: 0,
            consecutiveReschedulesBefore: 2,
            consecutiveErrorRunsBefore: 0,
          },
          30,
        ).consecutiveReschedules,
      ).toBe(2);
    });

    it("keeps the next hint-less transient failure at the BASE backoff delay after a long streak of hinted reschedules (regression: hint streaks must not escalate toward the cap)", () => {
      const noJitter = fixedRandomFraction(0.5);

      // Eight consecutive rate_limited outcomes, every one carrying an
      // explicit Retry-After hint the runtime honored.
      let consecutiveFailures = 0;
      let consecutiveReschedules = 0;
      let consecutiveErrorRuns = 0;
      for (let i = 0; i < 8; i += 1) {
        const hinted = decideOutcomeForError(
          "rate_limited",
          {
            consecutiveFailuresBefore: consecutiveFailures,
            consecutiveReschedulesBefore: consecutiveReschedules,
            consecutiveErrorRunsBefore: consecutiveErrorRuns,
          },
          30,
        );
        consecutiveFailures = hinted.consecutiveFailures;
        consecutiveReschedules = hinted.consecutiveReschedules;
        consecutiveErrorRuns = hinted.consecutiveErrorRuns;
      }
      expect(consecutiveReschedules).toBe(0);

      // The next failure is a hint-less transient: its exponential backoff
      // must start from scratch (~RETRY_BACKOFF_BASE_MS), not near the
      // RETRY_BACKOFF_MAX_MS cap that 8 accumulated exponent steps would
      // have produced under the old semantics.
      const transient = decideOutcomeForError("transient", {
        consecutiveFailuresBefore: consecutiveFailures,
        consecutiveReschedulesBefore: consecutiveReschedules,
        consecutiveErrorRunsBefore: consecutiveErrorRuns,
      });
      const delay = computeNextAttemptDelayMs(
        transient.action,
        transient.consecutiveReschedules,
        undefined,
        noJitter,
      );
      expect(delay).toBe(RETRY_BACKOFF_BASE_MS);
    });

    it("leaves consecutiveReschedules unchanged on an unconditional auth/permanent quarantine", () => {
      expect(
        decideOutcomeForError("auth", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 5,
          consecutiveErrorRunsBefore: 0,
        }).consecutiveReschedules,
      ).toBe(5);
      expect(
        decideOutcomeForError("permanent", {
          consecutiveFailuresBefore: 3,
          consecutiveReschedulesBefore: 2,
          consecutiveErrorRunsBefore: 0,
        }).consecutiveReschedules,
      ).toBe(2);
    });

    it("leaves consecutiveReschedules unchanged when a 'transient' failure hits the quarantine ceiling", () => {
      const outcome = decideOutcomeForError("transient", {
        consecutiveFailuresBefore: TRANSIENT_FAILURE_QUARANTINE_CEILING - 1,
        consecutiveReschedulesBefore: 7,
        consecutiveErrorRunsBefore: 0,
      });

      expect(outcome.action).toBe("quarantine");
      expect(outcome.consecutiveReschedules).toBe(7);
    });
  });

  describe("consecutiveErrorRuns (chronic-quarantine escalation counter, immune to the madeProgress reset callers apply to the other two)", () => {
    it("increments on every connector-error outcome, regardless of kind", () => {
      expect(
        decideOutcomeForError("transient", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 0,
        }).consecutiveErrorRuns,
      ).toBe(1);
      expect(
        decideOutcomeForError("rate_limited", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 3,
        }).consecutiveErrorRuns,
      ).toBe(4);
      expect(
        decideOutcomeForError("auth", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 7,
        }).consecutiveErrorRuns,
      ).toBe(8);
      expect(
        decideOutcomeForError("permanent", {
          consecutiveFailuresBefore: 0,
          consecutiveReschedulesBefore: 0,
          consecutiveErrorRunsBefore: 2,
        }).consecutiveErrorRuns,
      ).toBe(3);
    });

    it("forces quarantine once consecutiveErrorRuns reaches the chronic ceiling, even for a 'transient' kind whose OWN consecutiveFailures counter looks healthy (the exact scenario a caller resets consecutiveFailures/Reschedules to 0 for on every run with partial progress)", () => {
      const outcome = decideOutcomeForError("transient", {
        consecutiveFailuresBefore: 0,
        // consecutiveFailuresBefore — reset to 0 by the caller (madeProgress)
        consecutiveReschedulesBefore: 0,
        // consecutiveReschedulesBefore — reset to 0 by the caller (madeProgress)
        consecutiveErrorRunsBefore:
          CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING - 1,
      });

      expect(outcome.consecutiveErrorRuns).toBe(
        CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING,
      );
      expect(outcome.action).toBe("quarantine");
      expect(outcome.quarantined).toBe(true);
      // consecutiveFailures still reflects the caller's (reset) count — the
      // chronic ceiling forces quarantine without pretending the container
      // also hit the ordinary transient-failure ceiling.
      expect(outcome.consecutiveFailures).toBe(1);
    });

    it("does not quarantine one run below the chronic ceiling", () => {
      const outcome = decideOutcomeForError("transient", {
        consecutiveFailuresBefore: 0,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore:
          CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING - 2,
      });

      expect(outcome.consecutiveErrorRuns).toBe(
        CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING - 1,
      );
      expect(outcome.action).toBe("retry");
      expect(outcome.quarantined).toBe(false);
    });

    it("forces quarantine on a hint-less 'rate_limited' outcome once the chronic ceiling is hit, and strips retryAfterSeconds since the outcome is no longer a reschedule", () => {
      const outcome = decideOutcomeForError(
        "rate_limited",
        {
          consecutiveFailuresBefore: 4,
          consecutiveReschedulesBefore: 1,
          consecutiveErrorRunsBefore:
            CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING - 1,
        },
        30,
      );

      expect(outcome.action).toBe("quarantine");
      expect(outcome.quarantined).toBe(true);
      expect(outcome.retryAfterSeconds).toBeUndefined();
    });

    it("does not double-escalate an already-quarantined auth/permanent outcome even past the chronic ceiling", () => {
      const outcome = decideOutcomeForError("auth", {
        consecutiveFailuresBefore: 0,
        consecutiveReschedulesBefore: 0,
        consecutiveErrorRunsBefore:
          CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING + 10,
      });

      expect(outcome.action).toBe("quarantine");
      expect(outcome.quarantined).toBe(true);
      expect(outcome.consecutiveErrorRuns).toBe(
        CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING + 11,
      );
    });
  });
});

describe("decideOutcomeForSuccess", () => {
  it("resets consecutiveFailures, consecutiveReschedules, and consecutiveErrorRuns to 0", () => {
    expect(decideOutcomeForSuccess()).toEqual({
      consecutiveFailures: 0,
      consecutiveReschedules: 0,
      consecutiveErrorRuns: 0,
    });
  });
});

describe("computeNextAttemptDelayMs", () => {
  it("returns null for a 'quarantine' action, regardless of consecutiveFailuresAfter or the random fraction", () => {
    expect(
      computeNextAttemptDelayMs(
        "quarantine",
        1,
        undefined,
        fixedRandomFraction(0),
      ),
    ).toBeNull();
    expect(
      computeNextAttemptDelayMs(
        "quarantine",
        10,
        undefined,
        fixedRandomFraction(1),
      ),
    ).toBeNull();
  });

  it("never calls randomFraction for a 'quarantine' action — no jitter computation needed when the result is always null", () => {
    const randomFraction = () => {
      throw new Error("must not be called for 'quarantine'");
    };
    expect(
      computeNextAttemptDelayMs("quarantine", 1, undefined, randomFraction),
    ).toBeNull();
  });

  it("doubles the exponential delay per consecutiveReschedulesAfter for 'retry', before jitter", () => {
    // randomFraction 0.5 -> jitterMultiplier 1 (no jitter) per applyJitter's formula.
    const noJitter = fixedRandomFraction(0.5);
    expect(computeNextAttemptDelayMs("retry", 1, undefined, noJitter)).toBe(
      RETRY_BACKOFF_BASE_MS,
    );
    expect(computeNextAttemptDelayMs("retry", 2, undefined, noJitter)).toBe(
      RETRY_BACKOFF_BASE_MS * 2,
    );
    expect(computeNextAttemptDelayMs("retry", 3, undefined, noJitter)).toBe(
      RETRY_BACKOFF_BASE_MS * 4,
    );
    expect(computeNextAttemptDelayMs("retry", 4, undefined, noJitter)).toBe(
      RETRY_BACKOFF_BASE_MS * 8,
    );
  });

  it("caps the exponential delay at RETRY_BACKOFF_MAX_MS once doubling would exceed it", () => {
    const noJitter = fixedRandomFraction(0.5);
    // Comfortably past the ceiling (2^10 * base far exceeds the 1-hour cap).
    expect(computeNextAttemptDelayMs("retry", 10, undefined, noJitter)).toBe(
      RETRY_BACKOFF_MAX_MS,
    );
    expect(computeNextAttemptDelayMs("retry", 20, undefined, noJitter)).toBe(
      RETRY_BACKOFF_MAX_MS,
    );
  });

  it("treats consecutiveReschedulesAfter of 0 or negative the same as 1 (the first attempt's base delay) — never a zero/negative exponent", () => {
    const noJitter = fixedRandomFraction(0.5);
    expect(computeNextAttemptDelayMs("retry", 0, undefined, noJitter)).toBe(
      RETRY_BACKOFF_BASE_MS,
    );
  });

  it("applies exact +/-20% jitter bounds via the injected randomFraction", () => {
    // randomFraction() === 0 -> jitterMultiplier = 1 + 0.2*(2*0 - 1) = 0.8 -> smallest bound.
    expect(
      computeNextAttemptDelayMs("retry", 1, undefined, fixedRandomFraction(0)),
    ).toBe(Math.round(RETRY_BACKOFF_BASE_MS * 0.8));
    // randomFraction() === 1 -> jitterMultiplier = 1 + 0.2*(2*1 - 1) = 1.2 -> largest bound.
    expect(
      computeNextAttemptDelayMs("retry", 1, undefined, fixedRandomFraction(1)),
    ).toBe(Math.round(RETRY_BACKOFF_BASE_MS * 1.2));
    // randomFraction() === 0.5 -> jitterMultiplier = 1 -> unmodified base delay.
    expect(
      computeNextAttemptDelayMs(
        "retry",
        1,
        undefined,
        fixedRandomFraction(0.5),
      ),
    ).toBe(RETRY_BACKOFF_BASE_MS);
  });

  it("uses the same exponential-backoff formula for a hint-less 'reschedule' as for 'retry'", () => {
    const noJitter = fixedRandomFraction(0.5);
    expect(
      computeNextAttemptDelayMs("reschedule", 2, undefined, noJitter),
    ).toBe(computeNextAttemptDelayMs("retry", 2, undefined, noJitter));
  });

  it("honors retryAfterSeconds over the exponential formula when 'reschedule' carries a hint", () => {
    // randomFraction 0 -> extend-only multiplier exactly 1.0 -> the hint verbatim.
    const hintVerbatim = fixedRandomFraction(0);
    // 30 seconds -> 30_000ms, unrelated to consecutiveFailuresAfter's exponential value.
    expect(computeNextAttemptDelayMs("reschedule", 1, 30, hintVerbatim)).toBe(
      30_000,
    );
    expect(computeNextAttemptDelayMs("reschedule", 50, 30, hintVerbatim)).toBe(
      30_000,
    );
  });

  it("never schedules a retryAfterSeconds-hinted delay BEFORE the hint expires — jitter only extends it (lower bound is the hint itself, at randomFraction 0)", () => {
    // Symmetric jitter here would fire up to 20% inside the server-mandated
    // wait, re-hitting a rate-limited API within its own window (the bug
    // this pins against). randomFraction 0 is the smallest possible jitter
    // draw and must yield the hint EXACTLY, never less.
    expect(
      computeNextAttemptDelayMs("reschedule", 1, 30, fixedRandomFraction(0)),
    ).toBe(30_000);
  });

  it("stretches a retryAfterSeconds-hinted delay up to +20% at the top of the jitter range", () => {
    expect(
      computeNextAttemptDelayMs("reschedule", 1, 30, fixedRandomFraction(1)),
    ).toBe(Math.round(30_000 * 1.2));
    // Mid-range draw maps to the middle of [1.0, 1.2) — strictly above the hint.
    expect(
      computeNextAttemptDelayMs("reschedule", 1, 30, fixedRandomFraction(0.5)),
    ).toBe(Math.round(30_000 * 1.1));
  });

  it("escalates the delay across repeated hint-less 'rate_limited' outcomes via consecutiveReschedules, even though consecutiveFailures never moves (regression for the frozen-cadence bug)", () => {
    const noJitter = fixedRandomFraction(0.5);
    let consecutiveFailures = 0;
    let consecutiveReschedules = 0;
    let consecutiveErrorRuns = 0;

    const first = decideOutcomeForError("rate_limited", {
      consecutiveFailuresBefore: consecutiveFailures,
      consecutiveReschedulesBefore: consecutiveReschedules,
      consecutiveErrorRunsBefore: consecutiveErrorRuns,
    });
    consecutiveFailures = first.consecutiveFailures;
    consecutiveReschedules = first.consecutiveReschedules;
    consecutiveErrorRuns = first.consecutiveErrorRuns;
    const firstDelay = computeNextAttemptDelayMs(
      first.action,
      consecutiveReschedules,
      first.retryAfterSeconds,
      noJitter,
    );

    const second = decideOutcomeForError("rate_limited", {
      consecutiveFailuresBefore: consecutiveFailures,
      consecutiveReschedulesBefore: consecutiveReschedules,
      consecutiveErrorRunsBefore: consecutiveErrorRuns,
    });
    consecutiveFailures = second.consecutiveFailures;
    consecutiveReschedules = second.consecutiveReschedules;
    consecutiveErrorRuns = second.consecutiveErrorRuns;
    const secondDelay = computeNextAttemptDelayMs(
      second.action,
      consecutiveReschedules,
      second.retryAfterSeconds,
      noJitter,
    );

    expect(consecutiveFailures).toBe(0);
    expect(consecutiveReschedules).toBe(2);
    expect(firstDelay).toBe(RETRY_BACKOFF_BASE_MS);
    expect(secondDelay).toBe(RETRY_BACKOFF_BASE_MS * 2);
  });
});

describe("isBackoffPending", () => {
  const NOW = new Date("2026-07-24T00:00:00.000Z");

  it("is pending while nextAttemptAt is still strictly in the future", () => {
    expect(
      isBackoffPending({ nextAttemptAt: "2026-07-24T00:00:00.001Z" }, NOW),
    ).toBe(true);
    expect(
      isBackoffPending({ nextAttemptAt: "2026-07-24T01:00:00.000Z" }, NOW),
    ).toBe(true);
  });

  it("is not pending exactly AT nextAttemptAt (the boundary is schedulable) or after it", () => {
    expect(
      isBackoffPending({ nextAttemptAt: "2026-07-24T00:00:00.000Z" }, NOW),
    ).toBe(false);
    expect(
      isBackoffPending({ nextAttemptAt: "2026-07-23T23:59:59.999Z" }, NOW),
    ).toBe(false);
  });

  it("is never pending for a null nextAttemptAt or a missing state row", () => {
    expect(isBackoffPending({ nextAttemptAt: null }, NOW)).toBe(false);
    expect(isBackoffPending(null, NOW)).toBe(false);
    expect(isBackoffPending(undefined, NOW)).toBe(false);
  });
});

describe("isExcludedFromScheduling", () => {
  const NOW = new Date("2026-07-24T00:00:00.000Z");

  it("excludes a quarantined container even with no pending backoff", () => {
    expect(
      isExcludedFromScheduling({ quarantined: true, nextAttemptAt: null }, NOW),
    ).toBe(true);
  });

  it("excludes a non-quarantined container that is still backoff-pending", () => {
    expect(
      isExcludedFromScheduling(
        { quarantined: false, nextAttemptAt: "2026-07-24T00:00:00.001Z" },
        NOW,
      ),
    ).toBe(true);
  });

  it("excludes a container that is BOTH quarantined and (irrelevantly) carrying a pending nextAttemptAt", () => {
    // Documented-impossible via the retry-policy write path (sync-state.ts's
    // nextAttemptAt invariant), but this predicate must not assume it away —
    // either condition alone is sufficient to exclude.
    expect(
      isExcludedFromScheduling(
        { quarantined: true, nextAttemptAt: "2026-07-24T00:00:00.001Z" },
        NOW,
      ),
    ).toBe(true);
  });

  it("does not exclude a healthy container with no pending backoff", () => {
    expect(
      isExcludedFromScheduling(
        { quarantined: false, nextAttemptAt: null },
        NOW,
      ),
    ).toBe(false);
    expect(
      isExcludedFromScheduling(
        { quarantined: false, nextAttemptAt: "2026-07-23T23:59:59.999Z" },
        NOW,
      ),
    ).toBe(false);
  });

  it("does not exclude a missing state row (never synced, never quarantined)", () => {
    expect(isExcludedFromScheduling(null, NOW)).toBe(false);
    expect(isExcludedFromScheduling(undefined, NOW)).toBe(false);
  });
});

// SingleFlightGuard — a generic in-memory, per-process guard preventing two
// concurrent operations for the same key from running at once. Extracted
// from RetryConnectorSync/RedeliverParkedEvents, which each carried their
// own near-identical `Set<string>` has/add/finally-delete copy of this
// exact pattern (Assumption A7) with no shared abstraction — a future
// remediation action had nothing to reuse but "copy these ~15 lines."
//
// Does not survive a process restart or scale past one instance (accepted —
// the same standing judgment call `accounts/adapters/http/rate-limiter.ts`
// already makes).
//
// A claim also carries a deadline (`staleAfterMs`): the normal release path
// is still the caller's `finally`, but if the underlying operation never
// settles — e.g. a connector fetch that hangs forever, since nothing in the
// fetch stack sets a timeout/AbortController — `tryClaim` treats a claim
// older than `staleAfterMs` as abandoned and lets a fresh attempt through,
// logging when it does, instead of wedging the key (and silently no-op'ing
// every future request for it) for the rest of the process's life.
export interface SingleFlightGuardOptions {
  readonly staleAfterMs?: number;
}

const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;

export class SingleFlightGuard {
  private readonly claimedAtMsByKey = new Map<string, number>();
  private readonly staleAfterMs: number;

  constructor(options: SingleFlightGuardOptions = {}) {
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  }

  /** Claims `key` and returns `true` if it was free (or its previous claim
   *  had gone stale); returns `false`, claiming nothing, if another claim
   *  is still within its deadline. `now` is caller-supplied (rule-testing
   *  rule 6 — no non-deterministic time reads inside shared/reusable code),
   *  the same convention `BackfillThrottle.tryConsumePage` already uses. */
  tryClaim(key: string, now: Date): boolean {
    const nowMs = now.getTime();
    const claimedAtMs = this.claimedAtMsByKey.get(key);
    if (claimedAtMs !== undefined) {
      const heldForMs = nowMs - claimedAtMs;
      if (heldForMs < this.staleAfterMs) {
        return false;
      }
      // eslint-disable-next-line no-console
      console.warn("SingleFlightGuard: releasing a stale claim — the underlying operation never completed", {
        key,
        heldForMs,
      });
    }
    this.claimedAtMsByKey.set(key, nowMs);
    return true;
  }

  /** Releases `key` — the normal path, called from the guarded operation's
   *  own `finally` (or an early-exit branch that never dispatched it). */
  release(key: string): void {
    this.claimedAtMsByKey.delete(key);
  }
}

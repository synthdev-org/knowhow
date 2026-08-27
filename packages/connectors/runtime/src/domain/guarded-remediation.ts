// runGuardedRemediation — the shared shape every admin-triggered "remediation
// action" in this codebase follows (docs/specs/spec-connector-health.md
// Decision 3): claim a `SingleFlightGuard` slot, validate the target exists
// (releasing the guard and rethrowing on a miss), then fire-and-forget the
// real work, releasing the guard in a `finally` regardless of outcome.
// Extracted (code review finding — connectors/health WP7) from
// RetryConnectorSync/RedeliverParkedEvents, which each carried their own
// near-identical copy of this exact skeleton — a guard-ordering bug already
// had to be fixed once in one copy (see RedeliverParkedEvents's own header
// comment on the fix); without a shared helper, the same class of bug could
// reappear independently in whichever copy is next modified.
//
// Generic over `T` (whatever `checkExists` returns — a resolved container
// config, a store row, ...) so it fits both a synchronous, no-I/O existence
// check (RetryConnectorSync's `resolveContainerConfig`) and an asynchronous
// one (RedeliverParkedEvents's `WebhookContainerStore.findById`) with no
// caller-visible difference: `checkExists` may return `T` or `Promise<T>`.

import type { SingleFlightGuard } from "./single-flight-guard.js";

export interface GuardedRemediationOptions<T> {
  readonly guard: SingleFlightGuard;
  readonly key: string;
  readonly now: Date;
  /** Logged as `action` on the "already in progress" no-op line, and folded
   *  into every log line's structured fields. */
  readonly action: string;
  readonly logFields: Record<string, unknown>;
  /** Validates the remediation target exists (and belongs to the calling
   *  tenant) before any guarded work starts. Throw a typed not-found error
   *  to reject the whole call — the guard is released first, so the thrown
   *  error is the only thing the caller ever sees for this path. */
  checkExists(): T | Promise<T>;
  /** The actual remediation work, given whatever `checkExists` resolved to.
   *  Run fire-and-forget: the caller never awaits this — only its
   *  acknowledgment. Return value (if any) is discarded — only
   *  resolution/rejection matters here. */
  work(existing: T): Promise<unknown>;
  /** Logs a background failure from `work` (after the ack has already been
   *  returned) — the caller's own message/fields, mirroring each remediation
   *  action's existing `console.error` line. */
  onBackgroundError(error: unknown): void;
}

export interface GuardedRemediationResult {
  readonly status: "requested";
}

export async function runGuardedRemediation<T>(options: GuardedRemediationOptions<T>): Promise<GuardedRemediationResult> {
  const { guard, key, now, action, logFields, checkExists, work, onBackgroundError } = options;

  if (!guard.tryClaim(key, now)) {
    // eslint-disable-next-line no-console
    console.info("accounts: connector action already in progress", { ...logFields, action });
    return { status: "requested" };
  }

  let existing: T;
  try {
    existing = await checkExists();
  } catch (error) {
    guard.release(key);
    throw error;
  }

  // Fire-and-forget (Assumption A8) — deliberately NOT awaited. `finally`
  // releases the guard on both success and failure, so a rejected `work()`
  // never leaves the key stuck.
  void work(existing)
    .catch(onBackgroundError)
    .finally(() => {
      guard.release(key);
    });

  return { status: "requested" };
}

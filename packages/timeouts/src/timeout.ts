// Generic race-against-timeout primitive, promoted out of
// packages/search/src/app/timeout.ts (plan-knowhow-phase-3.md Phase 2 —
// "Introduce the SsoProvider port with zero behavior change") so a second
// consumer (accounts/'s bounded SsoProvider call sites) doesn't have to
// reimplement it. search/'s HyDE-specific budget constant (`HYDE_TIMEOUT_MS`)
// and its `sleep()` backoff helper are not general-purpose and stayed behind
// in packages/search/src/app/hyde-timeout.ts — only `withTimeout`/
// `TimeoutError` were promoted.

export class TimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Resolves/rejects with `promise`, or rejects with `TimeoutError` after
 * `timeoutMs`, whichever comes first. Never leaves a dangling timer.
 */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

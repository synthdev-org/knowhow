// HyDE's 2 s draft timeout budget (spec-search.md "Non-functional
// requirements": "HyDE adds one ChatModel round-trip, budgeted at 2 s before
// fallback"). A generic race-against-timeout helper so `search.ts`'s HyDE
// step doesn't hang past its budget before falling back to raw embedding.

/** Draft v1 default (spec-search.md). Configurable via `SearchDeps.hydeTimeoutMs`. */
export const HYDE_TIMEOUT_MS = 2000;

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
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(label, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/** Resolves after `ms` — the one bounded backoff delay this module needs
 * (search.ts's single capacity-exceeded rerank retry). Not a general-purpose
 * export elsewhere in this codebase's app layers; kept here alongside
 * `withTimeout` since both are the same "setTimeout is a language runtime
 * primitive, not infrastructure" judgment call (architecture rule 2) cursor.ts's
 * `node:crypto` use already established. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

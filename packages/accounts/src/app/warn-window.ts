// One warn line per key per window, with a count of the lines held back: a log line may name the tenant (a metric label cannot), and an outage must not become one line per request.
export const AUDIT_WARN_WINDOW_MS = 60_000;

export interface WarnWindow {
  /** The number of lines held back since the last one when this key may log now (0 the first time), or `undefined` when the line is held back. */
  admit(key: string): number | undefined;
}

export function createWarnWindow(windowMs: number = AUDIT_WARN_WINDOW_MS, now: () => number = () => Date.now()): WarnWindow {
  const last = new Map<string, { at: number; held: number }>();
  return {
    admit(key) {
      const t = now();
      const prev = last.get(key);
      if (prev !== undefined && t - prev.at < windowMs) {
        prev.held += 1;
        return undefined;
      }
      last.set(key, { at: t, held: 0 });
      return prev?.held ?? 0;
    },
  };
}

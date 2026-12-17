import type { QueryActivityReader, QueryActivityRecorder, QueryActivitySample, QueryActivitySnapshot } from "../../domain/query-activity.js";

/** Upper bounds in ms; a final implicit +Inf bucket catches the rest. */
export const LATENCY_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;
const BUCKETS = 60;
const MINUTE_MS = 60_000;
export const MAX_TENANTS = 1000;

interface Bucket {
  minute: number;
  count: number;
  errors: number;
  hist: number[];
}

/**
 * Per-tenant rolling one-hour window of one-minute buckets. Memory is bounded:
 * 60 buckets x 12 histogram cells per tenant, at most MAX_TENANTS tenants (LRU).
 * Single-process only; counts reset on restart.
 */
export class InMemoryQueryActivity implements QueryActivityRecorder, QueryActivityReader {
  // Map insertion order doubles as LRU order (re-insert on touch).
  private readonly tenants = new Map<string, Bucket[]>();

  constructor(
    private readonly clock: { now(): Date } = { now: () => new Date() },
    private readonly maxTenants: number = MAX_TENANTS,
  ) {}

  record(sample: QueryActivitySample): void {
    const minute = Math.floor(this.clock.now().getTime() / MINUTE_MS);
    let buckets = this.tenants.get(sample.tenantId);
    if (buckets) this.tenants.delete(sample.tenantId);
    else buckets = [];
    this.tenants.set(sample.tenantId, buckets);
    if (this.tenants.size > this.maxTenants) this.tenants.delete(this.tenants.keys().next().value as string);

    const slot = minute % BUCKETS;
    let b = buckets[slot];
    if (!b || b.minute !== minute) {
      b = { minute, count: 0, errors: 0, hist: new Array<number>(LATENCY_BOUNDS_MS.length + 1).fill(0) };
      buckets[slot] = b;
    }
    b.count += 1;
    if (sample.failed) b.errors += 1;
    const i = LATENCY_BOUNDS_MS.findIndex((bound) => sample.durationMs <= bound);
    b.hist[i === -1 ? LATENCY_BOUNDS_MS.length : i] += 1;
  }

  snapshot(tenantId: string, now: Date): QueryActivitySnapshot {
    const minute = Math.floor(now.getTime() / MINUTE_MS);
    const hist = new Array<number>(LATENCY_BOUNDS_MS.length + 1).fill(0);
    let lastMinute = 0;
    let lastHour = 0;
    let errorsLastHour = 0;
    for (const b of this.tenants.get(tenantId) ?? []) {
      if (!b || b.minute > minute || b.minute <= minute - BUCKETS) continue;
      lastHour += b.count;
      errorsLastHour += b.errors;
      b.hist.forEach((n, i) => (hist[i] += n));
      if (b.minute === minute - 1) lastMinute = b.count;
    }
    if (lastHour === 0) return { lastMinute, lastHour, errorsLastHour, p50Ms: null, p95Ms: null };
    return { lastMinute, lastHour, errorsLastHour, p50Ms: percentile(hist, lastHour, 0.5), p95Ms: percentile(hist, lastHour, 0.95) };
  }
}

/** Upper bound of the bucket holding the q-quantile; the +Inf bucket reports the largest finite bound. */
function percentile(hist: number[], total: number, q: number): number {
  const rank = Math.ceil(q * total);
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i];
    if (seen >= rank) return LATENCY_BOUNDS_MS[Math.min(i, LATENCY_BOUNDS_MS.length - 1)];
  }
  return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1];
}

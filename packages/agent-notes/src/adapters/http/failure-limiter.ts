/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Authentication-failure limiter keyed by client IP (R9c). Checked BEFORE the key lookup (`isBlocked`), fed after a
// failed lookup (`recordFailure`), so a brute-force client is stopped without ever reaching the token-hash query.
// In-memory and bounded: the map is attacker-fed (one entry per source address), so it is swept and hard-capped.
import type { TokenBucketConfig } from "./rate-limiter.js";

const SWEEP_INTERVAL_MS = 60_000;
const MAX_ENTRIES = 10_000;

interface State {
  tokens: number;
  at: number;
}

export class FailureLimiter {
  private readonly state = new Map<string, State>();
  private lastSweep: number;

  constructor(
    private readonly config: TokenBucketConfig,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly now: () => number = () => Date.now(),
  ) {
    this.lastSweep = this.now();
  }

  get size(): number {
    return this.state.size;
  }

  private refilled(key: string, nowMs: number): number {
    const s = this.state.get(key);
    if (!s) return this.config.capacity;
    return Math.min(this.config.capacity, s.tokens + Math.max(0, (nowMs - s.at) / 1000) * this.config.refillPerSecond);
  }

  /** True when the client has used up its failure allowance. Does not consume. */
  isBlocked(key: string): boolean {
    return this.refilled(key, this.now()) < 1;
  }

  recordFailure(key: string): void {
    const nowMs = this.now();
    this.sweep(nowMs);
    const tokens = Math.max(0, this.refilled(key, nowMs) - 1);
    this.state.delete(key); // re-insert so Map order tracks recency for the hard cap
    this.state.set(key, { tokens, at: nowMs });
    if (this.state.size > MAX_ENTRIES) {
      const oldest = this.state.keys().next().value;
      if (oldest !== undefined) this.state.delete(oldest);
    }
  }

  /** Seconds until one more failure is allowed; used for `retry_after_s`. */
  retryAfterS(key: string): number {
    const missing = 1 - this.refilled(key, this.now());
    return Math.max(1, Math.ceil(missing / this.config.refillPerSecond));
  }

  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = nowMs;
    const fullMs = (this.config.capacity / this.config.refillPerSecond) * 1000;
    for (const [k, s] of this.state) if (nowMs - s.at >= fullMs) this.state.delete(k);
  }
}

// lexlegis law (low level, pure, time): the per-tenant token buckets of the audit routes (AUDIT_TENANT_LIMIT: config writes and the SIEM test, a burst of 20, one token per hour;
// AUDIT_EXPORT_TENANT_LIMIT: the export, 20 and one per 3 minutes; AUDIT_READ_TENANT_LIMIT: plain reads, 60 and one a second; AUDIT_SIEM_DELETE_TENANT_LIMIT: DELETE siem alone, 20 and one per 10 minutes; docs/tenant-guides/audit-export.md) and the other named buckets built on it.
// The REAL TokenBucketRateLimiter runs on a clock an action moves, next to a model in whole milliseconds (a token costs `1000 / refillPerSecond` ms of refill,
// the bucket holds `capacity` tokens of it), so there is no rounding in the model: the limiter must agree with it exactly, at the hair before and after a
// refill (msPerToken - 1, msPerToken, msPerToken + 1) and after the idle-bucket sweep (every 5 minutes) has run.
// Properties:
//  - every `tryConsume` answers what the model answers, for every key, whatever the clock did;
//  - a fresh key gets exactly `capacity` grants at once, then none until one token of refill has passed;
//  - the grants over any window never exceed the capacity plus the tokens that window refilled;
//  - keys do not affect each other, and the sweep never changes an answer (an evicted key behaves like a fresh one, which is what a full bucket is).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import {
  APIKEY_ISSUE_TENANT_LIMIT, AUDIT_EXPORT_TENANT_LIMIT, AUDIT_READ_TENANT_LIMIT, AUDIT_SIEM_DELETE_TENANT_LIMIT, AUDIT_TENANT_LIMIT, AUTH_EMAIL_LIMIT, AUTH_IP_LIMIT, CONNECTOR_ACTION_TENANT_LIMIT, INVITE_TENANT_LIMIT, LLM_USAGE_EXPORT_TENANT_LIMIT, TokenBucketRateLimiter,
  type TokenBucketConfig,
} from "../packages/accounts/src/adapters/http/rate-limiter.ts";

const CONFIGS: Array<[string, TokenBucketConfig]> = [
  ["audit", AUDIT_TENANT_LIMIT], ["audit", AUDIT_TENANT_LIMIT], ["audit", AUDIT_TENANT_LIMIT], ["auth-ip", AUTH_IP_LIMIT], ["auth-email", AUTH_EMAIL_LIMIT], ["invite", INVITE_TENANT_LIMIT],
  ["api-key", APIKEY_ISSUE_TENANT_LIMIT], ["connector", CONNECTOR_ACTION_TENANT_LIMIT], ["llm-export", LLM_USAGE_EXPORT_TENANT_LIMIT],
  ["audit-export", AUDIT_EXPORT_TENANT_LIMIT], ["audit-read", AUDIT_READ_TENANT_LIMIT], ["audit-siem-delete", AUDIT_SIEM_DELETE_TENANT_LIMIT],
];
const KEYS = ["tenant:a", "tenant:b", "tenant:c"];
const SWEEP_MS = 5 * 60 * 1000;

class AuditRateLimitLaw extends Law {
  limiter!: TokenBucketRateLimiter;
  config!: TokenBucketConfig;
  name = "";
  perToken = 0;
  max = 0;
  clock = 0;
  credit: Record<string, number> = {};
  last: Record<string, number> = {};
  grants: Record<string, Array<number>> = {};
  fresh: Record<string, number> = {};
  violations: string[] = [];
  override runs() { return 120; }
  override maxActions() { return 30; }

  given() {
    this.useBucket(0);
    this.violations = [];
  }

  /** Starts over with a new limiter of one of the configured shapes (the audit bucket is over-represented). */
  private useBucket(i: number) {
    const [name, config] = CONFIGS[i % CONFIGS.length]!;
    this.name = name; this.config = config;
    this.perToken = Math.round(1000 / config.refillPerSecond);
    this.max = config.capacity * this.perToken;
    this.clock = 1_700_000_000_000;
    this.credit = {}; this.last = {}; this.grants = {}; this.fresh = {};
    this.limiter = new TokenBucketRateLimiter(config, () => this.clock, SWEEP_MS);
  }

  private model(key: string): boolean {
    const had = this.credit[key] ?? this.max;
    const credit = Math.min(this.max, had + (this.clock - (this.last[key] ?? this.clock)));
    this.last[key] = this.clock;
    if (credit < this.perToken) { this.credit[key] = credit; return false; }
    this.credit[key] = credit - this.perToken;
    return true;
  }

  actions() {
    const step = (n: number) => [0, 1, this.perToken - 1, this.perToken, this.perToken + 1, SWEEP_MS - 1, SWEEP_MS, SWEEP_MS + 1, this.max, this.max + 1, 2 * this.max][n % 11]!;
    return [
      action("consume", { key: Gen.choice(KEYS), times: Gen.int(1, 6) }, ({ key, times }) => {
        for (let i = 0; i < times; i++) {
          const fresh = this.credit[key] === undefined;
          const want = this.model(key);
          const got = this.limiter.tryConsume(key);
          if (got !== want) this.violations.push(`${this.name} ${key} at +${this.clock}: limiter ${got}, model ${want}`);
          if (got) (this.grants[key] ??= []).push(this.clock);
          if (fresh) this.fresh[key] = this.clock;
        }
      }),
      action("rebucket", { i: Gen.int(0, CONFIGS.length - 1) }, ({ i }) => { this.checkWindow(); this.useBucket(i); }),
      action("advance", { n: Gen.int(0, 10) }, ({ n }) => { this.clock += step(n); }),
      action("drain", { key: Gen.choice(KEYS) }, ({ key }) => {
        // The burst: a fresh or fully refilled key gives exactly `capacity` grants, the next is refused.
        this.clock += this.max;
        let granted = 0;
        for (let i = 0; i < this.config.capacity + 3; i++) { const want = this.model(key); const got = this.limiter.tryConsume(key); if (got !== want) this.violations.push(`${this.name} drain ${key}: limiter ${got}, model ${want}`); if (got) granted++; }
        if (granted !== this.config.capacity) this.violations.push(`${this.name} drain ${key}: ${granted} grants after a full refill, expected ${this.config.capacity}`);
      }),
    ];
  }

  check(c: C) {
    this.checkWindow();
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }

  private checkWindow() {
    // Over the whole life of each key the grants never exceed the capacity plus the whole tokens of refill since the key was first seen.
    for (const [key, times] of Object.entries(this.grants)) {
      const first = this.fresh[key] ?? times[0]!;
      const allowed = this.config.capacity + Math.floor((this.clock - first) / this.perToken);
      if (times.length > allowed) this.violations.push(`${this.name} ${key}: ${times.length} grants, at most ${allowed} allowed in the window`);
    }
    if (this.limiter.bucketCount > KEYS.length) this.violations.push(`${this.limiter.bucketCount} buckets for ${KEYS.length} keys`);
  }
}

lawTest(() => new AuditRateLimitLaw());

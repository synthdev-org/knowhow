// accounts/'s own rate limiter (docs/plans/plan-management-plane.md §2 D3 —
// "Copy the token-bucket *shape* from wiki/src/adapters/http/rate-limiter.ts
// into accounts/adapters/http/ — NEVER import from @knowhow/wiki [...] each
// module hand-rolls shared infra itself"). Mirrors
// packages/wiki/src/adapters/http/rate-limiter.ts's `TokenBucketRateLimiter`
// line for line: a per-key token bucket, deterministic via an injected
// `now()` clock (rule-testing rule 6 — no sleep-based waits in tests).
// In-memory only (v1; no distributed store) — same single-process-deployable
// judgment call wiki's own header comment documents (architecture.md "Bet").
//
// Unlike wiki's ONE default bucket shape, accounts/adapters/http needs FOUR
// independently-tunable buckets (WP3 §3's rate-limit column): a caller may
// starve one (e.g. the invite-tenant bucket) without touching the others.
// So, unlike wiki's `TokenBucketRateLimiter`, this one takes its
// `TokenBucketConfig` as a REQUIRED constructor argument — there is no
// single sensible "the" default here, only four named ones below.

export interface TokenBucketConfig {
  /** Maximum tokens a single key can hold (a burst allowance). */
  capacity: number;
  /** Tokens restored per second. */
  refillPerSecond: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

/** How often `tryConsume` sweeps `buckets` for stale entries (mirrors
 *  packages/wiki/src/adapters/http/rate-limiter.ts's own `DEFAULT_SWEEP_INTERVAL_MS`
 *  — a code-review finding there, ported to packages/connectors/webhook's
 *  own copy, and now here: `buckets` grows one entry per distinct key seen
 *  — IP, email, or tenant id — with no eviction, an unbounded leak in this
 *  module's long-running process as distinct callers accumulate over time.
 *  A full pass over the map is cheap relative to this interval, so gating it
 *  behind an elapsed-time check (rather than sweeping every call) keeps the
 *  common case at its original O(1) cost. */
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Per client IP (docs/plans/plan-management-plane.md WP3): shared across
 * `/register`, `/login`, `/password-reset/*`, `/invitations/accept`,
 * `/csrf` — a burst of 10, refilling one token every 5 seconds. */
export const AUTH_IP_LIMIT: TokenBucketConfig = { capacity: 10, refillPerSecond: 0.2 };

/** Per lowercased email (keyed `email:<value>`), on `/register`, `/login`,
 * `/password-reset/request` — a burst of 5, refilling one token per minute. */
export const AUTH_EMAIL_LIMIT: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 / 60 };

/** Per client IP, on `GET /login-method`. Its own bucket, so the discovery call the login form makes before every
 * submit does not draw from `AUTH_IP_LIMIT`, which `POST /login` shares: a burst of 20, one token per 2 seconds.
 * It still bounds how fast one address can probe which email domains use SSO. */
export const LOGIN_METHOD_IP_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 0.5 };

/** Per client IP plus lowercased email (keyed `email:<ip>:<email>`), on `GET /login-method`; separate from
 * `AUTH_EMAIL_LIMIT` for the same reason: a burst of 10, one token per 30 seconds. */
export const LOGIN_METHOD_EMAIL_LIMIT: TokenBucketConfig = { capacity: 10, refillPerSecond: 1 / 30 };

/** Per tenant (keyed `tenant:<id>`), on `POST /members/invite` (WP4) — bounds
 * email-bombing from a hijacked admin session: a burst of 20, refilling one
 * token every 3 minutes. */
export const INVITE_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 180 };

/** Per client IP, on the invite-link join routes (`POST /join/preview`, `POST
 * /join`; plan-first-run.md Phase 3): a join costs about three requests and
 * colleagues share one office address, so `AUTH_IP_LIMIT` would block them: a
 * burst of 60, refilling one token per second. Per-email `AUTH_EMAIL_LIMIT`
 * still bounds guessing at one account. */
export const JOIN_IP_LIMIT: TokenBucketConfig = { capacity: 60, refillPerSecond: 1 };

/** Per tenant (keyed `tenant:<id>`), on `POST /api-keys` (WP5): a burst of
 * 20, refilling one token per hour. */
export const APIKEY_ISSUE_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 3600 };

/** Per tenant (keyed `tenant:<id>`), on `POST /webhook-tokens`
 * (spec-webhook-connector.md's management-plane token trio) — same shape as
 * `APIKEY_ISSUE_TENANT_LIMIT`, bounding token-issuance from a hijacked admin
 * session: a burst of 20, refilling one token per hour. */
export const WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 3600 };

/** Per tenant (keyed `tenant:<id>`), on the SSO config writes: each save makes the plugin call an admin-supplied
 * IdP URL (discovery), so a burst of 20 refilling one token per hour bounds outbound requests. */
export const SSO_CONFIG_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 3600 };

/** Per tenant (keyed `tenant:<id>`), on the audit config writes (`PUT siem`, `PUT retention`) and the SIEM test (each can make the plugin do outbound work):
 * a burst of 20, refilling one token per hour. Separate from the export and read buckets, so neither can lock an admin out of disabling a SIEM target (`DELETE siem` has its own bucket as well). */
export const AUDIT_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 3600 };

/** Per tenant (keyed `tenant:<id>`), on `DELETE siem` alone: the way to stop pushing events must never be lockable by other admin writes (20 test sends or config saves),
 * so it has its own bucket, a burst of 20, refilling one token per 10 minutes. */
export const AUDIT_SIEM_DELETE_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 600 };

/** Per tenant (keyed `tenant:<id>`), on the NDJSON export only (bulk read, audited): a burst of 20, refilling one token per 3 minutes. */
export const AUDIT_EXPORT_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 180 };

/** Per tenant (keyed `tenant:<id>`), on the plain audit reads (`GET events`, `status`, `siem`, `retention`): generous (a burst of 60, one token a second) so a console
 * polling never notices it, but one admin cannot hold the plugin's read path for every tenant. */
export const AUDIT_READ_TENANT_LIMIT: TokenBucketConfig = { capacity: 60, refillPerSecond: 1 };

/** Per tenant (keyed `tenant:<id>`), on `POST /agent-keys` (spec-agent-notes.md D13):
 * same shape as `APIKEY_ISSUE_TENANT_LIMIT`, a burst of 20, refilling one per hour. */
export const AGENT_KEY_ISSUE_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 3600 };

/** Per tenant (keyed `tenant:<id>`), on `POST /connectors/{instance}/
 * {container}/retry` (WP5) and (WP6) `POST /webhook-containers/{id}/
 * redeliver` — spec-connector-health.md Decision 3: both routes place
 * outbound load on a system outside knowhow's own infrastructure (the
 * connector's source API, or a tenant's own webhook consumer), a risk
 * per-container idempotency alone doesn't bound (it only stops two
 * concurrent attempts on the SAME container, not a hijacked/overzealous
 * admin session sequentially retrying many distinct containers). ONE shared
 * bucket covers both routes (Decision 3: "Both routes are gated by a new
 * tenant-scoped bucket"), not two separate ones. `ClearConnectorQuarantine`
 * is deliberately NOT covered — a single fast idempotent DB field write
 * with no third-party call, the same class of action every other unlimited
 * route in this file already treats this way: a burst of 20, refilling one
 * token every 30 seconds. */
export const CONNECTOR_ACTION_TENANT_LIMIT: TokenBucketConfig = { capacity: 20, refillPerSecond: 1 / 30 };

/** Per acting user (keyed `project-discovery:<tenant>:<user>`), on `GET /project-repo-candidates`
 * (plan-project-onboarding.md Phase 5, S7): the route walks a filesystem under the tenant's roots, so a
 * burst of 5 refilling one token every 6 seconds. Per user, so a member's polling cannot starve an admin. */
export const PROJECT_DISCOVERY_LIMIT: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 / 6 };

/** Per tenant (keyed `tenant:<id>`), on `GET /llm-usage/entries/export.csv`
 * (docs/specs/spec-llm-usage-dashboard.md Decision 3; Assumption A5) — a
 * DIFFERENT threat model than `CONNECTOR_ACTION_TENANT_LIMIT` above (a
 * self-inflicted, repeated-request resource-exhaustion risk against
 * knowhow's own Postgres from cursor-following a large export, not
 * third-party load), so it gets its own bucket rather than reusing that one:
 * a burst of 5, refilling one token every 60 seconds — generous for
 * legitimate use (exporting the same filtered view twice in a minute is a
 * plausible accident) while bounding sustained repeated triggering. The
 * three other `/llm-usage/*` read routes (`summary`/`total-cost`/`entries`)
 * are deliberately unrated-limited — each is a single bounded query
 * (Decision 3). */
export const LLM_USAGE_EXPORT_TENANT_LIMIT: TokenBucketConfig = { capacity: 5, refillPerSecond: 1 / 60 };

/**
 * A real per-key token bucket. `tryConsume` is the ONLY method callers need:
 * it lazily creates a full bucket for a never-seen key, refills proportional
 * to elapsed time since the key's last request, then attempts to take one
 * token. Returns `true` (consumed) or `false` (rate-limited — the caller
 * must respond 429, never proceed to any use-case call).
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  /** Any bucket idle at least this long is guaranteed refilled back to
   *  `capacity` (refill is capped there) — indistinguishable from a
   *  never-seen key, since `tryConsume` lazily recreates an identical full
   *  bucket for one anyway. Safe to evict, never a behavior change. */
  private readonly fullRefillMs: number;
  private lastSweepMs: number;

  constructor(
    private readonly config: TokenBucketConfig,
    private readonly now: () => number = () => Date.now(),
    private readonly sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
  ) {
    this.fullRefillMs = (this.config.capacity / this.config.refillPerSecond) * 1000;
    this.lastSweepMs = this.now();
  }

  /** Exposed for tests/observability only — never read by `tryConsume`'s own
   *  logic. Proves the sweep actually shrinks `buckets` rather than just
   *  trusting the implementation. */
  get bucketCount(): number {
    return this.buckets.size;
  }

  tryConsume(key: string): boolean {
    const nowMs = this.now();
    this.sweepStaleBucketsIfDue(nowMs);

    const existing = this.buckets.get(key);
    const bucket: BucketState = existing ?? { tokens: this.config.capacity, lastRefillMs: nowMs };

    const elapsedSeconds = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
    const refilled = Math.min(this.config.capacity, bucket.tokens + elapsedSeconds * this.config.refillPerSecond);

    if (refilled < 1) {
      this.buckets.set(key, { tokens: refilled, lastRefillMs: nowMs });
      return false;
    }

    this.buckets.set(key, { tokens: refilled - 1, lastRefillMs: nowMs });
    return true;
  }

  private sweepStaleBucketsIfDue(nowMs: number): void {
    if (nowMs - this.lastSweepMs < this.sweepIntervalMs) {
      return;
    }
    this.lastSweepMs = nowMs;
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.lastRefillMs >= this.fullRefillMs) {
        this.buckets.delete(key);
      }
    }
  }
}

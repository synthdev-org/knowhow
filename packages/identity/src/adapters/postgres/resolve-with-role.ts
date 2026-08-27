// Shared resolve-time role-switch helper — used by PgApiKeyStore,
// PgWebhookTokenStore, and PgOAuthClientStore.findByIssuerAndClientId, the
// three resolve-time reads that must run under the least-privilege
// identity_resolution role for infra/ansible/roles/knowhow/templates/grant-
// identity-resolution.sql.j2's EXECUTE-only/no-SELECT grant to be
// structurally meaningful (without switching into the role, the
// connection's ordinary, broader-privileged role never actually exercises
// that restriction). Not a port — an internal implementation detail shared
// within identity/adapters/postgres only.
//
// Falls back to the connection's ordinary role — logged, never thrown —
// when identity_resolution hasn't been provisioned in this environment
// (local dev/CI Postgres instances only ever run this package's own
// migrations, never infra/ansible's role-provisioning playbook).
//
// The SET LOCAL ROLE attempt runs inside its own SAVEPOINT (code-review
// finding): Postgres aborts the ENTIRE transaction on any statement error,
// so a failed SET LOCAL ROLE with nothing to roll back to would poison the
// following SELECT with a 25P02 "current transaction is aborted" error
// instead of falling back gracefully — defeating the whole point of the
// fallback in every environment that hasn't provisioned the role.
//
// Once a pool has been observed NOT to have identity_resolution provisioned,
// that fact is memoized per-pool (code-review finding): without this, every
// resolve in an unprovisioned environment repeated the full BEGIN+SAVEPOINT+
// SET LOCAL ROLE[fails]/ROLLBACK TO SAVEPOINT/SELECT/COMMIT dance — turning
// PgApiKeyStore's and PgWebhookTokenStore's pre-existing single-round-trip
// resolve into 4 round trips per request in every environment that has never
// run infra/ansible's role-provisioning playbook (local dev/CI, per this
// file's own header comment), not just in the ansible-managed deployments
// the role switch actually protects. Once memoized, those environments fall
// straight back to a single query — production, where the role IS
// provisioned, is unaffected and keeps paying the intentional per-request
// cost of enforcing least privilege, now 3 round trips (BEGIN+SAVEPOINT+SET
// LOCAL ROLE combined into one round trip below, code-review finding: this
// used to be 5 — see that combined statement's own comment) rather than
// paying for a raw SELECT's usual 1.
//
// The memoized-false fast path expires after ROLE_RECHECK_INTERVAL_MS
// (code-review finding): a bare permanent memoization never re-attempts the
// role switch for the rest of the process lifetime, so a grant playbook run
// against an already-running pool (rollout ordering, or a DBA fixing
// provisioning drift live) would otherwise leave every resolve on this pool
// running under the connection's broader-privileged role — silently
// defeating least-privilege enforcement until the next restart. Once the TTL
// elapses, the NEXT resolveWithRole call falls through to the full
// SET-LOCAL-ROLE attempt again and re-memoizes whatever it observes, so a
// live provisioning fix self-heals within one interval instead of never.

import type { Counter } from "../../app/metrics-counter.js";
import type { PgPool } from "./pg-pool.js";

// Verified against real Postgres (16-alpine), not assumed: `SET [LOCAL]
// ROLE <nonexistent>` raises 22023 (invalid_parameter_value, guc.c's
// call_string_check_hook), NOT 42704 (undefined_object) — bug found via this
// change's own real-Postgres integration-test run (identity-resolution.
// integration.test.ts's webhook-token-trio case), which surfaced that the
// fallback path this constant drives had never actually fired against real
// Postgres: every prior unit test fabricated a `{code: "42704"}` error by
// hand rather than exercising the real SQLSTATE, so the mismatch was never
// caught. Every environment without identity_resolution provisioned (all of
// local dev/CI) was one real "role not provisioned" case away from an
// unhandled 500 instead of the intended graceful fallback.
const UNDEFINED_OBJECT_SQLSTATE = "22023";
const RESOLUTION_ROLE = "identity_resolution";
const ROLE_SWITCH_SAVEPOINT = "resolve_with_role_switch";
/** How long a memoized "role not provisioned" result is trusted before the
 *  next call re-attempts the real SET LOCAL ROLE switch (see header
 *  comment). 5 minutes bounds the same fast-path/round-trip tradeoff the
 *  memoization itself exists for: frequent enough that a live provisioning
 *  fix is picked up promptly, infrequent enough that an unprovisioned
 *  environment (local dev/CI) still pays the full round-trip cost only
 *  rarely, not on every request. */
const ROLE_RECHECK_INTERVAL_MS = 5 * 60_000;

function isUndefinedObject(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === UNDEFINED_OBJECT_SQLSTATE;
}

export interface ResolveWithRoleDeps {
  /** identity_resolution_role_fallback_total — fires every time a resolve
   *  runs WITHOUT the least-privilege role, including the memoized fast path
   *  below, so a role dropped/revoked after startup (provisioning drift)
   *  shows up as an ongoing metric instead of one buried log line
   *  (code-review finding). Optional/no-op default — same "undefined
   *  disables" convention as JwksOAuthTokenVerifierDeps. */
  roleFallbackCounter?: Counter;
}

interface RoleProvisionState {
  provisioned: boolean;
  /** `Date.now()` when this state was last observed — drives
   *  ROLE_RECHECK_INTERVAL_MS's expiry of the memoized-false fast path. */
  checkedAt: number;
}

const roleProvisionedByPool = new WeakMap<PgPool, RoleProvisionState>();

/** Runs `sql`/`params` as a resolve-time SELECT under `identity_resolution`,
 *  falling back to the connection's ordinary role when that role isn't
 *  provisioned. Runs inside its own BEGIN/COMMIT — SET LOCAL ROLE is only
 *  ever scoped to the current transaction — except on the memoized fallback
 *  fast path, which skips the transaction entirely and expires after
 *  ROLE_RECHECK_INTERVAL_MS (see header comment). */
export async function resolveWithRole<T>(pool: PgPool, sql: string, params: unknown[], deps: ResolveWithRoleDeps = {}): Promise<T[]> {
  const memoized = roleProvisionedByPool.get(pool);
  if (memoized?.provisioned === false && Date.now() - memoized.checkedAt < ROLE_RECHECK_INTERVAL_MS) {
    deps.roleFallbackCounter?.add(1);
    const client = await pool.connect();
    try {
      const { rows } = await client.query<T>(sql, params);
      return rows;
    } finally {
      client.release();
    }
  }

  const client = await pool.connect();
  try {
    try {
      // BEGIN + SAVEPOINT + SET LOCAL ROLE combined into a single round trip
      // (code-review finding: these previously ran as three separate
      // sequential round trips on EVERY resolve, forever, in every
      // environment where the role IS provisioned — production, the hot
      // path this whole mechanism exists to protect, turning a
      // pre-existing single-round-trip resolve into 5). Safe to combine as
      // one multi-statement simple-query string: all three are fixed
      // literal SQL with no caller-supplied values, so there is nothing to
      // parameterize or escape — `sql`/`params` (the only untrusted-shaped
      // input) stay on their own separate parameterized round trip below,
      // never folded into this batch. Postgres runs a simple-query message
      // containing multiple statements as one implicit unit; an error on
      // SET LOCAL ROLE here still leaves BEGIN/SAVEPOINT in effect, exactly
      // as if they'd been sent as three separate statements.
      await client.query(`BEGIN; SAVEPOINT ${ROLE_SWITCH_SAVEPOINT}; SET LOCAL ROLE ${RESOLUTION_ROLE};`);
      roleProvisionedByPool.set(pool, { provisioned: true, checkedAt: Date.now() });
    } catch (err) {
      if (!isUndefinedObject(err)) {
        throw err;
      }
      await client.query(`ROLLBACK TO SAVEPOINT ${ROLE_SWITCH_SAVEPOINT}`);
      roleProvisionedByPool.set(pool, { provisioned: false, checkedAt: Date.now() });
      deps.roleFallbackCounter?.add(1);
      console.warn(
        "identity: identity_resolution role not provisioned in this environment — resolving without least-privilege role switch",
        { role: RESOLUTION_ROLE },
      );
    }
    const { rows } = await client.query<T>(sql, params);
    await client.query("COMMIT");
    return rows;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      // Best-effort rollback — mirrors tenant-scoped.ts's own convention.
    });
    throw err;
  } finally {
    client.release();
  }
}

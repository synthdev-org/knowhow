// plan-knowhow-phase-3.md's "Phase 4 — Cutover" section, its numbered step 0 through step 5 —
// the single most safety-critical deliverable in that plan. This is a standalone script, run via
// `tsx` (root script "cutover:tier1-sso" points here). Not part of any package's importable
// barrel — same carve-out as tools/migrate-oidc-to-tier1-sso.ts and
// apps/server/src/tooling/run-migrations-cli.ts/lint-schema-rls.ts (architecture rule 14 governs
// module public surfaces, not one-off ops/CI tooling like this).
//
// What it does: a ONE-SHOT, ONE-PROCESS state machine that (0) checks single-instance topology,
// (1) enforces apps/server is the sole writer to the three accounts.oidc_* tables, (2) claims an
// atomic local marker file, (3) stops the apps/server container and runs a bounded delta-sync/
// reconciliation retry loop reusing tools/migrate-oidc-to-tier1-sso.ts's own migrateTenant/
// reconcileTenant — never reimplemented, and (4) either completes the cutover (deploy + start) or
// aborts (restart on pre-Phase-4 code), persisting a per-tenant cumulative failure/quarantine
// ledger in tier1_sso.cutover_tenant_status along the way. Step 5 (the list-quarantined-tenants/
// clear-quarantine CLI) is a PARALLEL, separate task inside knowhow-enterprise — this script only
// writes cutover_tenant_status correctly for that CLI to later read/clear.
//
// ROLLBACK: if this deployment's own decision-makers choose to roll back after this script has
// completed, run tools/rollback-orphan-tenant-check.ts FIRST — a tenant that first configured or
// first enabled SSO enforcement AFTER this script's own cutover has no `accounts.oidc_config` row
// for a code rollback to find, which silently defaults their SSO enforcement to off with no
// operator signal. See that script's own header comment and docs/ops/hosting.md's "Rollback after
// a Phase 4 cutover" section for the full design.
//
// ---------------------------------------------------------------------------------------------
// Specific, previously-buggy behaviors this design was corrected to close — restated here so a
// future edit doesn't silently reintroduce any of them (each one is load-bearing to a named test
// below):
//
//   1. Quarantine uses a CUMULATIVE, never-reset-except-by-clear-quarantine failed_attempts
//      counter, never a "consecutive failures" count. A tenant that fails, then reconciles clean,
//      then fails again is quarantined on that SECOND cumulative failure — decideCutoverOutcome
//      below never resets any tenant's counter on a clean invocation; the persisted row is simply
//      never touched when a tenant isn't in that invocation's `stillFailing` set.
//   2. The marker file's check-for-a-leftover-marker and claim-the-marker are the SAME atomic
//      `O_CREAT|O_EXCL` filesystem call (Node's `open(path, "wx")`), never a separate read-then-
//      write — see MarkerFile.tryCreate/claimCutoverMarker below. There is no window in which two
//      invocations can both observe "no marker" and both proceed.
//   3. cutover_completed/cutover_aborted are logged, and ONLY THEN is the corresponding action
//      (startContainer, i.e. either the deploy-and-start on success or the restart-on-old-code on
//      abort) awaited; the marker is deleted only after that awaited call resolves without
//      throwing — see runCutover's ordering below. If startContainer throws, the marker is left
//      in place deliberately (the crash-recovery signal a later invocation's staleness check
//      relies on).
//   4. The marker is a LOCAL FILESYSTEM file (default `/etc/knowhow/cutover_in_progress`,
//      confirmed against infra/ansible/roles/knowhow/defaults/main.yml's real
//      `knowhow_environment_file_path: /etc/knowhow/environment` convention), never a database
//      row, and `apps/server` itself never reads it — this file has no dependency on, and is
//      never imported by, any apps/server composition-root code.
//   5. clear-quarantine (built separately, in knowhow-enterprise) must clear only
//      quarantined_at/quarantine_reason, never failed_attempts. This script's OWN write path is
//      consistent with that invariant: quarantineTenant's SQL below never touches
//      failed_attempts, and incrementFailedAttempts is the ONLY function that ever writes it.
//   6. Sole-writer enforcement (step 1) resolves EFFECTIVE privilege via
//      has_table_privilege(...) PLUS a recursive pg_auth_members membership traversal — never a
//      literal relacl/ACL-string inspection — so it catches both a role that only inherits write
//      access transitively through membership (including NOINHERIT membership, which
//      has_table_privilege alone would miss, since such a role could still `SET ROLE` to gain
//      write access) and a role covered by a predefined role like pg_write_all_data (PG14+) that
//      never appears as a direct grantee. Re-verified on EVERY invocation, not a one-time check.
//   7. The bound is "at most ONE abort per tenant, then quarantined" — never "at most two aborts".
//      decideCutoverOutcome increments a tenant's counter to exactly 2 and quarantines it in the
//      SAME step that would otherwise have caused a second abort for that tenant; it never gets a
//      second chance to abort the deployment.
// ---------------------------------------------------------------------------------------------
//
// Env vars (documented here, this script's own --help — no magic numbers):
//   TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES        default 15 — step 3's bounded polling window,
//                                                    and the "stale marker" age threshold (plus a
//                                                    small fixed buffer, MARKER_STALE_BUFFER_MS).
//   TIER1_CUTOVER_RECONCILE_RETRY_INTERVAL_SECONDS default 30 — step 3's poll interval.
//   TIER1_CUTOVER_APP_SERVER_DB_ROLE               required — apps/server's own DB login role
//                                                    name, used by step 0 (topology check's
//                                                    pg_stat_activity filter) and step 1 (the one
//                                                    role excluded from the sole-writer check).
//   TIER1_CUTOVER_MARKER_PATH                      default /etc/knowhow/cutover_in_progress.
//   TIER1_CUTOVER_CONTAINER_SERVICE_NAME           default "apps-server" — the real
//                                                    docker-compose service name the default
//                                                    ContainerControl shells out against; only
//                                                    ever constructed by main()/the real CLI
//                                                    entry point, never by this repo's own tests.
//   Plus everything tools/migrate-oidc-to-tier1-sso.ts itself requires (reused, not duplicated):
//   TIER1_MIGRATION_SOURCE_PG_*, TIER1_MIGRATION_DEST_PG_*, ACCOUNTS_OIDC_ENCRYPTION_KEY,
//   TIER1_PLUGIN_OIDC_ENCRYPTION_KEY, TIER1_MIGRATION_OPERATOR.
//
// Usage: tsx tools/cutover-tier1-sso.ts --tenant <uuid> [--tenant <uuid> ...]
//        tsx tools/cutover-tier1-sso.ts --tenants-file <path>
//
// Observability: cutover_write_access_check_failed, cutover_tenant_quarantined, cutover_aborted,
// and cutover_topology_check_failed are the four paging-worthy events (on-call's trigger to
// page — see plan-knowhow-phase-3.md's Phase 4 "'Structured log is the alerting hook'" section);
// cutover_resumed_after_interruption and cutover_concurrent_invocation_rejected are NOT — the
// first is an expected recovery-path event, the second is a safety guard working as designed.

import { execFile } from "node:child_process";
import { open, readFile, unlink } from "node:fs/promises";
import { promisify } from "node:util";

import { Pool } from "pg";

import {
  type MigrationKeys,
  type PgConnectionConfig,
  DEST_WRITER_ROLE,
  loadDestConnectionConfigFromEnv,
  loadKeysFromEnv,
  loadOperatorFromEnv,
  loadSourceConnectionConfigFromEnv,
  logEvent,
  migrateTenant,
  parseArgs,
  reconcileTenant,
  safeErrorMessage,
  withRoleScopedTenantTransaction,
} from "./migrate-oidc-to-tier1-sso.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------------------------
// Env / CLI config loading
// ---------------------------------------------------------------------------------------------

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function loadAppServerDbRoleFromEnv(): string {
  return requireEnv("TIER1_CUTOVER_APP_SERVER_DB_ROLE");
}

function loadPositiveNumberFromEnv(varName: string, defaultValue: number): number {
  const raw = process.env[varName];
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${varName} must be a positive number, got "${raw}"`);
  }
  return value;
}

export function loadReconcileTimeoutMsFromEnv(): number {
  return loadPositiveNumberFromEnv("TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES", 15) * 60_000;
}

export function loadReconcilePollIntervalMsFromEnv(): number {
  return loadPositiveNumberFromEnv("TIER1_CUTOVER_RECONCILE_RETRY_INTERVAL_SECONDS", 30) * 1000;
}

export const DEFAULT_MARKER_PATH = "/etc/knowhow/cutover_in_progress";

export function loadMarkerPathFromEnv(): string {
  return process.env.TIER1_CUTOVER_MARKER_PATH ?? DEFAULT_MARKER_PATH;
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/cutover-tier1-sso.ts --tenant <uuid> [--tenant <uuid> ...]",
      "       tsx tools/cutover-tier1-sso.ts --tenants-file <path>",
      "",
      "THIS IS A BRIEF, FULL-SERVICE MAINTENANCE WINDOW, not just an SSO admin outage — the final",
      "  delta-sync fully stops the apps/server container (step 2 below), so every user of this",
      "  deployment is briefly unable to log in or use the product at all for its duration, not",
      "  only SSO admins. See docs/ops/hosting.md's own note on this before scheduling a run.",
      "",
      "HARD PREREQUISITE (step 0) — confirm BEFORE running this script, out of band, that exactly",
      "  ONE instance of apps/server is running against this Postgres instance. True by",
      "  construction for dogfood/managed (docs/ops/hosting.md Decision 1: one host, one",
      "  `docker compose` stack). For a SELF-HOSTED-ENTERPRISE deployment running multiple",
      "  apps/server replicas behind a load balancer for their own HA, this script's own",
      "  pg_stat_activity-based topology check (step 0) is a best-effort corroboration only — it",
      "  cannot detect a second replica that is idle/disconnected at the exact moment of the check,",
      "  and a connection pooler/proxy (e.g. PgBouncer) in front of Postgres can make several real",
      "  replicas present as one client_addr/application_name combination, producing a false",
      "  'single instance' pass. The manual confirmation above remains the PRIMARY control; the",
      "  automated check is corroboration on top of it, not a substitute for it. Running this",
      "  script against a multi-replica deployment without that manual confirmation can leave",
      "  writes from a sibling replica invisible to step 1's sole-writer check, silently defeating",
      "  the atomicity this whole cutover depends on.",
      "",
      "Required env vars: TIER1_MIGRATION_SOURCE_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  TIER1_MIGRATION_DEST_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  ACCOUNTS_OIDC_ENCRYPTION_KEY, TIER1_PLUGIN_OIDC_ENCRYPTION_KEY, TIER1_MIGRATION_OPERATOR,",
      "  TIER1_CUTOVER_APP_SERVER_DB_ROLE.",
      "Optional: TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES (default 15),",
      "  TIER1_CUTOVER_RECONCILE_RETRY_INTERVAL_SECONDS (default 30),",
      "  TIER1_CUTOVER_MARKER_PATH (default /etc/knowhow/cutover_in_progress),",
      "  TIER1_CUTOVER_CONTAINER_SERVICE_NAME (default apps-server).",
      "See this file's own header comment for the full design.",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------------------------
// Step 2 — the atomic marker file. A single `O_CREAT|O_EXCL` syscall claims it; age is read only
// AFTER a failed claim, never used as a substitute for the atomic claim itself.
// ---------------------------------------------------------------------------------------------

export interface MarkerFile {
  /** Atomically creates the marker iff absent. Returns true iff THIS call created it. Must be a
   *  single O_CREAT|O_EXCL-equivalent operation — never a separate exists-check then a write. */
  tryCreate(): Promise<boolean>;
  /** Age of the existing marker in milliseconds, or null if no marker exists (e.g. it was
   *  deleted by another invocation between a failed tryCreate and this call). */
  readAgeMs(): Promise<number | null>;
  /** Deletes the marker. A no-op (never throws) if it's already gone. */
  delete(): Promise<void>;
}

export function createFileMarker(path: string = DEFAULT_MARKER_PATH, now: () => Date = () => new Date()): MarkerFile {
  return {
    async tryCreate() {
      let handle;
      try {
        // "wx" = O_WRONLY | O_CREAT | O_EXCL — fails atomically with EEXIST if the file already
        // exists. One syscall; no separate existence check precedes it.
        handle = await open(path, "wx");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
      try {
        await handle.writeFile(JSON.stringify({ startedAt: now().toISOString() }));
      } finally {
        await handle.close();
      }
      return true;
    },
    async readAgeMs() {
      let content: string;
      try {
        content = await readFile(path, "utf-8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      const parsed = JSON.parse(content) as { startedAt: string };
      return now().getTime() - new Date(parsed.startedAt).getTime();
    },
    async delete() {
      try {
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}

/** A small, fixed buffer added on top of the reconciliation timeout before a marker is considered
 *  stale — headroom for the tail of a poll loop plus the container stop/start calls around it, so
 *  a still-legitimately-running invocation is never mistaken for a dead one right at the boundary. */
export const MARKER_STALE_BUFFER_MS = 2 * 60_000;

export type MarkerClaimResult =
  | { outcome: "claimed"; resumed: false }
  | { outcome: "claimed"; resumed: true; previousMarkerAgeMs: number }
  | { outcome: "rejected" };

export async function claimCutoverMarker(marker: MarkerFile, staleThresholdMs: number): Promise<MarkerClaimResult> {
  const created = await marker.tryCreate();
  if (created) return { outcome: "claimed", resumed: false };

  const ageMs = await marker.readAgeMs();
  if (ageMs !== null && ageMs <= staleThresholdMs) {
    // A genuinely concurrent invocation is already in flight — exit without touching the
    // existing marker (do not delete it; it isn't ours).
    return { outcome: "rejected" };
  }

  // Either the marker vanished between our failed create and this read (a sibling invocation
  // just completed/aborted and deleted it), or it's stale (older than the timeout + buffer) —
  // from a prior invocation that died mid-flight. Either way it's now safe to claim.
  if (ageMs !== null) {
    await marker.delete();
  }
  const retried = await marker.tryCreate();
  if (!retried) {
    // Another invocation raced us to (re)claim it after our observation — treat as a fresh
    // concurrent invocation rather than looping indefinitely.
    return { outcome: "rejected" };
  }
  return ageMs !== null
    ? { outcome: "claimed", resumed: true, previousMarkerAgeMs: ageMs }
    : { outcome: "claimed", resumed: false };
}

// ---------------------------------------------------------------------------------------------
// Step 0 — single-instance topology check (best-effort corroboration, not a guarantee — see this
// function's own doc comment for its two named blind spots).
// ---------------------------------------------------------------------------------------------

// Re-exported for this file's own test import — see tools/query-executor.ts for the
// shape shared with contract-step-gate.ts's Postgres reader factories.
import type { QueryExecutor } from "./query-executor.js";
export type { QueryExecutor };

export interface TopologyConnection {
  clientAddr: string | null;
  applicationName: string | null;
}

export interface TopologyCheckResult {
  ok: boolean;
  connections: TopologyConnection[];
}

const TOPOLOGY_CHECK_SQL = `
  SELECT DISTINCT client_addr::text AS client_addr, application_name
  FROM pg_stat_activity
  WHERE usename = $1
`;

/** Best-effort corroboration only, not a guarantee of single-instance topology — the operator's
 *  own out-of-band confirmation (plan-knowhow-phase-3.md Phase 4 step 0) remains the primary
 *  control. Two known blind spots, stated explicitly rather than left implicit:
 *    1. A second replica that is idle/disconnected at the exact moment of this check holds no
 *       open connection here and will not be caught.
 *    2. A connection pooler/proxy in front of Postgres (e.g. PgBouncer) can make several real
 *       apps/server replicas present as a single client_addr/application_name combination,
 *       producing a false "single instance" pass in exactly the multi-replica scenario this check
 *       exists to catch. */
export async function checkSingleInstanceTopology(
  executor: QueryExecutor,
  appServerDbRole: string,
): Promise<TopologyCheckResult> {
  const { rows } = await executor.query<{ client_addr: string | null; application_name: string | null }>(
    TOPOLOGY_CHECK_SQL,
    [appServerDbRole],
  );
  const connections = rows.map((r) => ({ clientAddr: r.client_addr, applicationName: r.application_name }));
  return { ok: connections.length <= 1, connections };
}

// ---------------------------------------------------------------------------------------------
// Step 1 — sole-writer enforcement on the three accounts.oidc_* tables. Resolves EFFECTIVE
// privilege via has_table_privilege(...) PLUS a recursive pg_auth_members traversal — never a
// literal relacl/ACL-string inspection (see this file's header comment, corrected-bug #6).
// ---------------------------------------------------------------------------------------------

export const OIDC_WRITE_ACCESS_TABLES = [
  "accounts.oidc_config",
  "accounts.oidc_identity",
  "accounts.oidc_login_attempt",
] as const;

// Recursively walks pg_auth_members (member -> every ancestor role it is (even transitively, even
// NOINHERIT) a member of) so a role that could `SET ROLE` its way to write access is caught, not
// only a role whose privilege is currently, automatically inherited. `ancestor.rolname =
// 'pg_write_all_data'` catches PG14+'s predefined table-wide-write role explicitly, since a role
// that is merely a MEMBER of it (regardless of whether has_table_privilege on the member itself
// already resolves true) is exactly the case a literal ACL/relacl inspection would miss.
// `rolname NOT LIKE 'pg\_%'` excludes predefined roles themselves from the reported violator
// list — pg_write_all_data trivially "has" write access to every table by definition; the
// actionable finding is always which non-predefined role is a MEMBER of it, not the predefined
// role's own row.
const WRITE_ACCESS_CHECK_SQL = `
  WITH RECURSIVE membership AS (
    SELECT m.member AS member_oid, m.roleid AS parent_oid
    FROM pg_auth_members m
    UNION ALL
    SELECT mm.member_oid, m.roleid
    FROM membership mm
    JOIN pg_auth_members m ON m.member = mm.parent_oid
  )
  SELECT
    r.rolname AS role,
    (
      has_table_privilege(r.oid, $1, 'INSERT')
      OR has_table_privilege(r.oid, $1, 'UPDATE')
      OR has_table_privilege(r.oid, $1, 'DELETE')
    ) AS direct,
    EXISTS (
      SELECT 1
      FROM membership mm
      JOIN pg_roles ancestor ON ancestor.oid = mm.parent_oid
      WHERE mm.member_oid = r.oid
        AND (
          ancestor.rolname = 'pg_write_all_data'
          OR has_table_privilege(ancestor.oid, $1, 'INSERT')
          OR has_table_privilege(ancestor.oid, $1, 'UPDATE')
          OR has_table_privilege(ancestor.oid, $1, 'DELETE')
        )
    ) AS transitive
  FROM pg_roles r
  WHERE r.rolname <> $2
    AND r.rolname NOT LIKE 'pg\\_%'
  ORDER BY r.rolname
`;

export async function findWriteAccessViolations(
  executor: QueryExecutor,
  table: string,
  ownRole: string,
): Promise<string[]> {
  const { rows } = await executor.query<{ role: string; direct: boolean; transitive: boolean }>(
    WRITE_ACCESS_CHECK_SQL,
    [table, ownRole],
  );
  return rows.filter((r) => r.direct || r.transitive).map((r) => r.role);
}

export interface SoleWriterCheckResult {
  ok: boolean;
  roles: string[];
}

/** Re-verified on EVERY cutover attempt (called fresh each invocation) — never a one-time manual
 *  review standing in for this, per plan-knowhow-phase-3.md Phase 4 step 1. */
export async function checkSoleWriter(executor: QueryExecutor, ownRole: string): Promise<SoleWriterCheckResult> {
  const violations = new Set<string>();
  // The three per-table checks are independent reads against the same
  // executor — no data dependency between them, so run them concurrently
  // rather than serializing Step 1 (re-verified on EVERY cutover attempt,
  // per this function's own doc comment above) into 3x its necessary time.
  const perTableRoles = await Promise.all(
    OIDC_WRITE_ACCESS_TABLES.map((table) => findWriteAccessViolations(executor, table, ownRole)),
  );
  for (const roles of perTableRoles) {
    for (const role of roles) {
      violations.add(role);
    }
  }
  return { ok: violations.size === 0, roles: [...violations].sort() };
}

// ---------------------------------------------------------------------------------------------
// tier1_sso.cutover_tenant_status — the persisted, cumulative failed-attempts/quarantine ledger.
// Every write is scoped by SET LOCAL app.tenant_id (withRoleScopedTenantTransaction, reused from
// migrate-oidc-to-tier1-sso.ts) AND the SQL's own WHERE/VALUES clause reads
// current_setting('app.tenant_id') directly rather than re-binding a second, separately-passed
// tenantId parameter — this is what makes "writes only the row matching the tenant currently
// under SET LOCAL app.tenant_id" true structurally, not just by convention: there is no second
// variable in the SQL that a loop bug (off-by-one, stale loop variable) could desynchronize from
// the transaction's own scope, even though this table carries no RLS backstop
// (migrations/0001_tier1_sso_schema.sql's own comment: deliberately un-RLS'd).
// ---------------------------------------------------------------------------------------------

export interface CutoverTenantStatusStore {
  /** Increments the tenant's CUMULATIVE failed_attempts counter (never reset except by a separate
   *  clear-quarantine tool — never by this script) and returns the new cumulative value. */
  incrementFailedAttempts(tenantId: string): Promise<number>;
  /** Sets quarantined_at/quarantine_reason. MUST NEVER touch failed_attempts — see this file's
   *  header comment, corrected-bug #5. */
  quarantine(tenantId: string, reason: string): Promise<void>;
}

const INCREMENT_FAILED_ATTEMPTS_SQL = `
  INSERT INTO tier1_sso.cutover_tenant_status (tenant_id, failed_attempts)
  VALUES (current_setting('app.tenant_id')::uuid, 1)
  ON CONFLICT (tenant_id) DO UPDATE SET
    failed_attempts = tier1_sso.cutover_tenant_status.failed_attempts + 1,
    updated_at = now()
  RETURNING failed_attempts
`;

// An UPSERT, not a plain UPDATE, so quarantining a tenant that (in principle) has no prior row
// yet still succeeds — but deliberately never sets failed_attempts on the INSERT branch either
// beyond its column default (0), and never references it on the UPDATE branch at all.
const QUARANTINE_TENANT_SQL = `
  INSERT INTO tier1_sso.cutover_tenant_status (tenant_id, quarantined_at, quarantine_reason)
  VALUES (current_setting('app.tenant_id')::uuid, now(), $1)
  ON CONFLICT (tenant_id) DO UPDATE SET
    quarantined_at = now(),
    quarantine_reason = EXCLUDED.quarantine_reason,
    updated_at = now()
`;

export function createPostgresCutoverTenantStatusStore(destPool: Pool): CutoverTenantStatusStore {
  return {
    async incrementFailedAttempts(tenantId) {
      return withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
        const { rows } = await client.query<{ failed_attempts: number }>(INCREMENT_FAILED_ATTEMPTS_SQL);
        return rows[0]!.failed_attempts;
      });
    },
    async quarantine(tenantId, reason) {
      await withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
        await client.query(QUARANTINE_TENANT_SQL, [reason]);
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Step 3 — the bounded delta-sync/reconciliation retry loop. "Attempt" (for the quarantine logic
// in decideCutoverOutcome below) means one WHOLE invocation of this script — i.e. this entire
// bounded polling window — never a single poll; this function's own return value is exactly that
// one-invocation-level result. It reuses migrateTenant/reconcileTenant from
// migrate-oidc-to-tier1-sso.ts directly (imported, not reimplemented) — this IS the "final
// delta-sync", a re-invocation of that script's own reconciliation logic.
// ---------------------------------------------------------------------------------------------

export interface DeltaSyncWindowResult {
  clean: boolean;
  /** Tenant ids that still failed reconciliation once the window ended (empty when clean). */
  stillFailing: string[];
  pollsRun: number;
}

export interface RunDeltaSyncWindowOptions {
  sourcePool: Pool;
  destPool: Pool;
  tenantIds: string[];
  keys: MigrationKeys;
  timeoutMs: number;
  pollIntervalMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function runDeltaSyncWindow(opts: RunDeltaSyncWindowOptions): Promise<DeltaSyncWindowResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? (() => Date.now());
  const deadline = now() + opts.timeoutMs;

  let poll = 0;
  let stillFailing = [...opts.tenantIds];

  // eslint-disable-next-line no-constant-condition
  while (true) {
    poll += 1;
    // Each tenant's migrate+reconcile pair is an independent transaction (same
    // per-tenant-transaction independence rollback-orphan-tenant-check.ts's own checkTenant
    // already relies on for its Promise.all) — running them concurrently rather than one at a
    // time keeps this poll's wall-clock cost from scaling linearly with tenant count, preserving
    // the retry-budget margin the fixed timeoutMs/pollIntervalMs window is meant to provide.
    // Promise.all preserves opts.tenantIds/stillFailing order in its resolved array regardless of
    // per-tenant completion order, so nextStillFailing below stays exactly as deterministic as
    // the previous sequential loop.
    const pollResults = await Promise.all(
      stillFailing.map(async (tenantId) => {
        try {
          await migrateTenant(opts.sourcePool, opts.destPool, tenantId, opts.keys);
        } catch (error) {
          // A copy-step failure this poll still leaves the tenant "not clean" — the reconcileTenant
          // call below is the authoritative pass/fail signal, not migrateTenant's own success; a
          // transient copy error here must not throw out of the whole cutover, only keep this
          // tenant in the still-failing set for this poll.
          logEvent("error", "cutover_tenant_delta_sync_copy_failed", { tenantId, error: safeErrorMessage(error) });
        }
        const result = await reconcileTenant(opts.sourcePool, opts.destPool, tenantId);
        return { tenantId, ok: result.ok };
      }),
    );

    stillFailing = pollResults.filter((result) => !result.ok).map((result) => result.tenantId);
    logEvent("info", "cutover_reconciliation_attempt", { poll, tenantsRemaining: stillFailing });

    if (stillFailing.length === 0) {
      logEvent("info", "cutover_reconciliation_clean", {});
      return { clean: true, stillFailing: [], pollsRun: poll };
    }

    if (now() >= deadline) {
      return { clean: false, stillFailing, pollsRun: poll };
    }

    await sleep(opts.pollIntervalMs);
  }
}

// ---------------------------------------------------------------------------------------------
// Step 4a/4b — the bounded-retry/quarantine decision. A pure function over an injectable store and
// one invocation's DeltaSyncWindowResult, so it is fully unit-testable without a real Postgres or
// a real 15-minute wait (rule-testing.md rule 1/7). See this file's header comment,
// corrected-bugs #1 and #7, for the two specific behaviors this function exists to guarantee.
// ---------------------------------------------------------------------------------------------

export interface CutoverDecision {
  outcome: "completed" | "aborted";
  /** Tenants quarantined THIS invocation (included in cutover_completed's own payload even on the
   *  4b -> 4a "every remaining tenant is clean-or-newly-quarantined" path). */
  quarantinedTenantIds: string[];
  /** Only meaningful when outcome === "aborted": tenants at exactly 1 cumulative failed attempt
   *  (not yet quarantined) that forced this abort. */
  tenantsFailing: string[];
}

export async function decideCutoverOutcome(
  store: CutoverTenantStatusStore,
  window: DeltaSyncWindowResult,
): Promise<CutoverDecision> {
  if (window.clean) {
    return { outcome: "completed", quarantinedTenantIds: [], tenantsFailing: [] };
  }

  // Each tenant's own status-store write is independent (same per-tenant independence
  // reconcileTenant/migrateTenant already rely on for their own Promise.all above) — this only
  // runs once the delta-sync window has already ended unclean, i.e. during the maintenance
  // window with apps-server already stopped, so every second here is outage time
  // (code-review finding, fixed 2026-09-10). Promise.all preserves window.stillFailing's order in
  // the resolved array regardless of per-tenant completion order.
  const perTenantOutcomes = await Promise.all(
    window.stillFailing.map(async (tenantId) => {
      const cumulativeFailedAttempts = await store.incrementFailedAttempts(tenantId);
      if (cumulativeFailedAttempts >= 2) {
        await store.quarantine(
          tenantId,
          `cutover reconciliation failed ${cumulativeFailedAttempts} cumulative attempts`,
        );
        logEvent("error", "cutover_tenant_quarantined", { tenantId });
        return { tenantId, quarantined: true };
      }
      return { tenantId, quarantined: false };
    }),
  );

  const quarantinedTenantIds = perTenantOutcomes.filter((o) => o.quarantined).map((o) => o.tenantId);
  const tenantsFailing = perTenantOutcomes.filter((o) => !o.quarantined).map((o) => o.tenantId);

  if (tenantsFailing.length === 0) {
    // Every remaining tenant is either clean (never entered stillFailing) or newly quarantined —
    // proceed to completion even though this run wasn't fully clean.
    return { outcome: "completed", quarantinedTenantIds, tenantsFailing: [] };
  }

  return { outcome: "aborted", quarantinedTenantIds, tenantsFailing };
}

// ---------------------------------------------------------------------------------------------
// stopContainer/startContainer — injectable collaborators. Tests always fake these; the real
// implementation (createDockerComposeContainerControl) is constructed only by main()/the real CLI
// entry point below, never invoked by this repo's own test suite.
// ---------------------------------------------------------------------------------------------

export interface ContainerControl {
  stop: () => Promise<void>;
  start: () => Promise<void>;
}

export function createDockerComposeContainerControl(
  serviceName: string = process.env.TIER1_CUTOVER_CONTAINER_SERVICE_NAME ?? "apps-server",
): ContainerControl {
  return {
    async stop() {
      await execFileAsync("docker", ["compose", "stop", serviceName]);
    },
    async start() {
      await execFileAsync("docker", ["compose", "up", "-d", serviceName]);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The cohesive state machine — one function, sequential steps, no split across files/functions
// that could lose the atomicity/ordering guarantees the plan depends on. All I/O is behind
// injected collaborators (marker, checkExecutor, stopContainer/startContainer,
// runDeltaSyncWindow, tenantStatusStore), so this function itself is fully unit-testable.
// ---------------------------------------------------------------------------------------------

export interface RunCutoverOptions {
  tenantIds: string[];
  operator: string;
  appServerDbRole: string;
  marker: MarkerFile;
  markerStaleThresholdMs: number;
  checkExecutor: QueryExecutor;
  stopContainer: () => Promise<void>;
  startContainer: () => Promise<void>;
  runDeltaSyncWindow: () => Promise<DeltaSyncWindowResult>;
  tenantStatusStore: CutoverTenantStatusStore;
}

export interface RunCutoverResult {
  outcome:
    | "completed"
    | "aborted"
    | "concurrent_invocation_rejected"
    | "topology_check_failed"
    | "write_access_check_failed";
  exitCode: number;
  quarantinedTenantIds?: string[];
  tenantsFailing?: string[];
  violatingRoles?: string[];
  connections?: TopologyConnection[];
}

export async function runCutover(opts: RunCutoverOptions): Promise<RunCutoverResult> {
  // Step 2 (claimed before step 0, per plan-knowhow-phase-3.md Phase 4 step 2: "at the very start
  // of every invocation, before step 0").
  const claim = await claimCutoverMarker(opts.marker, opts.markerStaleThresholdMs);
  if (claim.outcome === "rejected") {
    logEvent("info", "cutover_concurrent_invocation_rejected", {});
    return { outcome: "concurrent_invocation_rejected", exitCode: 3 };
  }
  if (claim.resumed) {
    logEvent("info", "cutover_resumed_after_interruption", { previousMarkerAgeMs: claim.previousMarkerAgeMs });
  }

  // Step 0.
  const topology = await checkSingleInstanceTopology(opts.checkExecutor, opts.appServerDbRole);
  if (!topology.ok) {
    logEvent("error", "cutover_topology_check_failed", { connections: topology.connections });
    // Nothing was ever stopped/started — safe to release the marker immediately rather than
    // forcing a human to wait out the full staleness window before a corrected re-run.
    await opts.marker.delete();
    return { outcome: "topology_check_failed", exitCode: 1, connections: topology.connections };
  }

  // Step 1.
  const soleWriter = await checkSoleWriter(opts.checkExecutor, opts.appServerDbRole);
  if (!soleWriter.ok) {
    logEvent("error", "cutover_write_access_check_failed", { roles: soleWriter.roles });
    await opts.marker.delete();
    return { outcome: "write_access_check_failed", exitCode: 1, violatingRoles: soleWriter.roles };
  }

  logEvent("info", "cutover_started", { operator: opts.operator, tenantIds: opts.tenantIds });
  await opts.stopContainer();

  // Step 3.
  const window = await opts.runDeltaSyncWindow();

  // Step 4a/4b.
  const decision = await decideCutoverOutcome(opts.tenantStatusStore, window);

  if (decision.outcome === "completed") {
    logEvent("info", "cutover_completed", { quarantinedTenantIds: decision.quarantinedTenantIds });
    await opts.startContainer();
    // Deleted only after startContainer is confirmed to have resolved (corrected-bug #3) — if it
    // throws, this line never runs and the marker is left in place deliberately.
    await opts.marker.delete();
    return { outcome: "completed", exitCode: 0, quarantinedTenantIds: decision.quarantinedTenantIds };
  }

  logEvent("error", "cutover_aborted", { tenantsFailing: decision.tenantsFailing });
  // Same collaborator as the success path — nothing new was ever deployed, so restarting here
  // restores the pre-Phase-4 code exactly.
  await opts.startContainer();
  await opts.marker.delete();
  return {
    outcome: "aborted",
    exitCode: 1,
    tenantsFailing: decision.tenantsFailing,
    quarantinedTenantIds: decision.quarantinedTenantIds,
  };
}

// ---------------------------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`cutover-tier1-sso: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  let keys: MigrationKeys;
  let sourceConfig: PgConnectionConfig;
  let destConfig: PgConnectionConfig;
  let operator: string;
  let appServerDbRole: string;
  let reconcileTimeoutMs: number;
  let reconcilePollIntervalMs: number;
  let markerPath: string;
  try {
    keys = loadKeysFromEnv();
    sourceConfig = loadSourceConnectionConfigFromEnv();
    destConfig = loadDestConnectionConfigFromEnv();
    operator = loadOperatorFromEnv();
    appServerDbRole = loadAppServerDbRoleFromEnv();
    reconcileTimeoutMs = loadReconcileTimeoutMsFromEnv();
    reconcilePollIntervalMs = loadReconcilePollIntervalMsFromEnv();
    markerPath = loadMarkerPathFromEnv();
  } catch (error) {
    console.error(`cutover-tier1-sso: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  const sourcePool = new Pool({ ...sourceConfig, connectionTimeoutMillis: 5000 });
  const destPool = new Pool({ ...destConfig, connectionTimeoutMillis: 5000 });
  const containerControl = createDockerComposeContainerControl();

  try {
    const result = await runCutover({
      tenantIds: args.tenantIds,
      operator,
      appServerDbRole,
      marker: createFileMarker(markerPath),
      markerStaleThresholdMs: reconcileTimeoutMs + MARKER_STALE_BUFFER_MS,
      checkExecutor: destPool,
      stopContainer: containerControl.stop,
      startContainer: containerControl.start,
      runDeltaSyncWindow: () =>
        runDeltaSyncWindow({
          sourcePool,
          destPool,
          tenantIds: args.tenantIds,
          keys,
          timeoutMs: reconcileTimeoutMs,
          pollIntervalMs: reconcilePollIntervalMs,
        }),
      tenantStatusStore: createPostgresCutoverTenantStatusStore(destPool),
    });
    return result.exitCode;
  } finally {
    await sourcePool.end().catch(() => {});
    await destPool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt (or a real docker invocation) at import time —
// same pattern migrate-oidc-to-tier1-sso.ts already uses.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error("cutover-tier1-sso: unexpected failure", err);
    process.exitCode = 1;
  }
}

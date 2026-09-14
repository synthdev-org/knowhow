#!/usr/bin/env node
// plan-knowhow-phase-3.md Phase 5's "Contract step (drop old tables), gated on signals, not just
// elapsed time" bullet — the pre-flight gate for this plan's one deliberately irreversible action
// (dropping accounts.oidc_config/oidc_identity/oidc_login_attempt). Standalone script, run via
// `tsx` (root script "contract-step:gate" points here). Not part of any package's importable
// barrel — same carve-out as tools/migrate-oidc-to-tier1-sso.ts and tools/cutover-tier1-sso.ts
// (architecture rule 14 governs module public surfaces, not one-off ops tooling like this).
//
// ---------------------------------------------------------------------------------------------
// ORDERING — read this before doing anything else with this file or with
// packages/accounts/src/adapters/postgres/migrations/0007_drop_accounts_oidc_tables.sql.
// ---------------------------------------------------------------------------------------------
// This script is a SEPARATE pre-flight an operator runs BEFORE choosing to apply 0007's DROP
// TABLE migration. `migrate:apply`/`runMigrations` (apps/server/src/bootstrap/migrate.ts) applies
// any pending *.sql file it finds in a module's migrations directory, in filename order — but
// 0007 itself now opts out of that default via a `REQUIRES-CONFIRMATION-ENV` marker comment
// (2026-09-09 plan-audit fix — this used to be documented-only, not code-enforced; see 0007's own
// header comment for the corrected design). So the real deployment sequence is:
//   1. Run this script (`pnpm contract-step:gate ...`). It must exit 0.
//   2. Only then, in the SAME operator session, export TIER1_SSO_CONTRACT_STEP_CONFIRMED=true and
//      apply 0007 (e.g. via `migrate:apply`).
// This script does not itself set that env var or invoke `migrate:apply` — it only evaluates the
// four conditions/backup confirmation below and exits 0/non-zero; the human running it is still
// the one who decides to proceed to step 2, but `migrate:apply` will now harmlessly skip 0007
// (logging a structured `migration_confirmation_gate_not_met` warning) rather than silently
// applying the drop if that human forgets, or never gets to, step 2.
//
// ---------------------------------------------------------------------------------------------
// What it checks — plan-knowhow-phase-3.md Phase 5's four conditions, ANDed, plus one human
// confirmation. ALL FIVE must hold or this script refuses (non-zero exit, one line per failing
// condition).
// ---------------------------------------------------------------------------------------------
//   (a) zero `tier1_plugin_load_total{outcome="load_failed"}` events since cutover.
//       This deployment has no real metrics backend to query (confirmed by grepping this repo —
//       no Prometheus/Datadog/etc. client anywhere; see tools/managed-alert-check.ts's own header
//       comment for the same finding re: alerting). `countLoadFailedSinceCutover` is therefore an
//       INJECTABLE collaborator: tests fake it directly; the real CLI entry point below takes the
//       count as an operator-supplied `--load-failed-count-since-cutover <n>` argument, because the
//       operator is expected to have already queried whatever metrics backend this deployment
//       actually uses (e.g. `tier1_plugin_load_total{outcome="load_failed"}` against a future
//       Prometheus/Grafana install) before running this gate. Building that real metrics-backend
//       query integration is out of scope here — see main.ts's own `tier1_plugin_load_total`
//       counter (ADR 0009 Observability) for what such a backend would eventually scrape.
//   (b) `MAX(updated_at)` on every one of accounts.oidc_config/oidc_identity/oidc_login_attempt is
//       older than the Phase 4 cutover timestamp — a REAL, live query against the real tables (see
//       "Old-table watermark queries" below). Not `updated_at` literally on all three: only
//       oidc_config actually has that column (0005). oidc_identity has no update path at all
//       (immutable once inserted — 0006's own header comment), so `created_at` is its correct
//       watermark; oidc_login_attempt is mutable via `markConsumed` (sets `consumed_at`), so
//       `GREATEST(created_at, consumed_at)` is its correct watermark — the exact same per-table
//       watermark reasoning tools/migrate-oidc-to-tier1-sso.ts's own destination-side watermark
//       queries already use, mirrored here against the SOURCE tables instead.
//   (c) at least one full license/billing cycle has elapsed since cutover — `licenseCycleElapsed`
//       is a real, pure, testable function. Cycle length is a config value,
//       DEFAULT_LICENSE_CYCLE_DAYS below (30 days) — a PLACEHOLDER for whatever this deployment's
//       real billing cycle turns out to be (spec-licensing.md does not fix one; nothing in this
//       repo's licensing code exposes a "billing cycle length" today). Override via
//       `TIER1_CONTRACT_GATE_LICENSE_CYCLE_DAYS` / `--license-cycle-days`.
//   (d) zero rows in tier1_sso.cutover_tenant_status with a non-null quarantined_at — a REAL, live,
//       cross-repo query against knowhow-enterprise's tier1_sso schema, same physical Postgres
//       instance (see "Connection model" below).
//   Plus: `selfHostedBackupConfirmed` — an explicit human confirmation input, not something this
//   script can check automatically. docs/ops/hosting.md's nightly `pg_dump` (`infra/ansible/roles/
//   backup/`) only ever runs for the MANAGED environment (that file's own host-capability table:
//   "Backups | ... | nightly `pg_dump` → B2/R2 object storage" listed only under the managed
//   column) — a self-hosted-enterprise deployment has no automated backup this repo provides at
//   all, and "restore from backup" is this irreversible step's only fallback once it runs (this
//   plan's own "Compatibility & rollout" section). There is no query this script could run to
//   verify a self-hosted operator's own backup tooling exists, so it is a required boolean the
//   operator supplies directly (`--self-hosted-backup-confirmed` / `TIER1_CONTRACT_GATE_SELF_
//   HOSTED_BACKUP_CONFIRMED=true`), same as `selfHostedBackupConfirmed` in this file's exported
//   types below.
//
// ---------------------------------------------------------------------------------------------
// Connection model — reused, not reinvented, from tools/migrate-oidc-to-tier1-sso.ts (this task's
// own instruction: "same cross-repo, same-physical-instance connection pattern Phase 3's migration
// script already established").
// ---------------------------------------------------------------------------------------------
// This script imports `loadSourceConnectionConfigFromEnv`/`loadDestConnectionConfigFromEnv` (and
// their TIER1_MIGRATION_SOURCE_PG_*/TIER1_MIGRATION_DEST_PG_* env-var namespace) directly from
// that file rather than re-deriving a third connection convention — both sides physically point at
// the SAME Postgres instance (that file's own header comment: "same physical Postgres instance...
// tier1_sso.oidc_identity's REFERENCES accounts.user(id) FK could not exist at all across two
// different databases"), source = accounts's own schema, dest = knowhow-enterprise's tier1_sso
// schema.
//
// UNLIKE migrateTenant/reconcileTenant/the cutover script's own per-tenant queries, this script's
// two live checks (b, d) are deliberately NOT scoped to one tenant via `SET LOCAL app.tenant_id`,
// and deliberately do NOT downgrade via `SET LOCAL ROLE` to the narrow, RLS-bound
// `tier1_migration_accounts_reader`/`tier1_migration_tier1_sso_writer` roles
// (knowhow-enterprise/sql/grant-migration-roles.sql) — a global "has ANY tenant written to the old
// tables since cutover" / "is ANY tenant still quarantined" question is structurally
// cross-tenant, and RLS + FORCE ROW LEVEL SECURITY (accounts.oidc_config/oidc_identity/
// oidc_login_attempt, 0005/0006) would make a per-tenant-scoped role see zero rows regardless of
// the real answer, producing a false pass. This is the same category of unscoped, whole-instance
// query tools/cutover-tier1-sso.ts's own `checkSingleInstanceTopology`/`checkSoleWriter` already
// run directly against `destPool` with no role downgrade — this script follows that precedent, not
// a new one. The connecting credential behind TIER1_MIGRATION_SOURCE_PG_USER/
// TIER1_MIGRATION_DEST_PG_USER must therefore carry adequate cross-tenant read privilege for these
// two specific checks (e.g. the same elevated operator credential `migrate:apply`/schema-admin
// tooling already uses) — a real, named operational precondition, not silently assumed.
// (tier1_sso.cutover_tenant_status itself carries no RLS at all by design — migrations/
// 0001_tier1_sso_schema.sql's own comment — so condition (d) has no RLS obstacle either way; this
// note is about condition (b) specifically.)
// ---------------------------------------------------------------------------------------------

import { Pool } from "pg";

import { loadDestConnectionConfigFromEnv, loadSourceConnectionConfigFromEnv, logEvent, safeErrorMessage } from "./migrate-oidc-to-tier1-sso.js";

// ---------------------------------------------------------------------------------------------
// Condition (c) — license/billing cycle floor. Pure, real, directly unit-testable.
// ---------------------------------------------------------------------------------------------

/** PLACEHOLDER — see this file's own header comment. Not derived from spec-licensing.md, which
 *  fixes no billing-cycle length; 30 days is a reasonable floor pending the real number. */
export const DEFAULT_LICENSE_CYCLE_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ConditionResult {
  ok: boolean;
  detail: string;
}

/** Condition (c). `cycleDays` defaults to DEFAULT_LICENSE_CYCLE_DAYS but is always threaded through
 *  explicitly by the caller below (never implicitly relied on) so a future real billing-cycle
 *  value is a one-line change at the call site. */
export function evaluateLicenseCycleElapsed(cutoverAt: Date, now: Date, cycleDays: number = DEFAULT_LICENSE_CYCLE_DAYS): ConditionResult {
  const elapsedMs = now.getTime() - cutoverAt.getTime();
  const cycleMs = cycleDays * MS_PER_DAY;
  const ok = elapsedMs >= cycleMs;
  const elapsedDays = Math.floor(elapsedMs / MS_PER_DAY);
  return {
    ok,
    detail: ok
      ? `${elapsedDays} day(s) elapsed since cutover, at least the ${cycleDays}-day floor`
      : `only ${elapsedDays} day(s) elapsed since cutover; floor is ${cycleDays} day(s)`,
  };
}

// ---------------------------------------------------------------------------------------------
// Condition (b) — old-table watermark check. Pure decision function (evaluateOldTablesQuiescent...)
// plus a real Postgres reader (createPostgresOldTableWatermarkReader) below.
// ---------------------------------------------------------------------------------------------

export interface OldTableWatermarks {
  /** MAX(updated_at) across all tenants' rows in accounts.oidc_config, or null if the table is
   *  (or has become) empty. */
  oidcConfigMaxUpdatedAt: Date | null;
  /** MAX(created_at) across all tenants' rows in accounts.oidc_identity — that table's own correct
   *  watermark (immutable once inserted; see this file's header comment). */
  oidcIdentityMaxCreatedAt: Date | null;
  /** MAX(GREATEST(created_at, consumed_at)) across all tenants' rows in
   *  accounts.oidc_login_attempt — that table's own correct watermark (mutable via markConsumed). */
  oidcLoginAttemptMaxActivityAt: Date | null;
}

/** Condition (b): every non-null watermark must be strictly older than `cutoverAt`. An empty table
 *  (null watermark) trivially satisfies its own leg — nothing has ever been written, let alone
 *  since cutover. */
export function evaluateOldTablesQuiescentSinceCutover(watermarks: OldTableWatermarks, cutoverAt: Date): ConditionResult {
  const entries: Array<[string, Date | null]> = [
    ["accounts.oidc_config", watermarks.oidcConfigMaxUpdatedAt],
    ["accounts.oidc_identity", watermarks.oidcIdentityMaxCreatedAt],
    ["accounts.oidc_login_attempt", watermarks.oidcLoginAttemptMaxActivityAt],
  ];
  const offenders = entries.filter(([, watermark]) => watermark !== null && watermark.getTime() >= cutoverAt.getTime());

  if (offenders.length > 0) {
    return {
      ok: false,
      detail: `activity at/after the cutover timestamp on: ${offenders.map(([table]) => table).join(", ")}`,
    };
  }
  return { ok: true, detail: "no old-table activity at/after the cutover timestamp on any of the three tables" };
}

// ---------------------------------------------------------------------------------------------
// Real Postgres collaborators — condition (b) (source: accounts.*) and condition (d) (dest:
// tier1_sso.cutover_tenant_status). QueryExecutor shape shared with cutover-tier1-sso.ts via
// tools/query-executor.ts (a `Pool`/`PoolClient` both satisfy it structurally; tests fake it
// directly), re-exported here for this file's own test import.
// ---------------------------------------------------------------------------------------------

import type { QueryExecutor } from "./query-executor.js";
export type { QueryExecutor };

const SOURCE_OIDC_CONFIG_MAX_UPDATED_AT_SQL = `SELECT MAX(updated_at) AS watermark FROM accounts.oidc_config`;
const SOURCE_OIDC_IDENTITY_MAX_CREATED_AT_SQL = `SELECT MAX(created_at) AS watermark FROM accounts.oidc_identity`;
const SOURCE_OIDC_LOGIN_ATTEMPT_MAX_ACTIVITY_AT_SQL = `SELECT MAX(GREATEST(created_at, consumed_at)) AS watermark FROM accounts.oidc_login_attempt`;

export function createPostgresOldTableWatermarkReader(sourceExecutor: QueryExecutor): () => Promise<OldTableWatermarks> {
  return async () => {
    const [config, identity, loginAttempt] = await Promise.all([
      sourceExecutor.query<{ watermark: Date | null }>(SOURCE_OIDC_CONFIG_MAX_UPDATED_AT_SQL),
      sourceExecutor.query<{ watermark: Date | null }>(SOURCE_OIDC_IDENTITY_MAX_CREATED_AT_SQL),
      sourceExecutor.query<{ watermark: Date | null }>(SOURCE_OIDC_LOGIN_ATTEMPT_MAX_ACTIVITY_AT_SQL),
    ]);
    return {
      oidcConfigMaxUpdatedAt: config.rows[0]?.watermark ?? null,
      oidcIdentityMaxCreatedAt: identity.rows[0]?.watermark ?? null,
      oidcLoginAttemptMaxActivityAt: loginAttempt.rows[0]?.watermark ?? null,
    };
  };
}

const DEST_QUARANTINED_TENANT_COUNT_SQL = `SELECT count(*)::int AS count FROM tier1_sso.cutover_tenant_status WHERE quarantined_at IS NOT NULL`;

export function createPostgresQuarantinedTenantCounter(destExecutor: QueryExecutor): () => Promise<number> {
  return async () => {
    const { rows } = await destExecutor.query<{ count: number }>(DEST_QUARANTINED_TENANT_COUNT_SQL);
    return rows[0]?.count ?? 0;
  };
}

// ---------------------------------------------------------------------------------------------
// The single evaluable gate function — ANDs all four conditions plus the human backup
// confirmation. Fully unit-testable: every collaborator is injected, nothing here does I/O
// directly.
// ---------------------------------------------------------------------------------------------

export interface ContractStepGateOptions {
  /** The Phase 4 cutover timestamp, condition (b)/(c)'s reference point. */
  cutoverAt: Date;
  /** Injectable so tests control "now" without a real clock; defaults to the real wall clock. */
  now?: () => Date;
  /** Condition (c)'s cycle length; defaults to DEFAULT_LICENSE_CYCLE_DAYS. */
  licenseCycleDays?: number;
  /** The one non-automatable input — see this file's header comment. */
  selfHostedBackupConfirmed: boolean;
  /** Condition (a). See this file's header comment for why this is injectable rather than a real
   *  metrics-backend client. */
  countLoadFailedSinceCutover: () => Promise<number>;
  /** Condition (b)'s live read. */
  readOldTableWatermarks: () => Promise<OldTableWatermarks>;
  /** Condition (d)'s live read. */
  countQuarantinedTenants: () => Promise<number>;
}

export interface ContractStepGateResult {
  ok: boolean;
  zeroLoadFailedEvents: ConditionResult;
  oldTablesQuiescentSinceCutover: ConditionResult;
  licenseCycleElapsed: ConditionResult;
  zeroQuarantinedTenants: ConditionResult;
  selfHostedBackupConfirmed: ConditionResult;
}

export async function evaluateContractStepGate(opts: ContractStepGateOptions): Promise<ContractStepGateResult> {
  const now = (opts.now ?? (() => new Date()))();
  const licenseCycleDays = opts.licenseCycleDays ?? DEFAULT_LICENSE_CYCLE_DAYS;

  // The three live reads below hit independent backends (a metrics
  // backend, the source Postgres, and the dest Postgres) with no data
  // dependency between them — run them concurrently rather than
  // serializing, matching this file's own `createPostgresOldTableWatermarkReader`
  // (below), which already `Promise.all`s its own independent sub-queries.
  const [loadFailedCount, watermarks, quarantinedCount] = await Promise.all([
    opts.countLoadFailedSinceCutover(),
    opts.readOldTableWatermarks(),
    opts.countQuarantinedTenants(),
  ]);
  const zeroLoadFailedEvents: ConditionResult =
    loadFailedCount === 0
      ? { ok: true, detail: "0 load_failed events since cutover" }
      : { ok: false, detail: `${loadFailedCount} load_failed event(s) recorded since cutover` };

  const oldTablesQuiescentSinceCutover = evaluateOldTablesQuiescentSinceCutover(watermarks, opts.cutoverAt);

  const licenseCycleElapsed = evaluateLicenseCycleElapsed(opts.cutoverAt, now, licenseCycleDays);

  const zeroQuarantinedTenants: ConditionResult =
    quarantinedCount === 0
      ? { ok: true, detail: "0 tenants quarantined in tier1_sso.cutover_tenant_status" }
      : { ok: false, detail: `${quarantinedCount} tenant(s) still quarantined in tier1_sso.cutover_tenant_status` };

  const selfHostedBackupConfirmed: ConditionResult = opts.selfHostedBackupConfirmed
    ? { ok: true, detail: "operator confirmed an equivalent backup mechanism is in place" }
    : {
        ok: false,
        detail:
          "operator has not confirmed an equivalent backup mechanism is in place (docs/ops/hosting.md's nightly pg_dump covers managed hosting only)",
      };

  const ok =
    zeroLoadFailedEvents.ok &&
    oldTablesQuiescentSinceCutover.ok &&
    licenseCycleElapsed.ok &&
    zeroQuarantinedTenants.ok &&
    selfHostedBackupConfirmed.ok;

  return { ok, zeroLoadFailedEvents, oldTablesQuiescentSinceCutover, licenseCycleElapsed, zeroQuarantinedTenants, selfHostedBackupConfirmed };
}

// ---------------------------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------------------------

interface CliArgs {
  cutoverAt: Date;
  loadFailedCount: number;
  licenseCycleDays?: number;
  selfHostedBackupConfirmed: boolean;
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/contract-step-gate.ts --cutover-at <ISO8601> --load-failed-count-since-cutover <n>",
      "         [--license-cycle-days <n>] [--self-hosted-backup-confirmed]",
      "",
      "Required env vars (same TIER1_MIGRATION_SOURCE_PG_*/TIER1_MIGRATION_DEST_PG_* namespace",
      "  tools/migrate-oidc-to-tier1-sso.ts already uses): TIER1_MIGRATION_SOURCE_PG_DATABASE/_USER",
      "  (+ _HOST/_PORT/_PASSWORD), TIER1_MIGRATION_DEST_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD).",
      "Optional env var overrides: TIER1_CONTRACT_GATE_LICENSE_CYCLE_DAYS,",
      "  TIER1_CONTRACT_GATE_SELF_HOSTED_BACKUP_CONFIRMED=true.",
      "See this file's own header comment for the full design and ordering relative to",
      "packages/accounts/src/adapters/postgres/migrations/0007_drop_accounts_oidc_tables.sql.",
    ].join("\n"),
  );
}

function requireArgValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

export function parseArgs(argv: string[]): CliArgs {
  let cutoverAtRaw: string | undefined;
  let loadFailedCountRaw: string | undefined;
  let licenseCycleDaysRaw: string | undefined;
  let selfHostedBackupConfirmed = process.env.TIER1_CONTRACT_GATE_SELF_HOSTED_BACKUP_CONFIRMED === "true";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cutover-at") {
      cutoverAtRaw = requireArgValue(argv, ++i, "--cutover-at");
    } else if (arg === "--load-failed-count-since-cutover") {
      loadFailedCountRaw = requireArgValue(argv, ++i, "--load-failed-count-since-cutover");
    } else if (arg === "--license-cycle-days") {
      licenseCycleDaysRaw = requireArgValue(argv, ++i, "--license-cycle-days");
    } else if (arg === "--self-hosted-backup-confirmed") {
      selfHostedBackupConfirmed = true;
    } else {
      throw new Error(`Unrecognized argument: ${arg}`);
    }
  }

  if (!cutoverAtRaw) throw new Error("--cutover-at is required");
  const cutoverAt = new Date(cutoverAtRaw);
  if (Number.isNaN(cutoverAt.getTime())) throw new Error(`--cutover-at is not a valid date: "${cutoverAtRaw}"`);

  if (!loadFailedCountRaw) throw new Error("--load-failed-count-since-cutover is required");
  const loadFailedCount = Number(loadFailedCountRaw);
  if (!Number.isFinite(loadFailedCount) || loadFailedCount < 0) {
    throw new Error(`--load-failed-count-since-cutover must be a non-negative number, got "${loadFailedCountRaw}"`);
  }

  const envLicenseCycleDays = process.env.TIER1_CONTRACT_GATE_LICENSE_CYCLE_DAYS;
  const licenseCycleDaysStr = licenseCycleDaysRaw ?? envLicenseCycleDays;
  let licenseCycleDays: number | undefined;
  if (licenseCycleDaysStr !== undefined && licenseCycleDaysStr.trim() !== "") {
    licenseCycleDays = Number(licenseCycleDaysStr);
    if (!Number.isFinite(licenseCycleDays) || licenseCycleDays <= 0) {
      throw new Error(`--license-cycle-days must be a positive number, got "${licenseCycleDaysStr}"`);
    }
  }

  return { cutoverAt, loadFailedCount, licenseCycleDays, selfHostedBackupConfirmed };
}

function logResult(name: string, result: ConditionResult): void {
  logEvent(result.ok ? "info" : "error", "contract_step_gate_condition", { condition: name, ok: result.ok, detail: result.detail });
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`contract-step-gate: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  const sourcePool = new Pool({ ...loadSourceConnectionConfigFromEnv(), connectionTimeoutMillis: 5000 });
  const destPool = new Pool({ ...loadDestConnectionConfigFromEnv(), connectionTimeoutMillis: 5000 });

  try {
    const result = await evaluateContractStepGate({
      cutoverAt: args.cutoverAt,
      licenseCycleDays: args.licenseCycleDays,
      selfHostedBackupConfirmed: args.selfHostedBackupConfirmed,
      countLoadFailedSinceCutover: async () => args.loadFailedCount,
      readOldTableWatermarks: createPostgresOldTableWatermarkReader(sourcePool),
      countQuarantinedTenants: createPostgresQuarantinedTenantCounter(destPool),
    });

    logResult("zero_load_failed_events", result.zeroLoadFailedEvents);
    logResult("old_tables_quiescent_since_cutover", result.oldTablesQuiescentSinceCutover);
    logResult("license_cycle_elapsed", result.licenseCycleElapsed);
    logResult("zero_quarantined_tenants", result.zeroQuarantinedTenants);
    logResult("self_hosted_backup_confirmed", result.selfHostedBackupConfirmed);

    if (result.ok) {
      logEvent("info", "contract_step_gate_passed", {});
      return 0;
    }
    logEvent("error", "contract_step_gate_refused", {});
    return 1;
  } catch (error) {
    console.error(`contract-step-gate: ${safeErrorMessage(error)}`);
    return 1;
  } finally {
    await sourcePool.end().catch(() => {});
    await destPool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt at import time — same pattern
// tools/cutover-tier1-sso.ts/tools/migrate-oidc-to-tier1-sso.ts already use.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error("contract-step-gate: unexpected failure", err);
    process.exitCode = 1;
  }
}

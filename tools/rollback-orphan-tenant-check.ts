#!/usr/bin/env node
// plan-knowhow-phase-3.md Phase 4's "Observability & rollback" mitigation, made real (2026-09-09
// plan-audit fix — this used to be prose only, no implementation). Standalone script, run via
// `tsx` (root script "rollback:orphan-tenant-check" points here). Not part of any package's
// importable barrel — same carve-out as tools/migrate-oidc-to-tier1-sso.ts and
// tools/cutover-tier1-sso.ts (architecture rule 14 governs module public surfaces, not one-off
// ops tooling like this).
//
// ---------------------------------------------------------------------------------------------
// Why this exists — restated from the plan text so this file's purpose is self-contained.
// ---------------------------------------------------------------------------------------------
// A code rollback after Phase 4's cutover restores Phase 2's InRepoSsoProvider, which reads
// `accounts.oidc_config`/`oidc_identity`/`oidc_login_attempt` — the tables `tier1_sso`'s
// equivalents superseded at cutover. Any SSO config change or login made AFTER cutover and
// BEFORE the rollback decision wrote only to `tier1_sso`, never mirrored back. For a tenant that
// already had `accounts.oidc_config` before cutover, this is a "re-enter the latest change"
// inconvenience. But for a tenant that FIRST configured SSO or FIRST enabled `sso_enforced`
// AFTER cutover, `accounts.oidc_config` has NO row for them at all — a rollback then finds
// nothing, and `InRepoSsoProvider` silently defaults `ssoEnforced` to OFF, turning an active
// SSO-only enforcement into open password login with NO operator signal. This is an
// authentication-control regression, not a data-entry inconvenience, and it is silent by
// default.
//
// This script is the mitigation the plan names: before executing any post-cutover rollback, run
// this against every tenant, and treat any tenant it flags as requiring manual attention (either
// re-entering their SSO config by hand, or at minimum notifying them their SSO enforcement may
// have been silently disabled) BEFORE considering the rollback complete.
//
// ---------------------------------------------------------------------------------------------
// What it checks, per tenant.
// ---------------------------------------------------------------------------------------------
// A tenant is ORPHANED if `tier1_sso.oidc_config` has a row for them with `created_at` OR
// `updated_at` after the given cutover timestamp, AND `accounts.oidc_config` has NO row for them
// at all. (A tenant that already had an `accounts.oidc_config` row before cutover is NOT
// orphaned by this definition even if they also changed it post-cutover — that case is the
// milder "re-enter the latest change" inconvenience the plan explicitly distinguishes from the
// silent-regression case this script exists to catch.)
//
// ---------------------------------------------------------------------------------------------
// Access pattern — mirrors tools/migrate-oidc-to-tier1-sso.ts's own "Access pattern" exactly,
// reusing its already-provisioned least-privilege roles rather than requesting a third: this is
// a read-only diagnostic over the SAME two tables that script already has scoped SELECT access
// to (SOURCE_READER_ROLE on `accounts`, DEST_WRITER_ROLE on `tier1_sso` — the latter already
// carries SELECT per that script's own "Access pattern" comment, needed there for its own
// watermark reads). One tenant per `SET LOCAL app.tenant_id` transaction per side (both tables
// carry FORCE ROW LEVEL SECURITY — a role without BYPASSRLS sees zero rows without this scoping),
// never a cross-tenant scan, same isolation guarantee every other operational script in this
// plan uses.
// ---------------------------------------------------------------------------------------------

import { Pool } from "pg";

import {
  DEST_WRITER_ROLE,
  SOURCE_READER_ROLE,
  loadDestConnectionConfigFromEnv,
  loadSourceConnectionConfigFromEnv,
  logEvent,
  parseArgs as parseTenantArgs,
  safeErrorMessage,
  withRoleScopedTenantTransaction,
} from "./migrate-oidc-to-tier1-sso.js";

export interface DestOidcConfigTimestamps {
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Pure decision function — no I/O, directly unit-testable without a real Postgres
 * (docs/rules/rule-testing.md rule 1/7). `destRow` is `null` when `tier1_sso.oidc_config` has no
 * row for this tenant at all (nothing to check — not orphaned, trivially).
 */
export function isOrphanedTenant(sourceRowExists: boolean, destRow: DestOidcConfigTimestamps | null, cutoverAt: Date): boolean {
  if (sourceRowExists || destRow === null) {
    return false;
  }
  return destRow.createdAt > cutoverAt || destRow.updatedAt > cutoverAt;
}

const SOURCE_ROW_EXISTS_SQL = "SELECT 1 AS present FROM accounts.oidc_config WHERE tenant_id = current_setting('app.tenant_id')::uuid";
const DEST_ROW_SQL =
  "SELECT created_at, updated_at FROM tier1_sso.oidc_config WHERE tenant_id = current_setting('app.tenant_id')::uuid";

async function checkSourceRowExists(pool: Pool, tenantId: string): Promise<boolean> {
  return withRoleScopedTenantTransaction(pool, SOURCE_READER_ROLE, tenantId, async (client) => {
    const { rows } = await client.query<{ present: number }>(SOURCE_ROW_EXISTS_SQL);
    return rows.length > 0;
  });
}

async function readDestRow(pool: Pool, tenantId: string): Promise<DestOidcConfigTimestamps | null> {
  return withRoleScopedTenantTransaction(pool, DEST_WRITER_ROLE, tenantId, async (client) => {
    const { rows } = await client.query<{ created_at: Date; updated_at: Date }>(DEST_ROW_SQL);
    const row = rows[0];
    if (!row) return null;
    return { createdAt: row.created_at, updatedAt: row.updated_at };
  });
}

export interface CheckTenantResult {
  tenantId: string;
  orphaned: boolean;
}

/**
 * Checks one tenant against real Postgres — the real-DB wrapper around `isOrphanedTenant`'s pure
 * decision. A per-tenant read failure is logged and treated as "requires manual attention" (fail
 * loud, same posture as this plan's other safety-critical scripts) rather than silently skipped.
 */
export async function checkTenant(sourcePool: Pool, destPool: Pool, tenantId: string, cutoverAt: Date): Promise<CheckTenantResult> {
  try {
    const [sourceRowExists, destRow] = await Promise.all([checkSourceRowExists(sourcePool, tenantId), readDestRow(destPool, tenantId)]);
    return { tenantId, orphaned: isOrphanedTenant(sourceRowExists, destRow, cutoverAt) };
  } catch (error) {
    logEvent("error", "rollback_orphan_tenant_check_read_failed", { tenantId, error: safeErrorMessage(error) });
    // A read failure means this tenant's true state is UNKNOWN, not confirmed-safe — treated as
    // requiring manual attention, same "fail loud, don't assume success" posture the cutover
    // script itself uses throughout Phase 4.
    return { tenantId, orphaned: true };
  }
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/rollback-orphan-tenant-check.ts --cutover-timestamp <ISO-8601> --tenant <uuid> [--tenant <uuid> ...]",
      "       tsx tools/rollback-orphan-tenant-check.ts --cutover-timestamp <ISO-8601> --tenants-file <path>",
      "",
      "Run this BEFORE executing any post-cutover rollback of plan-knowhow-phase-3.md's Phase 4.",
      "Flags any tenant that first configured or first enabled SSO enforcement AFTER the given",
      "  cutover timestamp — a code rollback finds NOTHING for such a tenant in",
      "  accounts.oidc_config and silently defaults ssoEnforced to off, a silent",
      "  authentication-control regression. Treat every flagged tenant as requiring manual",
      "  attention (re-enter their SSO config by hand, or at minimum notify them) BEFORE",
      "  considering the rollback complete. See this file's own header comment for the full design.",
      "",
      "Required env vars: TIER1_MIGRATION_SOURCE_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  TIER1_MIGRATION_DEST_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD) — the SAME two",
      "  least-privilege roles tools/migrate-oidc-to-tier1-sso.ts already uses; no new role is",
      "  provisioned for this script.",
    ].join("\n"),
  );
}

interface CliArgs {
  tenantIds: string[];
  cutoverAt: Date;
}

export function parseArgs(argv: string[]): CliArgs {
  const cutoverIndex = argv.indexOf("--cutover-timestamp");
  if (cutoverIndex === -1 || !argv[cutoverIndex + 1]) {
    throw new Error("--cutover-timestamp <ISO-8601> is required");
  }
  const raw = argv[cutoverIndex + 1]!;
  const cutoverAt = new Date(raw);
  if (Number.isNaN(cutoverAt.getTime())) {
    throw new Error(`--cutover-timestamp is not a valid date: ${raw}`);
  }
  const remaining = [...argv.slice(0, cutoverIndex), ...argv.slice(cutoverIndex + 2)];
  const { tenantIds } = parseTenantArgs(remaining);
  return { tenantIds, cutoverAt };
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`rollback-orphan-tenant-check: ${safeErrorMessage(error)}`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  const sourcePool = new Pool(loadSourceConnectionConfigFromEnv());
  const destPool = new Pool(loadDestConnectionConfigFromEnv());

  try {
    logEvent("info", "rollback_orphan_tenant_check_started", { tenantCount: args.tenantIds.length, cutoverAt: args.cutoverAt.toISOString() });

    const results = await Promise.all(args.tenantIds.map((tenantId) => checkTenant(sourcePool, destPool, tenantId, args.cutoverAt)));
    const orphaned = results.filter((r) => r.orphaned).map((r) => r.tenantId);

    if (orphaned.length > 0) {
      logEvent("error", "rollback_orphan_tenants_found", { tenantIds: orphaned });
      process.exitCode = 1;
      return;
    }

    logEvent("info", "rollback_orphan_tenant_check_clean", { tenantCount: args.tenantIds.length });
  } finally {
    await sourcePool.end();
    await destPool.end();
  }
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    await main();
  } catch (error) {
    console.error("rollback-orphan-tenant-check: unexpected failure", error);
    process.exitCode = 1;
  }
}

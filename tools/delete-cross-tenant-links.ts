#!/usr/bin/env node
// docs/plans/plan-workstream-d.md Phase 2, "Cross-tenant-leakage audit toolchain" — companion
// deletion script to tools/detect-cross-tenant-links.ts. Standalone script, run via `tsx` (root
// script "delete:cross-tenant-links" points here). Not part of any package's importable barrel —
// architecture rule 14 governs module public surfaces, not one-off ops tooling like this.
//
// ---------------------------------------------------------------------------------------------
// Why this exists / when to run it
// ---------------------------------------------------------------------------------------------
// `tools/detect-cross-tenant-links.ts` is a read-only, recurring nightly audit — it only ever
// detects and records a leaked `links` row, never remediates one. This script is the remediation
// half: explicitly invoked per use by an operator after reviewing a real findings file that audit
// script produced, NEVER wired into any scheduler/cron/systemd timer and NEVER wired into any
// composition root. It is a "Rule 11, one-time data migration/remediation scripts" exception
// (`docs/rules/architecture.md`) — the same category as `tools/migrate-oidc-to-tier1-sso.ts`,
// `tools/cutover-tier1-sso.ts`, `tools/rollback-orphan-tenant-check.ts`, and
// `tools/contract-step-gate.ts` — NOT the "standalone recurring read-only audit scripts" category
// the detection script belongs to: this script is a write path, invoked once per remediation
// event, not on a recurring cadence, and that category explicitly excludes any write.
//
// ---------------------------------------------------------------------------------------------
// Never a live re-query — reads exclusively from a --input findings file
// ---------------------------------------------------------------------------------------------
// This script never issues a `SELECT` against `links`/`entities` itself (it holds no grant to do
// so — see "New dedicated Postgres roles" below). It operates entirely from the `--input <path>`
// findings file `tools/detect-cross-tenant-links.ts` already produced: that script's own
// `writeFindingsFile` is the only place under this toolchain's design that ever reads full row
// content back out of `links`. Before acting on it, this script verifies the findings file's
// content against the sha256 checksum in its sibling `<path>.sha256` sidecar (also written by the
// audit script's `writeFindingsFile`) — a stale or hand-edited `--input` file is rejected before
// any mutation, dry-run or real.
//
// ---------------------------------------------------------------------------------------------
// Dry-run by default; --confirm-gated for real deletion
// ---------------------------------------------------------------------------------------------
// Without `--confirm`, this script never opens a Postgres connection at all — it parses args,
// verifies the checksum, loads and groups the findings, and logs the exact per-tenant deletion
// plan it would execute, making zero mutation calls (there is nothing to make them against). Only
// `--confirm` opens the delete-only role's connection pool and performs real work.
//
// ---------------------------------------------------------------------------------------------
// Backup-before-delete is a PRECONDITION, not best-effort
// ---------------------------------------------------------------------------------------------
// For each tenant with flagged rows, this script opens one `SET LOCAL ROLE`/`SET LOCAL
// app.tenant_id`-scoped transaction (`withRoleScopedTenantTransaction`, imported unmodified from
// `tools/migrate-oidc-to-tier1-sso.ts`, same pattern `tools/detect-cross-tenant-links.ts` and
// `tools/rollback-orphan-tenant-check.ts` already use) and, inside it, writes every flagged row's
// full content (taken from the findings file, never a live re-read) to `cross_tenant_link_backup`
// BEFORE issuing the `DELETE`. If any backup write fails, the whole transaction is aborted (the
// thrown error rolls back the transaction, per `withRoleScopedTenantTransaction`'s own contract)
// — that tenant's deletion pass produces zero deletions, `cross_tenant_link_backup_write_failed`
// is logged, and the run continues on to the next tenant rather than aborting entirely (same
// per-tenant failure-isolation posture `tools/detect-cross-tenant-links.ts`'s own `auditTenant`
// uses).
//
// ---------------------------------------------------------------------------------------------
// New dedicated Postgres roles this toolchain needs
// ---------------------------------------------------------------------------------------------
// CODE-REVIEW FIX (2026-09-28): provisioning is now wired into
// `infra/ansible/roles/cross-tenant-audit/` (grant template + a post-deploy
// `ansible.builtin.assert` check, mirroring `identity/`'s `identity_resolution` role), added in
// the same change — not a separate future task anymore, and not performed by this script itself
// either way. Documented here so the provisioning task has one precise, load-bearing source of
// truth for the exact grants each role needs, rather than re-deriving them from this toolchain's
// behavior:
//
//   1. Read-only audit role (`CROSS_TENANT_AUDIT_READER_ROLE` in
//      `tools/detect-cross-tenant-links.ts`, `cross_tenant_audit_reader`): `SELECT` on
//      `entities`, `links`, and `tenancy.tenant` — nothing else. No `DELETE`/`INSERT`/`UPDATE` on
//      any table, non-superuser, non-`BYPASSRLS`.
//   2. Delete-only role (`CROSS_TENANT_DELETE_ROLE` below, `cross_tenant_delete_only`): `DELETE`
//      on `links`, plus column-level `SELECT (id)` on `links` (the minimum Postgres requires to
//      target rows in `DELETE ... WHERE id = ANY($1)` — never a full-row or other-column
//      `SELECT`), plus `INSERT` (never `SELECT`) on `cross_tenant_link_backup`. No broader
//      `SELECT` anywhere, and deliberately NO grant on `tenancy.tenant` at all — unlike the audit
//      role, this role never enumerates tenants; the tenant set it operates over comes entirely
//      from the `--input` findings file's own `tenantId` fields. Non-superuser, non-`BYPASSRLS`.
//
// A post-deploy assert for role 2 should confirm: `DELETE` + `SELECT (id)` on `links` (never a
// full-row/other-column `SELECT`), `INSERT` on `cross_tenant_link_backup` only (never `SELECT`),
// and no grant on `tenancy.tenant` at all.

import { readFileSync } from "node:fs";

import { Pool, type PoolClient } from "pg";

import { type FlaggedLink, computeFindingsChecksum } from "./detect-cross-tenant-links.js";
import {
  type PgConnectionConfig,
  loadConnectionConfigFromEnv as loadPgConnectionConfigFromEnv,
  logEvent,
  safeErrorMessage,
  withRoleScopedTenantTransaction,
} from "./migrate-oidc-to-tier1-sso.js";

// ---------------------------------------------------------------------------------------------
// Role (this script's own — see this file's header comment, "New dedicated Postgres roles").
// ---------------------------------------------------------------------------------------------
export const CROSS_TENANT_DELETE_ROLE = "cross_tenant_delete_only";

// ---------------------------------------------------------------------------------------------
// Config loading (own env-var namespace, architecture rule 13 — deliberately separate from
// `tools/detect-cross-tenant-links.ts`'s `CROSS_TENANT_AUDIT_PG_*` namespace: two different
// roles, two different credentials, never commingled).
// ---------------------------------------------------------------------------------------------

// Code-review fix (2026-09-28): reuses `migrate-oidc-to-tier1-sso.ts`'s own exported
// `PgConnectionConfig`/`requireEnv`/`loadConnectionConfigFromEnv(prefix)` (this file already
// imports several other helpers from that module below) instead of re-declaring an identical
// copy of all three — this thin wrapper is the only thing genuinely specific to this script:
// its own `CROSS_TENANT_DELETE_PG_*` env-var namespace (architecture rule 13 — deliberately
// separate from `tools/detect-cross-tenant-links.ts`'s `CROSS_TENANT_AUDIT_PG_*` namespace: two
// different roles, two different credentials, never commingled).
export type { PgConnectionConfig };

export function loadConnectionConfigFromEnv(): PgConnectionConfig {
  return loadPgConnectionConfigFromEnv("CROSS_TENANT_DELETE_PG");
}

// ---------------------------------------------------------------------------------------------
// CLI parsing — same parseArgs()/printUsage() shape as `tools/migrate-oidc-to-tier1-sso.ts`/
// `tools/rollback-orphan-tenant-check.ts`/`tools/detect-cross-tenant-links.ts`: a dedicated parse
// function that throws on anything unexpected, caught once in main() and paired with printUsage().
// ---------------------------------------------------------------------------------------------

export interface CliArgs {
  inputPath: string;
  confirm: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  let inputPath: string | undefined;
  let confirm = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--input") {
      const value = argv[++i];
      if (!value) throw new Error("--input requires a path argument");
      inputPath = value;
    } else if (arg === "--confirm") {
      confirm = true;
    } else {
      throw new Error(`Unrecognized argument: ${arg} (expected --input <path> [--confirm])`);
    }
  }

  if (!inputPath) {
    throw new Error(
      "--input <path> is required — the findings file tools/detect-cross-tenant-links.ts produced " +
        "(its sibling <path>.sha256 checksum file must also exist alongside it)",
    );
  }

  return { inputPath, confirm };
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/delete-cross-tenant-links.ts --input <path> [--confirm]",
      "",
      "Dry-run by default (no Postgres connection is opened, no mutation is made) — prints the",
      "  per-tenant deletion plan it would execute. Pass --confirm to perform the real deletion.",
      "",
      "--input <path> must be a findings file tools/detect-cross-tenant-links.ts produced, with its",
      "  sibling <path>.sha256 checksum file alongside it — the checksum is verified before any",
      "  action is taken, dry-run or real. This script never re-queries links/entities live.",
      "",
      "Required env vars (only read when --confirm is passed): CROSS_TENANT_DELETE_PG_DATABASE/",
      "  _USER (+ _HOST/_PORT/_PASSWORD). See this file's own header comment for the full design.",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------------------------
// Findings file loading + checksum verification — see this file's own header comment, "Never a
// live re-query".
// ---------------------------------------------------------------------------------------------

export interface FindingsFileContent {
  generatedAt: string;
  findings: FlaggedLink[];
}

/** Thrown when the `--input` file's content doesn't match its sibling `.sha256` checksum file —
 *  the file is stale (from an older audit run) or was hand-edited since it was written. */
export class ChecksumMismatchError extends Error {}

/** Pure — no I/O — so a tampered/stale-file test can construct both strings directly with no
 *  filesystem involved at all. */
export function verifyFindingsChecksum(content: string, checksumFileContent: string): void {
  const expected = checksumFileContent.trim();
  const actual = computeFindingsChecksum(content);
  if (actual !== expected) {
    throw new ChecksumMismatchError(
      `findings file checksum mismatch: checksum file says ${expected}, computed ${actual} from the ` +
        "current file content — the --input file may be stale or hand-edited; re-run the audit " +
        "script and pass its freshest output instead",
    );
  }
}

/** Pure — no I/O — validates the JSON shape only; checksum verification happens separately in
 *  `verifyFindingsChecksum` above so each failure mode has its own precise error/test. */
export function parseFindingsFileContent(content: string): FindingsFileContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`--input file is not valid JSON: ${safeErrorMessage(error)}`);
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { findings?: unknown }).findings)
  ) {
    throw new Error(
      "--input file does not match the expected findings-file shape ({ generatedAt, findings: [...] }) " +
        "produced by tools/detect-cross-tenant-links.ts",
    );
  }
  return parsed as FindingsFileContent;
}

/** Real-filesystem wrapper: reads `inputPath` and its sibling `<inputPath>.sha256`, verifies the
 *  checksum, then parses. Throws (before any mutation, dry-run or real) on a missing file, a
 *  missing checksum sidecar, a checksum mismatch, or an invalid shape. */
export function loadFindingsFile(inputPath: string): FindingsFileContent {
  const content = readFileSync(inputPath, "utf-8");
  const checksumFileContent = readFileSync(`${inputPath}.sha256`, "utf-8");
  verifyFindingsChecksum(content, checksumFileContent);
  return parseFindingsFileContent(content);
}

// ---------------------------------------------------------------------------------------------
// Grouping — pure.
// ---------------------------------------------------------------------------------------------

export function groupFindingsByTenant(findings: readonly FlaggedLink[]): Map<string, FlaggedLink[]> {
  const byTenant = new Map<string, FlaggedLink[]>();
  for (const finding of findings) {
    const existing = byTenant.get(finding.tenantId);
    if (existing) {
      existing.push(finding);
    } else {
      byTenant.set(finding.tenantId, [finding]);
    }
  }
  return byTenant;
}

// ---------------------------------------------------------------------------------------------
// Real deletion — one tenant, one role/tenant-scoped transaction. Backup-before-delete is a
// precondition (see this file's own header comment).
// ---------------------------------------------------------------------------------------------

// No further tenant_id predicate beyond what RLS (scoped by `SET LOCAL app.tenant_id`, set by
// withRoleScopedTenantTransaction) already enforces — same convention
// `detect-cross-tenant-links.ts`'s own anti-join query and `rollback-orphan-tenant-check.ts`'s
// SOURCE_ROW_EXISTS_SQL/DEST_ROW_SQL already use: never a second, redundant `tenant_id = $1`
// predicate that could tempt a future edit into trusting an app-supplied value over RLS.
const DELETE_LINKS_SQL = "DELETE FROM links WHERE id = ANY($1::uuid[])";

/** Code-review fix (2026-09-28): one batched multi-row `INSERT` (built from `flaggedLinks`'
 *  own length, each `row_data` still its own individually-bound `$N::jsonb` parameter — no
 *  Postgres array-literal encoding, so this carries none of that format's string-escaping risk)
 *  instead of one `client.query()` round trip per flagged link. A tenant's real leak backlog can
 *  be large (the whole point of this remediation tool); the previous per-row loop paid one serial
 *  network round trip per row before the single already-batched `DELETE ... WHERE id = ANY($1)`
 *  that follows it. Same all-or-nothing semantics as before: a single combined `INSERT` statement
 *  is naturally all-or-nothing, and still runs inside `withRoleScopedTenantTransaction`'s own
 *  transaction alongside the DELETE, so a backup failure still rolls back the whole tenant with no
 *  DELETE ever issued. */
async function backupAndDeleteTenantLinks(client: PoolClient, tenantId: string, flaggedLinks: readonly FlaggedLink[]): Promise<number> {
  if (flaggedLinks.length > 0) {
    const values = flaggedLinks.map((_link, index) => `($1, 'links', $${index + 2}::jsonb)`).join(", ");
    const insertBackupSql = `INSERT INTO cross_tenant_link_backup (tenant_id, source_table, row_data) VALUES ${values}`;
    const params: unknown[] = [tenantId, ...flaggedLinks.map((link) => JSON.stringify(link))];
    try {
      await client.query(insertBackupSql, params);
    } catch (error) {
      logEvent("error", "cross_tenant_link_backup_write_failed", {
        tenantId,
        linkIds: flaggedLinks.map((link) => link.id),
        error: safeErrorMessage(error),
      });
      // Re-thrown so withRoleScopedTenantTransaction rolls back the whole transaction — the
      // backup write is a precondition for deletion, not best-effort (this file's own header
      // comment). No DELETE for this tenant is ever issued once the backup write has failed.
      throw error;
    }
  }

  const ids = flaggedLinks.map((link) => link.id);
  // CODE-REVIEW FIX (2026-09-28): report the DB's own `rowCount` rather than
  // `flaggedLinks.length` — a findings file whose rows were removed/superseded by another
  // process between generation and `--confirm` would otherwise silently overstate how many
  // links were actually deleted (the checksum only guards the file against tampering relative
  // to itself, never against the underlying rows having since changed in the DB).
  const { rowCount } = await client.query(DELETE_LINKS_SQL, [ids]);
  return rowCount ?? 0;
}

export type TenantDeletionResult =
  | { tenantId: string; ok: true; deletedCount: number }
  | { tenantId: string; ok: false; error: string };

/** Real-DB wrapper around one tenant's backup-then-delete pass — a failure (backup write or
 *  delete) resolves to `ok: false`, never a thrown rejection out of this function, so one tenant's
 *  failure never aborts the run for other tenants (mirrors
 *  `tools/detect-cross-tenant-links.ts`'s own `auditTenant`). */
export async function deleteFlaggedLinksForTenant(pool: Pool, tenantId: string, flaggedLinks: readonly FlaggedLink[]): Promise<TenantDeletionResult> {
  try {
    const deletedCount = await withRoleScopedTenantTransaction(pool, CROSS_TENANT_DELETE_ROLE, tenantId, (client) =>
      backupAndDeleteTenantLinks(client, tenantId, flaggedLinks),
    );
    return { tenantId, ok: true, deletedCount };
  } catch (error) {
    return { tenantId, ok: false, error: safeErrorMessage(error) };
  }
}

/** Sequential, not `Promise.all` — deliberately bounds this operator-invoked script's own
 *  connection-pool usage regardless of how many tenants are in the findings file, same choice
 *  `tools/detect-cross-tenant-links.ts`'s own `runAudit` already made for the identical reason.
 *  `deleteOne` is injected so this loop's own control flow (continue past one tenant's failure) is
 *  directly unit-testable against a fake, with no real Postgres involved. */
export async function runDeletion(
  findingsByTenant: ReadonlyMap<string, readonly FlaggedLink[]>,
  deleteOne: (tenantId: string, flaggedLinks: readonly FlaggedLink[]) => Promise<TenantDeletionResult>,
): Promise<TenantDeletionResult[]> {
  const results: TenantDeletionResult[] = [];
  for (const [tenantId, flaggedLinks] of findingsByTenant) {
    results.push(await deleteOne(tenantId, flaggedLinks));
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// Dry-run plan — pure logging only, no Postgres pool is ever constructed on this path (see this
// file's own header comment, "Dry-run by default").
// ---------------------------------------------------------------------------------------------

function logDryRunPlan(findingsByTenant: ReadonlyMap<string, readonly FlaggedLink[]>): void {
  for (const [tenantId, flaggedLinks] of findingsByTenant) {
    logEvent("info", "cross_tenant_delete_dry_run_plan", {
      tenantId,
      linkIds: flaggedLinks.map((link) => link.id),
      count: flaggedLinks.length,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------------------------

async function main(): Promise<0 | 1 | 2> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`delete-cross-tenant-links: ${safeErrorMessage(error)}`);
    printUsage();
    return 1;
  }

  let findingsFile: FindingsFileContent;
  try {
    findingsFile = loadFindingsFile(args.inputPath);
  } catch (error) {
    console.error(`delete-cross-tenant-links: ${safeErrorMessage(error)}`);
    return 1;
  }

  const findingsByTenant = groupFindingsByTenant(findingsFile.findings);
  const totalLinkCount = findingsFile.findings.length;

  if (findingsByTenant.size === 0) {
    logEvent("info", "cross_tenant_delete_no_findings", { inputPath: args.inputPath });
    return 0;
  }

  if (!args.confirm) {
    // Dry run: zero mutation calls, no Postgres connection opened at all — see this file's own
    // header comment.
    logDryRunPlan(findingsByTenant);
    logEvent("info", "cross_tenant_delete_dry_run_complete", {
      tenantCount: findingsByTenant.size,
      totalLinkCount,
    });
    return 0;
  }

  const config = loadConnectionConfigFromEnv();
  const pool = new Pool({ ...config, connectionTimeoutMillis: 5000 });

  try {
    logEvent("info", "cross_tenant_delete_started", {
      tenantCount: findingsByTenant.size,
      totalLinkCount,
      inputPath: args.inputPath,
    });

    const results = await runDeletion(findingsByTenant, (tenantId, flaggedLinks) => deleteFlaggedLinksForTenant(pool, tenantId, flaggedLinks));

    const failed = results.filter((result): result is Extract<TenantDeletionResult, { ok: false }> => !result.ok);
    const succeeded = results.filter((result): result is Extract<TenantDeletionResult, { ok: true }> => result.ok);
    const totalDeleted = succeeded.reduce((sum, result) => sum + result.deletedCount, 0);

    if (failed.length > 0) {
      logEvent("error", "cross_tenant_delete_tenants_failed", {
        tenantIds: failed.map((result) => result.tenantId),
      });
    }

    logEvent("info", "cross_tenant_delete_complete", {
      tenantCount: findingsByTenant.size,
      succeededTenantCount: succeeded.length,
      failedTenantCount: failed.length,
      totalDeleted,
    });

    return failed.length > 0 ? 2 : 0;
  } finally {
    await pool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt at import time — same pattern
// `tools/detect-cross-tenant-links.ts`/`tools/migrate-oidc-to-tier1-sso.ts` already use.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error("delete-cross-tenant-links: unexpected failure", error);
    process.exitCode = 2;
  }
}

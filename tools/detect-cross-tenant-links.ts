#!/usr/bin/env node
// docs/plans/plan-workstream-d.md Phase 2, "Cross-tenant-leakage audit toolchain". Standalone
// script, run via `tsx` (root script "audit:cross-tenant-links" points here). Not part of any
// package's importable barrel — architecture rule 14 governs module public surfaces, not one-off
// ops tooling like this.
//
// ---------------------------------------------------------------------------------------------
// Why this exists
// ---------------------------------------------------------------------------------------------
// Phase 2 gives `TypeScriptCrossFileResolver` the ability to resolve a bare specifier against
// ANOTHER container's `package.json` name — the first phase capable of producing a real
// cross-container edge, and therefore the first phase capable of producing a real cross-tenant
// leak row if that name-matching ever crosses a tenant boundary it shouldn't. This script is the
// detection half of the mandated audit/remediation toolchain (its companion deletion script,
// `tools/delete-cross-tenant-links.ts`, is a separate, explicitly-invoked, one-time-script
// exception — not built here).
//
// ---------------------------------------------------------------------------------------------
// Architecture rule 11 exception category — "standalone recurring read-only audit scripts"
// ---------------------------------------------------------------------------------------------
// This is the first real instance of `docs/rules/architecture.md`'s "standalone recurring
// read-only audit scripts" exception category (that section already pre-approves this exact
// shape, citing this plan's Phase 2). It reads `entities`/`links`/`tenancy.tenant` directly,
// bypassing `indexing/`'s own `GraphStore`/`DocumentStore` ports, on a permanent nightly cadence
// — accepted because the script's whole purpose is verifying that another module's own RLS/
// data-ownership guarantees actually hold; an audit built from the audited module's own port
// would share whatever bug it's trying to independently catch. Per that category's four
// conditions: (1) strictly read-only — never a write path against `entities`/`links`/
// `tenancy.tenant`, only local findings-file output; (2) uses a dedicated, least-privilege,
// non-superuser, non-`BYPASSRLS` role (`CROSS_TENANT_AUDIT_READER_ROLE` below); (3) every read
// against `links`/`entities` is `SET LOCAL app.tenant_id`-scoped, one tenant per transaction,
// never a cross-tenant scan; (4) never wired into any composition root — the recurring cadence is
// an OS-level cron/systemd timer under `infra/ansible` (not built in this change), invoking this
// script as its own process.
//
// ---------------------------------------------------------------------------------------------
// Tenant enumeration — reuses tenancy/'s existing `TenantLister.listCreatedBefore`, not a new
// `listAll()` port method
// ---------------------------------------------------------------------------------------------
// A single query comparing `tenant_id` values across tenants in one shot is not achievable by a
// non-`BYPASSRLS` role under this codebase's RLS discipline (every relevant table carries `FORCE
// ROW LEVEL SECURITY`) — tenants must be enumerated first, then audited one at a time. Rather than
// hand-rolling a second, ad hoc `SELECT ... FROM tenancy.tenant` here, this script goes through
// `tenancy/`'s own `TenantLister` port. Chosen: widen the EXISTING `listCreatedBefore` call with a
// permissive, far-future cutoff (`ENUMERATE_ALL_TENANTS_CUTOFF` below) rather than adding a new
// `listAll()` sibling method — `listCreatedBefore` already returns every tenant losslessly given a
// cutoff far enough in the future, so a new port method would be a real (if small) widening of
// `TenantLister`'s public surface for a capability the existing one already provides at zero cost.
// This mirrors the exact choice `tools/get-code-language-telemetry.ts` already made for the
// identical need (see that file's own "Tenant enumeration" header comment). `PgTenantLister` does
// NO role-switching of its own (unlike the per-tenant `links`/`entities` reads below) — its query
// runs with whatever role the connecting pool uses verbatim — so the connecting credential must
// already carry (or default to) `SELECT` on `tenancy.tenant`, the same real prerequisite
// `get-code-language-telemetry.ts`'s own dedicated role satisfies for its own `documents` read.
//
// ---------------------------------------------------------------------------------------------
// Access pattern / credentials
// ---------------------------------------------------------------------------------------------
// One Postgres connection pool, own env-var namespace (architecture rule 13):
//
//   CROSS_TENANT_AUDIT_PG_HOST / _PORT / _DATABASE / _USER / _PASSWORD
//     — the connecting login credential. Must already carry (or be a member of, mirroring
//       `migrate-oidc-to-tier1-sso.ts`'s NOLOGIN-role pattern) `CROSS_TENANT_AUDIT_READER_ROLE`'s
//       own grants: `SELECT` on `entities`/`links`/`tenancy.tenant`, nothing else — a dedicated,
//       non-superuser, non-`BYPASSRLS` role, per the exception category's own condition (2) above.
//
// CODE-REVIEW FIX (2026-09-28): provisioning is no longer an interim gap — this role is wired
// into `infra/ansible/roles/cross-tenant-audit/` (grant template + a post-deploy
// `ansible.builtin.assert` check, mirroring `identity/`'s `identity_resolution` role), added in
// the same change. Provisioning still isn't performed by this script itself — that stays the
// Ansible role's job, not this file's — but an operator no longer needs to provision it by hand.
//
// ---------------------------------------------------------------------------------------------
// The anti-join itself
// ---------------------------------------------------------------------------------------------
// Per tenant, inside its own `SET LOCAL app.tenant_id`-scoped transaction
// (`withRoleScopedTenantTransaction`, imported unmodified from `migrate-oidc-to-tier1-sso.ts`),
// this script selects every `links` row belonging to that tenant, `LEFT JOIN`s each row's
// `from_id`/`to_id` against `entities`, and flags any row whose join comes back empty despite a
// non-null referenced id. Under RLS, a `links` row belonging to this tenant but pointing at an
// entity owned by a DIFFERENT tenant produces exactly that shape — the entity exists, but this
// session's RLS scoping (further narrowed to the audit role via `SET LOCAL ROLE`) makes it
// invisible — so the anti-join detects the leak without ever comparing two tenants' `tenant_id`
// values, needing `BYPASSRLS`, or reading the other tenant's actual data. Mirrors
// `tools/rollback-orphan-tenant-check.ts`'s own established shape for detecting an
// RLS-invisible-but-real condition per tenant.
//
// The decision itself — "is this row a leak?" — is a pure, injectable function (`isLeakedLink`,
// below), unit-testable with no database at all: the SQL only ever computes two booleans (whether
// each side's join found a matching row); `isLeakedLink` decides what those booleans mean. `links`
// is polymorphic (`from_type`/`to_type` are plain TEXT, not FK-restricted to `entities` — see
// `0009_create_links.sql`'s own header comment), so a side only counts as a candidate leak when
// its own type is `'entity'` — a link's other, non-entity subject types (should any ever exist)
// are never flagged just because they don't happen to match a row in `entities`.
//
// ---------------------------------------------------------------------------------------------
// Findings file + checksum
// ---------------------------------------------------------------------------------------------
// When any tenant has flagged rows, every flagged row's FULL content (not just its id) is written
// to one findings file under `CROSS_TENANT_FINDINGS_DIR`, permission `0600` — this is
// deliberate: the audit role's own connection, at audit time, is the only place full row content
// is ever read back out from `links` under this toolchain's design (the companion deletion
// script's own role is deliberately restricted to `DELETE` + column-level `SELECT (id)`, so it
// depends entirely on this file to know what to back up before deleting). A sibling `.sha256` file
// records a checksum of the findings file's content, so the (not-yet-built) deletion script can
// reject a stale or hand-edited `--input` file before acting on it.
//
// ---------------------------------------------------------------------------------------------
// Dead-man's-switch liveness
// ---------------------------------------------------------------------------------------------
// `classifyAuditRunOutcome` computes a three-way outcome — `0` clean, `1` real leaks flagged but
// every tenant's own read succeeded (the check itself is healthy), `2` one or more tenant reads
// failed (an untrustworthy run, never reported as merely "found leaks" even if leaks were also
// flagged). `process.exitCode` is set to this value; the wrapper pings
// `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` (same `curl -fsS -m 10 --retry 3 --retry-delay 5`
// mechanism `infra/ansible/roles/backup/templates/backup.sh.j2` already uses) on exit `0` or `1`,
// never `2` — so a genuinely down/misconfigured check is caught by the external monitor's own
// missed-check-in alert instead of being indistinguishable from a healthy sweep. An unconfigured
// ping URL is not an error (same "monitoring not wired up, proceed anyway" posture
// `backup.sh.j2` uses).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Pool } from "pg";

import { PgTenantLister } from "@knowhow/tenancy";

import {
  type PgConnectionConfig,
  loadConnectionConfigFromEnv as loadPgConnectionConfigFromEnv,
  logEvent,
  requireEnv,
  safeErrorMessage,
  withRoleScopedTenantTransaction,
} from "./migrate-oidc-to-tier1-sso.js";

// ---------------------------------------------------------------------------------------------
// Role (this script's own — see this file's header comment, "Access pattern / credentials";
// deliberately NOT one of migrate-oidc-to-tier1-sso.ts's TIER1_MIGRATION_* roles).
// ---------------------------------------------------------------------------------------------
export const CROSS_TENANT_AUDIT_READER_ROLE = "cross_tenant_audit_reader";

// ---------------------------------------------------------------------------------------------
// Config loading (own env-var namespace, architecture rule 13)
// ---------------------------------------------------------------------------------------------

// Code-review fix (2026-09-28): reuses `migrate-oidc-to-tier1-sso.ts`'s own exported
// `PgConnectionConfig`/`requireEnv`/`loadConnectionConfigFromEnv(prefix)` (this file already
// imports several other helpers from that module below) instead of re-declaring an identical
// copy of all three — this thin wrapper is the only thing genuinely specific to this script:
// its own `CROSS_TENANT_AUDIT_PG_*` env-var namespace (architecture rule 13).
export type { PgConnectionConfig };

export function loadConnectionConfigFromEnv(): PgConnectionConfig {
  return loadPgConnectionConfigFromEnv("CROSS_TENANT_AUDIT_PG");
}

/** Required upfront (like every other config value here) even though it's only actually used on
 *  the branch where leaks are found — failing fast before any tenant read starts is preferable to
 *  discovering a missing findings directory only after real leaks have already been detected. */
export function loadFindingsDirFromEnv(): string {
  return requireEnv("CROSS_TENANT_FINDINGS_DIR");
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/detect-cross-tenant-links.ts",
      "",
      "Takes no arguments — always enumerates every tenant via tenancy/'s TenantLister and audits",
      "  each tenant's own links rows for a cross-tenant entity reference. See this file's own",
      "  header comment for the full design.",
      "",
      "Required env vars: CROSS_TENANT_AUDIT_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  CROSS_TENANT_FINDINGS_DIR.",
      "Optional env var: CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL (dead-man's-switch monitoring —",
      "  unset means monitoring is simply not wired up yet, not an error).",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------------------------
// CLI parsing — this script takes no arguments (tenant enumeration is always automatic, via
// TenantLister; see this file's own header comment), but still follows migrate-oidc-to-tier1-
// sso.ts/rollback-orphan-tenant-check.ts's own parseArgs()/printUsage() shape: a dedicated parse
// function that throws on anything unexpected, caught once in main() and paired with printUsage().
// ---------------------------------------------------------------------------------------------

export type CliArgs = Record<string, never>;

export function parseArgs(argv: string[]): CliArgs {
  if (argv.length > 0) {
    throw new Error(`Unrecognized argument(s): ${argv.join(" ")} — this script takes no arguments`);
  }
  return {};
}

// ---------------------------------------------------------------------------------------------
// Tenant enumeration — see this file's own header comment.
// ---------------------------------------------------------------------------------------------

const ENUMERATE_ALL_TENANTS_CUTOFF = new Date("9999-12-31T23:59:59.999Z");

export async function listAllTenantIds(pool: Pool): Promise<string[]> {
  const tenantLister = new PgTenantLister(pool);
  const tenants = await tenantLister.listCreatedBefore(ENUMERATE_ALL_TENANTS_CUTOFF);
  return tenants.map((tenant) => tenant.id);
}

// ---------------------------------------------------------------------------------------------
// The anti-join read + its pure decision function — see this file's own header comment, "The
// anti-join itself".
// ---------------------------------------------------------------------------------------------

// No `$1` tenant_id bind parameter: `current_setting('app.tenant_id')` (set by
// `withRoleScopedTenantTransaction`'s own `SET LOCAL app.tenant_id`) plus this table's `FORCE ROW
// LEVEL SECURITY` policy is what scopes this query to exactly one tenant — the same convention
// `rollback-orphan-tenant-check.ts`'s own SOURCE_ROW_EXISTS_SQL/DEST_ROW_SQL already use, and
// deliberately never a second, redundant `tenant_id = $1` predicate that could tempt a future
// edit into comparing tenant_id values directly instead of relying on RLS.
const SELECT_LINKS_WITH_ENTITY_JOIN_SQL = `
  SELECT
    l.id,
    l.from_type,
    l.from_id,
    l.to_type,
    l.to_id,
    l.rel,
    l.weight,
    l.metadata,
    l.created_at,
    (fe.id IS NOT NULL) AS from_entity_found,
    (te.id IS NOT NULL) AS to_entity_found
  FROM links l
  LEFT JOIN entities fe ON fe.id = l.from_id
  LEFT JOIN entities te ON te.id = l.to_id
`;

interface LinkAntiJoinRow {
  id: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  rel: string;
  weight: number;
  metadata: Record<string, unknown>;
  created_at: string | Date;
  from_entity_found: boolean;
  to_entity_found: boolean;
}

/** Pure input to the leak decision below — deliberately narrower than the full row (only the
 *  fields the decision actually needs), so a test can construct one directly with no SQL/database
 *  involved at all. */
export interface AntiJoinCandidate {
  fromType: string;
  fromId: string | null;
  fromEntityFound: boolean;
  toType: string;
  toId: string | null;
  toEntityFound: boolean;
}

/** A `links` row is flagged when either side's own type is `'entity'`, carries a non-null
 *  referenced id, and that id's own join against `entities` came back empty. Deliberately does
 *  NOT flag a side whose `type` isn't `'entity'` (this table is polymorphic — see this file's own
 *  header comment) just because it happens not to match a row in `entities`; only a genuine
 *  entity reference that RLS is hiding counts as a leak candidate. */
export function isLeakedLink(candidate: AntiJoinCandidate): boolean {
  const fromLeaked = candidate.fromType === "entity" && candidate.fromId !== null && !candidate.fromEntityFound;
  const toLeaked = candidate.toType === "entity" && candidate.toId !== null && !candidate.toEntityFound;
  return fromLeaked || toLeaked;
}

function toAntiJoinCandidate(row: LinkAntiJoinRow): AntiJoinCandidate {
  return {
    fromType: row.from_type,
    fromId: row.from_id,
    fromEntityFound: row.from_entity_found,
    toType: row.to_type,
    toId: row.to_id,
    toEntityFound: row.to_entity_found,
  };
}

/** One flagged row's full content — deliberately the FULL row (not just its id), since this is
 *  the only place under this toolchain's design that ever reads it back out (see this file's own
 *  header comment, "Findings file + checksum"). */
export interface FlaggedLink {
  tenantId: string;
  id: string;
  fromType: string;
  fromId: string;
  toType: string;
  toId: string;
  rel: string;
  weight: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

function toFlaggedLink(row: LinkAntiJoinRow, tenantId: string): FlaggedLink {
  return {
    tenantId,
    id: row.id,
    fromType: row.from_type,
    fromId: row.from_id,
    toType: row.to_type,
    toId: row.to_id,
    rel: row.rel,
    weight: row.weight,
    metadata: row.metadata,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/** One tenant's real read: `SET LOCAL ROLE`/`SET LOCAL app.tenant_id`-scoped (via
 *  `withRoleScopedTenantTransaction`, imported unmodified from `migrate-oidc-to-tier1-sso.ts`),
 *  then the anti-join SQL above, filtered through the pure `isLeakedLink` decision. */
export async function queryFlaggedLinksForTenant(pool: Pool, tenantId: string): Promise<FlaggedLink[]> {
  return withRoleScopedTenantTransaction(pool, CROSS_TENANT_AUDIT_READER_ROLE, tenantId, async (client) => {
    const { rows } = await client.query<LinkAntiJoinRow>(SELECT_LINKS_WITH_ENTITY_JOIN_SQL);
    return rows.filter((row) => isLeakedLink(toAntiJoinCandidate(row))).map((row) => toFlaggedLink(row, tenantId));
  });
}

// ---------------------------------------------------------------------------------------------
// Failure isolation — one tenant's read failing must never abort the whole run. Mirrors
// `tools/rollback-orphan-tenant-check.ts`'s own checkTenant/isOrphanedTenant extraction and
// `tools/get-code-language-telemetry.ts`'s own collectLanguageDistributionReport: the DB-touching
// wrapper (queryFlaggedLinksForTenant above) is swapped for a fake in tests, so this function's
// own control flow — continue past a rejection, log it, never abort the run — is exercised with
// no real Postgres involved.
// ---------------------------------------------------------------------------------------------

export type TenantAuditResult =
  | { tenantId: string; ok: true; flaggedLinks: FlaggedLink[] }
  | { tenantId: string; ok: false; error: string };

/** Real-DB wrapper around one tenant's read — a read failure resolves to `ok: false`, never a
 *  thrown rejection out of this function, and is logged immediately under its own event
 *  (`cross_tenant_leak_check_tenant_failed`) rather than only surfacing in the end-of-run
 *  summary. */
export async function auditTenant(pool: Pool, tenantId: string): Promise<TenantAuditResult> {
  try {
    const flaggedLinks = await queryFlaggedLinksForTenant(pool, tenantId);
    return { tenantId, ok: true, flaggedLinks };
  } catch (error) {
    const message = safeErrorMessage(error);
    logEvent("error", "cross_tenant_leak_check_tenant_failed", { tenantId, error: message });
    return { tenantId, ok: false, error: message };
  }
}

/** Sequential, not `Promise.all` — deliberately bounds this recurring job's own connection-pool
 *  usage regardless of how many tenants exist, the same choice `get-code-language-telemetry.ts`'s
 *  own `collectLanguageDistributionReport` already made for the identical reason (this is a
 *  nightly cron job, not a latency-sensitive request path). `auditOne` is injected so this loop's
 *  own control flow is directly unit-testable against a fake, with no real Postgres involved. */
export async function runAudit(
  tenantIds: readonly string[],
  auditOne: (tenantId: string) => Promise<TenantAuditResult>,
): Promise<TenantAuditResult[]> {
  const results: TenantAuditResult[] = [];
  for (const tenantId of tenantIds) {
    results.push(await auditOne(tenantId));
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// Dead-man's-switch outcome classification — see this file's own header comment.
// ---------------------------------------------------------------------------------------------

/** `0` clean (no leaks, no read failures); `1` real leaks flagged but every tenant's own read
 *  succeeded (the check itself is healthy); `2` one or more tenant reads failed — an untrustworthy
 *  run, never reported as merely "found leaks" even when leaks were also flagged in the same
 *  run. */
export function classifyAuditRunOutcome(flaggedTenantCount: number, tenantFailureCount: number): 0 | 1 | 2 {
  if (tenantFailureCount > 0) return 2;
  if (flaggedTenantCount > 0) return 1;
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Findings file + checksum — see this file's own header comment.
// ---------------------------------------------------------------------------------------------

export function computeFindingsChecksum(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export interface FindingsFileResult {
  filePath: string;
  checksumFilePath: string;
  checksum: string;
}

/** Writes one findings file covering every flagged row from every flagged tenant this run, plus a
 *  sibling `.sha256` checksum file, both `0600`. `mode: 0o600` on `writeFileSync` sets the
 *  permission at creation, subject to umask; the explicit `chmodSync` right after guarantees the
 *  final mode regardless of the process's umask (mirrors `infra/ansible/roles/backup`'s own
 *  explicit `mode: "0600"` template task — never left to an ambient default). Does not create
 *  `dir` itself — an absent findings directory is a real misconfiguration this script fails loud
 *  on (via the real `writeFileSync` ENOENT), not something to paper over with a silent `mkdir
 *  -p`. */
export function writeFindingsFile(
  dir: string,
  findings: readonly FlaggedLink[],
  now: () => Date = () => new Date(),
): FindingsFileResult {
  const generatedAt = now();
  const timestamp = generatedAt.toISOString().replace(/[:.]/g, "-");
  const filePath = join(dir, `cross-tenant-links-${timestamp}.json`);
  const checksumFilePath = `${filePath}.sha256`;

  const content = JSON.stringify({ generatedAt: generatedAt.toISOString(), findings }, null, 2);
  const checksum = computeFindingsChecksum(content);

  writeFileSync(filePath, content, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  writeFileSync(checksumFilePath, `${checksum}\n`, { mode: 0o600 });
  chmodSync(checksumFilePath, 0o600);

  return { filePath, checksumFilePath, checksum };
}

// ---------------------------------------------------------------------------------------------
// Healthcheck ping — same `curl -fsS -m 10 --retry 3 --retry-delay 5` mechanism
// `backup.sh.j2` already uses. `spawnCurl` is injected (defaulting to the real `curl` invocation)
// so this is directly unit-testable without shelling out to a real `curl` binary in tests.
// ---------------------------------------------------------------------------------------------

export type SpawnCurl = (url: string) => { status: number | null };

const defaultSpawnCurl: SpawnCurl = (url) => {
  const result = spawnSync("curl", ["-fsS", "-m", "10", "--retry", "3", "--retry-delay", "5", "-o", "/dev/null", url]);
  return { status: result.status };
};

/** An unconfigured `url` is not an error — same "monitoring not wired up, proceed anyway" posture
 *  `backup.sh.j2` uses. */
export function pingHealthcheck(url: string | undefined, spawnCurl: SpawnCurl = defaultSpawnCurl): void {
  if (!url) {
    logEvent("info", "cross_tenant_audit_healthcheck_not_configured", {});
    return;
  }
  const { status } = spawnCurl(url);
  if (status !== 0) {
    logEvent("error", "cross_tenant_audit_healthcheck_ping_failed", { status });
  }
}

// ---------------------------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------------------------

async function main(): Promise<0 | 1 | 2> {
  try {
    parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`detect-cross-tenant-links: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  let config: PgConnectionConfig;
  let findingsDir: string;
  try {
    config = loadConnectionConfigFromEnv();
    findingsDir = loadFindingsDirFromEnv();
  } catch (error) {
    console.error(`detect-cross-tenant-links: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  const pool = new Pool({ ...config, connectionTimeoutMillis: 5000 });

  try {
    logEvent("info", "cross_tenant_leak_check_started", {});

    const tenantIds = await listAllTenantIds(pool);
    const results = await runAudit(tenantIds, (tenantId) => auditTenant(pool, tenantId));

    const flaggedResults = results.filter(
      (result): result is Extract<TenantAuditResult, { ok: true }> => result.ok && result.flaggedLinks.length > 0,
    );
    const tenantFailureCount = results.filter((result) => !result.ok).length;
    const flaggedTenantCount = flaggedResults.length;

    if (flaggedTenantCount > 0) {
      for (const result of flaggedResults) {
        // error severity, kebab-case — deliberately inconsistent casing with the snake_case
        // events elsewhere in this file; see this plan's own "Observability & rollback" note for
        // why (matches this workstream's other resolver events).
        logEvent("error", "cross-tenant-leak-detected", {
          tenantId: result.tenantId,
          flaggedLinkCount: result.flaggedLinks.length,
          flaggedLinkIds: result.flaggedLinks.map((link) => link.id),
        });
      }

      const allFlaggedLinks = flaggedResults.flatMap((result) => result.flaggedLinks);
      const { filePath, checksumFilePath, checksum } = writeFindingsFile(findingsDir, allFlaggedLinks);
      logEvent("info", "cross_tenant_leak_findings_written", {
        filePath,
        checksumFilePath,
        checksum,
        findingCount: allFlaggedLinks.length,
      });
    }

    if (flaggedTenantCount === 0 && tenantFailureCount === 0) {
      logEvent("info", "cross_tenant_leak_check_clean", { tenantCount: tenantIds.length });
    }

    const outcome = classifyAuditRunOutcome(flaggedTenantCount, tenantFailureCount);

    if (outcome === 0 || outcome === 1) {
      pingHealthcheck(process.env.CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL);
    }

    return outcome;
  } finally {
    await pool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt at import time — same pattern
// `tools/migrate-oidc-to-tier1-sso.ts`/`tools/get-code-language-telemetry.ts` already use.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error("detect-cross-tenant-links: unexpected failure", err);
    // An uncaught top-level failure is, by definition, an untrustworthy run — same `2` outcome
    // classifyAuditRunOutcome would return for any tenant read failure.
    process.exitCode = 2;
  }
}

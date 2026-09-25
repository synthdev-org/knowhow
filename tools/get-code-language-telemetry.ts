#!/usr/bin/env node
// docs/plans/plan-extend-graph.md Phase 6, "Build minimal queryable per-tenant, per-language
// code-corpus telemetry" (Workstream B, part 2 — shared with Workstream C's later usage-ranking
// read, Phase 8). Standalone script, run via `tsx` (root script "report:code-language-telemetry"
// points here). Not part of any package's importable barrel — same carve-out as
// tools/migrate-oidc-to-tier1-sso.ts and its siblings (architecture rule 14 governs module public
// surfaces, not one-off ops/reporting tooling like this).
//
// What it does: enumerates every tenant, then for each one calls indexing/'s
// `DocumentStore.getCodeLanguageDistribution(tenantID)` (via the real, unmodified
// `PgDocumentStore` adapter exported from `@knowhow/indexing`) and prints a per-tenant,
// per-language document-count report. Read-only, idempotent, safe to run any number of times.
//
// ---------------------------------------------------------------------------------------------
// NOT a rule-11 exception (architecture.md's documented-exceptions list)
// ---------------------------------------------------------------------------------------------
// Unlike `tools/detect-cross-tenant-links.ts` (a different, later phase of this same plan), this
// script never reads `documents` directly — every byte of tenant data it touches crosses
// indexing/'s own `DocumentStore` port, via a real `PgDocumentStore` instance (see
// `asSingleConnectionPgPool` below for how that's wired through this script's own
// role/tenant-scoped connection without re-deriving indexing/'s adapter internals). It must not be
// added to architecture.md's rule-11 exception list.
//
// ---------------------------------------------------------------------------------------------
// Credentials / privilege scope
// ---------------------------------------------------------------------------------------------
// A new, dedicated, non-superuser, non-BYPASSRLS Postgres role — the same class of role every
// rule-11 exception script in this repo uses — scoped to SELECT on `documents` AND SELECT on
// `tenancy.tenant` (tenant enumeration below, via `TenantLister.listCreatedBefore`, issues a
// plain, unscoped query against that unRLS'd table: a role with SELECT on `documents` alone would
// fail on the very first step of every run). Own env-var namespace (architecture rule 13 — never
// reuses tools/migrate-oidc-to-tier1-sso.ts's TIER1_MIGRATION_* namespace, which is
// OIDC/tier1-sso-specific):
//
//   CODE_LANGUAGE_TELEMETRY_PG_HOST / _PORT / _DATABASE / _USER / _PASSWORD
//     — the connecting login credential. `TenantLister`'s tenant-enumeration query runs with NO
//       SET LOCAL ROLE at all (see below) — it uses whatever role this pool connects as verbatim
//       — so this connecting credential must already carry (or default to) the dedicated role's
//       own grants. The simplest provisioning shape: make CODE_LANGUAGE_TELEMETRY_PG_USER the
//       dedicated role itself (a plain LOGIN role granted SELECT on `documents` and
//       `tenancy.tenant`); a broader ops credential that is merely a MEMBER of that role (mirroring
//       tools/migrate-oidc-to-tier1-sso.ts's NOLOGIN-role pattern) also works transparently, since
//       `withRoleScopedTenantTransaction` below always issues an explicit `SET LOCAL ROLE` for the
//       per-tenant `documents` read regardless of which shape the operator chooses.
//
// **Interim provisioning gap (Phase 6's own acceptance bar, "the port, adapter, script, and role
// exist and are tested," explicitly NOT "the role is deploy-time-verified"):** this role is not
// yet wired into `infra/ansible` — Phase 15 is where a grant template and post-deploy assertion
// land for it. Until then, an operator provisions this role (and points
// CODE_LANGUAGE_TELEMETRY_PG_USER at it) by hand, the same one-off `psql` grant an operator would
// run for any pre-Ansible role in this repo. Not attempted here — deliberately out of this
// script's scope.
//
// ---------------------------------------------------------------------------------------------
// Tenant enumeration — `TenantLister`, not indexing/'s own static tenantIds config convention
// ---------------------------------------------------------------------------------------------
// Uses `tenancy/`'s `TenantLister.listCreatedBefore` (a cutoff far in the future returns every
// tenant) — this script's whole purpose is a report across every tenant that exists, exactly
// `TenantLister`'s job, unlike `RaptorSchedulerOptions.tenantIds`-style operator-curated lists
// built for a different purpose (an operator explicitly choosing which tenants a recurring
// background job runs against).
//
// ---------------------------------------------------------------------------------------------
// Per-tenant read — reuses tools/migrate-oidc-to-tier1-sso.ts's `withRoleScopedTenantTransaction`
// directly, not a re-derived BEGIN/SET LOCAL ROLE/SET LOCAL app.tenant_id/COMMIT sequence
// ---------------------------------------------------------------------------------------------
// That helper takes `(pool, role, tenantId, fn)` as plain parameters with no dependency on the
// OIDC/tier1-sso domain — this script only supplies its own Pool and its own new role name; the
// helper itself needed no modification to serve this second, unrelated caller.
//
// `fn` is handed an already role- and tenant-scoped `pg` `PoolClient`. To make this script's read
// go through the real `DocumentStore.getCodeLanguageDistribution` port method (see "NOT a rule-11
// exception" above) rather than re-deriving its SQL here, `asSingleConnectionPgPool` wraps that
// client as a `PgPool` (indexing/'s own minimal, structurally-typed connection shape) whose single
// `connect()` call returns it back out, with `BEGIN`/`COMMIT`/`ROLLBACK` no-op'd: `PgDocumentStore`
// (real, imported, never reimplemented) issues its OWN internal BEGIN/SET LOCAL app.tenant_id/
// COMMIT sequence when `getCodeLanguageDistribution` runs, which would otherwise nest a second
// transaction boundary inside the one `withRoleScopedTenantTransaction` already opened. No-op'ing
// those three statements on the shim keeps the ONE real transaction (and the real role/tenant
// scoping already applied to it by the outer helper) intact; every other statement — the
// redundant-but-harmless repeated `SET LOCAL app.tenant_id`, and the real SELECT — passes straight
// through to the already-open, already-scoped connection.
//
// ---------------------------------------------------------------------------------------------
// Failure isolation and partial-coverage reporting
// ---------------------------------------------------------------------------------------------
// One tenant's read failing (a transient connection error, an unexpected RLS/permission issue) is
// caught and logged per tenant, and that tenant is skipped — it never aborts the whole report run.
// The final report explicitly lists succeeded vs. skipped-with-error tenants and an explicit
// "N of M tenants covered" line, so a partial report is visibly partial.
//
// Structured logging reuses tools/migrate-oidc-to-tier1-sso.ts's exported `logEvent`/
// `safeErrorMessage` — the same way tools/rollback-orphan-tenant-check.ts already imports both —
// rather than a parallel console.log/ad hoc error-formatting implementation. This script does NOT
// import `parseArgs`/`printUsage` from that file: those parse an explicit `--tenant`/
// `--tenants-file` CLI list, and this script deliberately takes no tenant arguments at all (it
// always enumerates every tenant via `TenantLister`, per "Tenant enumeration" above).

import { Pool, type PoolClient } from "pg";

import type { CodeLanguageDistributionEntry, PgPool } from "@knowhow/indexing";
import { PgDocumentStore } from "@knowhow/indexing";
import type { TenantResolver } from "@knowhow/tenancy";
import { PgTenantLister } from "@knowhow/tenancy";

import { logEvent, safeErrorMessage, withRoleScopedTenantTransaction } from "./migrate-oidc-to-tier1-sso.js";

// ---------------------------------------------------------------------------------------------
// Role (this script's own — see this file's header comment; deliberately NOT one of
// migrate-oidc-to-tier1-sso.ts's TIER1_MIGRATION_* roles, which are OIDC/tier1-sso-specific).
// ---------------------------------------------------------------------------------------------
export const CODE_LANGUAGE_TELEMETRY_READER_ROLE = "code_language_telemetry_reader";

// ---------------------------------------------------------------------------------------------
// Config loading (own env-var namespace, architecture rule 13)
// ---------------------------------------------------------------------------------------------

export interface PgConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function loadConnectionConfigFromEnv(): PgConnectionConfig {
  return {
    host: process.env.CODE_LANGUAGE_TELEMETRY_PG_HOST ?? "localhost",
    port: Number(process.env.CODE_LANGUAGE_TELEMETRY_PG_PORT ?? "5432"),
    database: requireEnv("CODE_LANGUAGE_TELEMETRY_PG_DATABASE"),
    user: requireEnv("CODE_LANGUAGE_TELEMETRY_PG_USER"),
    password: process.env.CODE_LANGUAGE_TELEMETRY_PG_PASSWORD,
  };
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/get-code-language-telemetry.ts",
      "",
      "Takes no arguments — always enumerates every tenant via tenancy/'s TenantLister.",
      "",
      "Required env vars: CODE_LANGUAGE_TELEMETRY_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD).",
      "See this file's own header comment for the full design and role-provisioning notes.",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------------------------
// Real-connection wiring — see this file's header comment, "Per-tenant read".
// ---------------------------------------------------------------------------------------------

/** Never routes by `db_target` — this script always uses the one physical database its own pool
 *  points at, so every tenant resolves `ok` with the default pool. */
const alwaysOkTenantResolver: TenantResolver = {
  resolve: async () => ({ ok: true, dbTarget: null }),
};

/**
 * Wraps an already role- and tenant-scoped `pg` `PoolClient` (as handed out by
 * `withRoleScopedTenantTransaction`'s callback) as indexing/'s own minimal `PgPool` shape, so a
 * freshly constructed `PgDocumentStore` can be pointed at it. `connect()` just returns the same
 * client every time (this script only ever calls `getCodeLanguageDistribution` once per scoped
 * transaction) with `BEGIN`/`COMMIT`/`ROLLBACK` no-op'd — see this file's header comment for why.
 */
export function asSingleConnectionPgPool(client: PoolClient): PgPool {
  return {
    connect: async () => ({
      query: async <T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> => {
        const normalized = sql.trim().toUpperCase();
        if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
          return { rows: [] as T[] };
        }
        return client.query<T>(sql, params as unknown[]);
      },
      release: () => {
        // The outer withRoleScopedTenantTransaction call owns this connection's real
        // acquire/release lifecycle — this shim IS that same connection, so releasing it here
        // would be premature.
      },
    }),
  };
}

/** One tenant's read, through the real `DocumentStore.getCodeLanguageDistribution` port method —
 *  see this file's header comment, "Per-tenant read", for the full design. */
export async function readTenantLanguageDistribution(
  pool: Pool,
  tenantId: string,
): Promise<CodeLanguageDistributionEntry[]> {
  return withRoleScopedTenantTransaction(pool, CODE_LANGUAGE_TELEMETRY_READER_ROLE, tenantId, async (client) => {
    const store = new PgDocumentStore({ default: asSingleConnectionPgPool(client) }, alwaysOkTenantResolver);
    return store.getCodeLanguageDistribution(tenantId);
  });
}

// ---------------------------------------------------------------------------------------------
// Failure-isolation — a pure-enough, directly unit-testable loop (rule-testing rule 1) over an
// injected reader, mirroring tools/rollback-orphan-tenant-check.ts's own checkTenant/
// isOrphanedTenant extraction: the DB-touching wrapper (readTenantLanguageDistribution above) is
// swapped for a fake in tests, so this function's own control flow (continue past a rejection,
// never abort the whole run) is exercised with no real Postgres involved.
// ---------------------------------------------------------------------------------------------

export type TenantLanguageDistributionResult =
  | { tenantId: string; ok: true; distribution: CodeLanguageDistributionEntry[] }
  | { tenantId: string; ok: false; error: string };

export async function collectLanguageDistributionReport(
  tenantIds: readonly string[],
  readOne: (tenantId: string) => Promise<CodeLanguageDistributionEntry[]>,
): Promise<TenantLanguageDistributionResult[]> {
  const results: TenantLanguageDistributionResult[] = [];
  for (const tenantId of tenantIds) {
    try {
      const distribution = await readOne(tenantId);
      results.push({ tenantId, ok: true, distribution });
    } catch (error) {
      const message = safeErrorMessage(error);
      logEvent("error", "code_language_telemetry_tenant_read_failed", { tenantId, error: message });
      results.push({ tenantId, ok: false, error: message });
    }
  }
  return results;
}

export interface LanguageTelemetryReport {
  totalTenantCount: number;
  succeededTenantIds: string[];
  skippedTenantIds: string[];
  perTenant: Array<{ tenantId: string; distribution: CodeLanguageDistributionEntry[] }>;
}

/** Builds the final printed-report shape from `collectLanguageDistributionReport`'s per-tenant
 *  outcomes — a real "N of M tenants covered" distinction (`succeededTenantIds`/
 *  `skippedTenantIds`), never silently read as complete when it's partial. */
export function buildLanguageTelemetryReport(results: readonly TenantLanguageDistributionResult[]): LanguageTelemetryReport {
  const succeededTenantIds: string[] = [];
  const skippedTenantIds: string[] = [];
  const perTenant: LanguageTelemetryReport["perTenant"] = [];

  for (const result of results) {
    if (result.ok) {
      succeededTenantIds.push(result.tenantId);
      perTenant.push({ tenantId: result.tenantId, distribution: result.distribution });
    } else {
      skippedTenantIds.push(result.tenantId);
    }
  }

  return { totalTenantCount: results.length, succeededTenantIds, skippedTenantIds, perTenant };
}

function printReport(report: LanguageTelemetryReport): void {
  for (const tenant of report.perTenant) {
    logEvent("info", "code_language_telemetry_tenant_distribution", {
      tenantId: tenant.tenantId,
      distribution: tenant.distribution,
    });
  }

  logEvent(report.skippedTenantIds.length > 0 ? "error" : "info", "code_language_telemetry_run_completed", {
    totalTenantCount: report.totalTenantCount,
    succeededTenantCount: report.succeededTenantIds.length,
    skippedTenantCount: report.skippedTenantIds.length,
    skippedTenantIds: report.skippedTenantIds,
    summary: `${report.succeededTenantIds.length} of ${report.totalTenantCount} tenants covered`,
  });
}

// A cutoff far in the future — `TenantLister.listCreatedBefore`'s documented way to return every
// tenant (this file's header comment, "Tenant enumeration").
const ENUMERATE_ALL_TENANTS_CUTOFF = new Date("9999-12-31T23:59:59.999Z");

async function main(): Promise<number> {
  let config: PgConnectionConfig;
  try {
    config = loadConnectionConfigFromEnv();
  } catch (error) {
    console.error(`get-code-language-telemetry: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  const pool = new Pool({ ...config, connectionTimeoutMillis: 5000 });

  try {
    logEvent("info", "code_language_telemetry_run_started", {});

    const tenantLister = new PgTenantLister(pool);
    const tenants = await tenantLister.listCreatedBefore(ENUMERATE_ALL_TENANTS_CUTOFF);
    const tenantIds = tenants.map((tenant) => tenant.id);

    const results = await collectLanguageDistributionReport(tenantIds, (tenantId) =>
      readTenantLanguageDistribution(pool, tenantId),
    );

    const report = buildLanguageTelemetryReport(results);
    printReport(report);

    return report.skippedTenantIds.length > 0 ? 1 : 0;
  } finally {
    await pool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt at import time — same pattern
// tools/migrate-oidc-to-tier1-sso.ts already uses for the identical reason.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error("get-code-language-telemetry: unexpected failure", err);
    process.exitCode = 1;
  }
}

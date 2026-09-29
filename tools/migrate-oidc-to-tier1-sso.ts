// plan-knowhow-phase-3.md "Data migration script" bullet — the single most detailed bullet in
// that plan; every design choice below traces back to a specific sentence in it. This is an
// EXPAND-step artifact only (platform/docs/plans/plan-knowhow-phase-3.md's own framing): nothing
// here is wired into any composition root, and running it against real data is a human operator
// action deferred to Phase 4's cutover — this script only makes that action *safe* to run later.
//
// What it does: copies rows from accounts.oidc_config/oidc_identity/oidc_login_attempt (this
// repo's own tables — see packages/accounts/src/adapters/postgres/migrations/0005/0006) into
// knowhow-enterprise's tier1_sso schema (migrations/0001_tier1_sso_schema.sql there — read, not
// modified, per this task's scope boundary). A COPY, never a move: the source tables are left
// fully intact and remain authoritative until Phase 4's cutover. Re-encrypts each
// client_secret_ciphertext under a new key as it copies (see "Encryption key rotation" below).
//
// Standalone script, run via `tsx` (root script "migrate:oidc-to-tier1-sso" points here). Not
// part of any package's importable barrel — architecture rule 14 governs module public surfaces,
// not one-off ops/CI tooling like this (same carve-out apps/server/src/tooling/
// run-migrations-cli.ts and lint-schema-rls.ts already use, cited by name in this task's own
// instructions). It has no dependency on knowhow-enterprise's own source at all — the
// tier1_sso schema's shape stays entirely owned by knowhow-enterprise's own migrations; this
// script only knows the column names it reads/writes, supplied as plain SQL strings below, not a
// TypeScript import.
//
// ---------------------------------------------------------------------------------------------
// Connection model (architecture rule 9 — knowhow-enterprise never shares knowhow's connection;
// rule 13 — independent config namespaces per side)
// ---------------------------------------------------------------------------------------------
// TWO separate Postgres connection pools, each its own env-var namespace:
//
//   TIER1_MIGRATION_SOURCE_PG_HOST / _PORT / _DATABASE / _USER / _PASSWORD
//     — the accounts/ side. The connecting login role MUST already be a member of the
//       checked-in `tier1_migration_accounts_reader` role (knowhow-enterprise/sql/
//       grant-migration-roles.sql) — that membership grant is a real, one-time ops action
//       (mirrors that file's own "GRANT ... TO CURRENT_USER" precondition) this script does not
//       perform itself. This script issues a real `SET LOCAL ROLE tier1_migration_accounts_reader`
//       inside every source-side transaction (see withRoleScopedTenantTransaction below) so its
//       own queries always run downgraded to that exact narrow role even if the connecting login
//       credential happens to be broader (e.g. a superuser used for other ops convenience) — the
//       whole reason grant-migration-roles.sql makes these NOLOGIN roles reachable only via
//       membership + SET ROLE, never a direct LOGIN credential.
//
//   TIER1_MIGRATION_DEST_PG_HOST / _PORT / _DATABASE / _USER / _PASSWORD
//     — the tier1_sso side, same precondition against `tier1_migration_tier1_sso_writer`.
//
// In real deployment both point at the same physical Postgres instance/database
// (plan-knowhow-phase-3.md's own correction: "same physical Postgres instance", not two
// servers — tier1_sso.oidc_identity's REFERENCES accounts.user(id) FK could not exist at all
// across two different databases, which is itself confirmation of this). They are still two
// independently configured namespaces (never a shared credential/env-var block) because a real
// deployment MAY use two different login roles even against the same instance, and because
// architecture rule 13 says so regardless.
//
//   ACCOUNTS_OIDC_ENCRYPTION_KEY        — same env var name apps/server's composition root
//                                          already uses (apps/server/src/config/accounts.config.ts),
//                                          standard base64, decodes to exactly 32 bytes.
//   TIER1_PLUGIN_OIDC_ENCRYPTION_KEY    — the new key (plan's "Encryption key rotation" bullet),
//                                          same encoding convention.
//   TIER1_MIGRATION_OPERATOR            — required, no OS-user fallback: "who ran it" is an audit
//                                          fact, not something safe to infer from a shared
//                                          service account's OS identity.
//
// Both keys are read from env vars at invocation time only, passed straight into
// @knowhow/crypto's functions, and never written to disk or held in any variable that outlives
// a single row's re-encryption (see reencryptClientSecret below) — Security review requirement:
// "the plaintext secret is never written to disk, logged, or included in any error message at
// any point in this process."
//
// ---------------------------------------------------------------------------------------------
// Design choice: tenant discovery is deliberately NOT part of this script
// ---------------------------------------------------------------------------------------------
// The checked-in source role (tier1_migration_accounts_reader) is SELECT-only on the three named
// tables, RLS-enforced like any other non-owner role (grant-migration-roles.sql's own header:
// "never the table owner, never BYPASSRLS... goes through accounts.*'s own RLS policies like any
// other non-owner role"). That makes a "list every tenant with SSO data" query structurally
// impossible for this role: it isn't granted SELECT on tenancy.tenant at all, and even an
// unscoped SELECT against one of its three granted tables fails closed under RLS (no rows,
// or an error, depending on session state — see accounts/'s own
// pg-oidc-config-repository.integration.test.ts "fails closed" case) without a tenant_id already
// set. Granting this role a broader read just to support autodiscovery would undermine the exact
// least-privilege boundary the prerequisite role SQL exists to establish — not a gap this script
// should paper over.
//
// The operator therefore supplies the tenant set explicitly: `--tenant <uuid>` (repeatable) or
// `--tenants-file <path>` (newline-delimited UUIDs), sourced from wherever they already have
// appropriately privileged access to tenancy.tenant/accounts.oidc_config (a separate,
// already-provisioned ops credential — never this migration role). This is also a defense-in-depth
// property: a bug in this script can never cause it to silently touch a tenant nobody asked it to.
//
// ---------------------------------------------------------------------------------------------
// Design choice: per-table watermark column (the real schema, not the plan bullet's generic
// "each table's updated_at watermark" wording)
// ---------------------------------------------------------------------------------------------
// Read directly off 0005_accounts_oidc_config.sql / 0006_accounts_oidc_login.sql (and
// knowhow-enterprise's mirrored tier1_sso migration) rather than assumed: only
// accounts.oidc_config actually has an `updated_at` column.
//   - oidc_config:        updated_at (exists — used as-is).
//   - oidc_identity:      no updated_at column, and no update path exists in this codebase at all
//                          (PgOidcIdentityRepository never updates a row after insert; UNIQUE
//                          (tenant_id, subject) plus no update method means every row is
//                          immutable from the moment it's created) — created_at fully captures
//                          "changed since last run" for a table that never changes, so it is the
//                          correct, not merely convenient, watermark.
//   - oidc_login_attempt: no updated_at column either, but IS mutable via
//                          PgOidcLoginAttemptRepository.markConsumed (sets consumed_at) — the
//                          watermark must be whichever of created_at/consumed_at is more recent,
//                          so GREATEST(created_at, consumed_at) is used (Postgres GREATEST
//                          ignores NULL arguments unless every argument is NULL, so a never-
//                          consumed row's watermark is simply its created_at).
//
// The watermark value itself is read from the DESTINATION's current state (MAX(...) per table
// per tenant, defaulting to "no floor" when the tenant has no rows yet on the tier1_sso side)
// rather than persisted anywhere by this script — this is also why the destination role needs
// SELECT on all four of its tables, not just write access (grant-migration-roles.sql's own
// comment: "SELECT is required on all four... since both the updated_at-watermark upsert and the
// row-count/checksum reconciliation... need to read the destination's current state"). A stateless
// design: every invocation recomputes "what's new" straight off the destination's own rows, so
// there is no separate migration-state ledger that could itself drift or get lost.
//
// ---------------------------------------------------------------------------------------------
// Design choice: upsert keyed on the SOURCE row's own primary key (requirement 9 — never a blind
// insert). The destination schema's `id` column has no server-side default dependency here: this
// script always supplies the source row's real `id` explicitly on INSERT, so the same source row
// always maps to the same destination row across re-runs (this is what makes ON CONFLICT (id) DO
// UPDATE actually idempotent, rather than merely not-erroring).
// ---------------------------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool, type PoolClient } from "pg";

import { AES_256_GCM_KEY_BYTES, decryptAes256Gcm, encryptAes256Gcm } from "@knowhow/crypto";
import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

// ---------------------------------------------------------------------------------------------
// Roles (must match knowhow-enterprise/sql/grant-migration-roles.sql exactly — these are the
// checked-in, tested role names, not invented here).
// ---------------------------------------------------------------------------------------------
export const SOURCE_READER_ROLE = "tier1_migration_accounts_reader";
export const DEST_WRITER_ROLE = "tier1_migration_tier1_sso_writer";

// ---------------------------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------------------------

export interface PgConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
}

// Code-review fix (2026-09-28): both `requireEnv` and the prefix-parameterized
// `loadConnectionConfigFromEnv` are exported (previously module-private) so sibling standalone
// scripts with their own env-var namespace (architecture rule 13 — never commingled) can reuse
// this exact "read env, build a PgConnectionConfig" shape with their own prefix instead of
// hand-rolling an identical copy of both. `tools/detect-cross-tenant-links.ts` and
// `tools/delete-cross-tenant-links.ts` (docs/plans/plan-workstream-d.md Phase 2) are the first
// reuses, mirroring how `loadSourceConnectionConfigFromEnv`/`loadDestConnectionConfigFromEnv`
// below already reuse it within this file.
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function loadConnectionConfigFromEnv(prefix: string): PgConnectionConfig {
  return {
    host: process.env[`${prefix}_HOST`] ?? "localhost",
    port: Number(process.env[`${prefix}_PORT`] ?? "5432"),
    database: requireEnv(`${prefix}_DATABASE`),
    user: requireEnv(`${prefix}_USER`),
    password: process.env[`${prefix}_PASSWORD`],
  };
}

export function loadSourceConnectionConfigFromEnv(): PgConnectionConfig {
  return loadConnectionConfigFromEnv("TIER1_MIGRATION_SOURCE_PG");
}

export function loadDestConnectionConfigFromEnv(): PgConnectionConfig {
  return loadConnectionConfigFromEnv("TIER1_MIGRATION_DEST_PG");
}

export interface MigrationKeys {
  /** ACCOUNTS_OIDC_ENCRYPTION_KEY — decrypts the source ciphertext. */
  sourceKey: Buffer;
  /** TIER1_PLUGIN_OIDC_ENCRYPTION_KEY — re-encrypts for the destination. */
  destKey: Buffer;
}

/** Same base64/32-byte convention and error style as
 *  apps/server/src/config/accounts.config.ts's loadOidcEncryptionKey — this script is a
 *  different process invoked separately, so it re-validates independently rather than trusting
 *  the composition root already did. */
export function loadKeyFromEnv(varName: string): Buffer {
  const raw = requireEnv(varName);
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== AES_256_GCM_KEY_BYTES) {
    throw new Error(
      `${varName} must decode (standard base64) to exactly ${AES_256_GCM_KEY_BYTES} bytes, got ${decoded.length} — generate one with \`openssl rand -base64 32\``,
    );
  }
  return decoded;
}

export function loadKeysFromEnv(): MigrationKeys {
  return {
    sourceKey: loadKeyFromEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY"),
    destKey: loadKeyFromEnv("TIER1_PLUGIN_OIDC_ENCRYPTION_KEY"),
  };
}

export function loadOperatorFromEnv(): string {
  return requireEnv("TIER1_MIGRATION_OPERATOR");
}

// ---------------------------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------------------------

export interface CliArgs {
  tenantIds: string[];
  reconcileOnly: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const tenantIds: string[] = [];
  let reconcileOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tenant") {
      const value = argv[++i];
      if (!value) throw new Error("--tenant requires a UUID argument");
      tenantIds.push(value);
    } else if (arg === "--tenants-file") {
      const filePath = argv[++i];
      if (!filePath) throw new Error("--tenants-file requires a path argument");
      const content = readFileSync(filePath, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) tenantIds.push(trimmed);
      }
    } else if (arg === "--reconcile-only") {
      reconcileOnly = true;
    } else {
      throw new Error(
        `Unrecognized argument: ${arg} (expected --tenant <uuid>, --tenants-file <path>, --reconcile-only)`,
      );
    }
  }

  if (tenantIds.length === 0) {
    throw new Error(
      "At least one tenant is required: --tenant <uuid> (repeatable) or --tenants-file <path>. " +
        "This script deliberately never auto-discovers tenants — see this file's own header comment.",
    );
  }

  return { tenantIds: [...new Set(tenantIds)], reconcileOnly };
}

function printUsage(): void {
  console.error(
    [
      "Usage: tsx tools/migrate-oidc-to-tier1-sso.ts --tenant <uuid> [--tenant <uuid> ...] [--reconcile-only]",
      "       tsx tools/migrate-oidc-to-tier1-sso.ts --tenants-file <path> [--reconcile-only]",
      "",
      "Required env vars: TIER1_MIGRATION_SOURCE_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  TIER1_MIGRATION_DEST_PG_DATABASE/_USER (+ _HOST/_PORT/_PASSWORD),",
      "  ACCOUNTS_OIDC_ENCRYPTION_KEY, TIER1_PLUGIN_OIDC_ENCRYPTION_KEY, TIER1_MIGRATION_OPERATOR.",
      "See this file's own header comment for the full design.",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------------------------
// Logging — structured NDJSON to stdout/stderr (requirement 7, audit trail; requirement 6/8,
// failure logging). No field passed to this function may ever carry ciphertext/plaintext/key
// material — every call site below only ever passes ids, counts, booleans, and pre-sanitized
// error strings (see safeErrorMessage).
// ---------------------------------------------------------------------------------------------

export type LogLevel = "info" | "error";

export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

/** Every error this script surfaces (in logs, thrown, or returned) is reduced to this — never a
 *  raw object dump that could accidentally carry a Buffer/row payload along for the ride. The two
 *  crypto call sites below (decryptAes256Gcm/encryptAes256Gcm and this script's own length check)
 *  only ever throw static, generic messages that cannot contain plaintext or key bytes by
 *  construction (they're thrown before or without ever formatting the sensitive value into a
 *  string) — this function does not need to redact them, only guarantee nothing but a string ever
 *  crosses this boundary. */
export function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------------------------
// Role/tenant-scoped transaction helper — mirrors packages/accounts/src/adapters/postgres/
// tenant-scoped.ts's withManagementConnection exactly, generalized with an explicit role
// parameter. `role` is always one of the two fixed constants above, never caller/user input, so
// string interpolation into `SET LOCAL ROLE` is safe here for the same reason
// SET_LOCAL_TENANT_ID_SQL's own comment gives for `SET LOCAL app.tenant_id`: Postgres has no
// bind-parameter support on a SET statement's right-hand side over the extended query protocol.
//
// A fresh client is acquired from the pool and released per call — this is what makes "never
// reuse a connection across tenants without a fresh transaction boundary" true structurally: even
// if the pool later hands the same physical socket back out for a different tenant's call, that
// next call gets its own BEGIN...SET LOCAL ROLE...SET LOCAL app.tenant_id...COMMIT, and SET LOCAL
// resets at COMMIT/ROLLBACK regardless of which physical connection underlies it.
// ---------------------------------------------------------------------------------------------

export async function withRoleScopedTenantTransaction<T>(
  pool: Pool,
  role: string,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantId]);

    const result = await fn(client);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // Best-effort rollback — releasing the connection below is what actually matters for pool
      // health if the connection itself is unusable.
    });
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Migration — one tenant, one transaction per side (requirement 5)
// ---------------------------------------------------------------------------------------------

interface OidcConfigSourceRow {
  id: string;
  tenant_id: string;
  issuer: string;
  client_id: string;
  client_secret_ciphertext: Buffer;
  allowed_email_domain: string;
  sso_enforced: boolean;
  has_been_used_successfully: boolean;
  status: "active" | "disabled";
  created_at: Date;
  updated_at: Date;
}

interface OidcIdentitySourceRow {
  id: string;
  tenant_id: string;
  user_id: string;
  subject: string;
  created_at: Date;
}

interface OidcLoginAttemptSourceRow {
  id: string;
  tenant_id: string;
  state_hash: Buffer;
  pkce_verifier: string;
  expires_at: Date;
  consumed_at: Date | null;
  created_at: Date;
}

// date_trunc('milliseconds', ...) on every comparison below is deliberate, not decorative: this
// script's own destination writes round-trip every timestamp through a JS `Date` (node-pg binds
// a `Date` parameter with millisecond precision only), so a destination row's stored
// updated_at/created_at is always millisecond-truncated relative to Postgres's own microsecond
// clock resolution. Comparing the SOURCE column's full microsecond value against that
// already-truncated destination watermark with a bare `>` would treat every already-copied row
// as "newer" forever (its true source timestamp is *always* >= the truncated watermark by a few
// microseconds), defeating idempotency on every single re-run. Truncating the source side to the
// same millisecond precision before comparing is what makes "no new changes" actually detectable
// (discovered via this script's own idempotency integration test failing without this).
const SELECT_OIDC_CONFIG_SQL = `
  SELECT id, tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain,
         sso_enforced, has_been_used_successfully, status, created_at, updated_at
  FROM accounts.oidc_config
  WHERE tenant_id = $1
    AND ($2::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) > $2::timestamptz)
  ORDER BY id
`;

const SELECT_OIDC_IDENTITY_SQL = `
  SELECT id, tenant_id, user_id, subject, created_at
  FROM accounts.oidc_identity
  WHERE tenant_id = $1
    AND ($2::timestamptz IS NULL OR date_trunc('milliseconds', created_at) > $2::timestamptz)
  ORDER BY id
`;

const SELECT_OIDC_LOGIN_ATTEMPT_SQL = `
  SELECT id, tenant_id, state_hash, pkce_verifier, expires_at, consumed_at, created_at
  FROM accounts.oidc_login_attempt
  WHERE tenant_id = $1
    AND ($2::timestamptz IS NULL OR date_trunc('milliseconds', GREATEST(created_at, consumed_at)) > $2::timestamptz)
  ORDER BY id
`;

const DEST_CONFIG_WATERMARK_SQL = `SELECT MAX(updated_at) AS watermark FROM tier1_sso.oidc_config WHERE tenant_id = $1`;
const DEST_IDENTITY_WATERMARK_SQL = `SELECT MAX(created_at) AS watermark FROM tier1_sso.oidc_identity WHERE tenant_id = $1`;
const DEST_LOGIN_ATTEMPT_WATERMARK_SQL = `SELECT MAX(GREATEST(created_at, consumed_at)) AS watermark FROM tier1_sso.oidc_login_attempt WHERE tenant_id = $1`;

const UPSERT_OIDC_CONFIG_SQL = `
  INSERT INTO tier1_sso.oidc_config
    (id, tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain,
     sso_enforced, has_been_used_successfully, status, created_at, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  ON CONFLICT (id) DO UPDATE SET
    issuer = EXCLUDED.issuer,
    client_id = EXCLUDED.client_id,
    client_secret_ciphertext = EXCLUDED.client_secret_ciphertext,
    allowed_email_domain = EXCLUDED.allowed_email_domain,
    sso_enforced = EXCLUDED.sso_enforced,
    has_been_used_successfully = EXCLUDED.has_been_used_successfully,
    status = EXCLUDED.status,
    updated_at = EXCLUDED.updated_at
`;

// oidc_identity is insert-only on the source side too (no update path exists — see this file's
// header comment) — DO NOTHING on conflict is the correct idempotency semantics, not merely the
// simplest one.
const UPSERT_OIDC_IDENTITY_SQL = `
  INSERT INTO tier1_sso.oidc_identity (id, tenant_id, user_id, subject, created_at)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (id) DO NOTHING
`;

const UPSERT_OIDC_LOGIN_ATTEMPT_SQL = `
  INSERT INTO tier1_sso.oidc_login_attempt
    (id, tenant_id, state_hash, pkce_verifier, expires_at, consumed_at, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (id) DO UPDATE SET
    consumed_at = EXCLUDED.consumed_at,
    expires_at = EXCLUDED.expires_at
`;

async function readWatermark(client: PoolClient, sql: string, tenantId: string): Promise<Date | null> {
  const { rows } = await client.query<{ watermark: Date | null }>(sql, [tenantId]);
  return rows[0]?.watermark ?? null;
}

/** Decrypts under the source key and immediately re-encrypts under the destination key —
 *  requirement 3: "the plaintext secret is never written to disk, logged, or included in any
 *  error message at any point in this process." The plaintext only ever exists as the return
 *  value of decryptAes256Gcm, held in one local variable for the width of this function, and is
 *  never passed to logEvent or included in any thrown Error's message (only the row id/tenantId
 *  and the underlying crypto library's own static error text are). True memory-zeroing of a JS
 *  string isn't achievable (strings are immutable in V8) — this function's guarantee is "never
 *  logged/persisted/returned", not "actively scrubbed from the heap", a known, documented
 *  limitation, not an oversight. */
export function reencryptClientSecret(
  row: Pick<OidcConfigSourceRow, "id" | "tenant_id" | "client_secret_ciphertext">,
  keys: MigrationKeys,
): Buffer {
  let plaintext: string;
  try {
    plaintext = decryptAes256Gcm(keys.sourceKey, row.client_secret_ciphertext);
  } catch (error) {
    throw new Error(
      `client_secret_ciphertext decrypt failed for accounts.oidc_config row ${row.id} (tenant ${row.tenant_id}): ${safeErrorMessage(error)}`,
    );
  }
  try {
    return encryptAes256Gcm(keys.destKey, plaintext);
  } catch (error) {
    throw new Error(
      `client_secret_ciphertext re-encrypt failed for accounts.oidc_config row ${row.id} (tenant ${row.tenant_id}): ${safeErrorMessage(error)}`,
    );
  }
}

export interface TenantMigrationCounts {
  oidc_config: number;
  oidc_identity: number;
  oidc_login_attempt: number;
}

/** Processes exactly one tenant, one committed transaction per side (requirement 5): the
 *  destination transaction is opened first (so its current watermarks can be read), held open
 *  while a single, separate, fully self-contained source transaction reads the qualifying rows,
 *  then the destination transaction performs every upsert and commits. Never reuses either
 *  connection's transaction across tenants — see withRoleScopedTenantTransaction's own comment. */
export async function migrateTenant(
  sourcePool: Pool,
  destPool: Pool,
  tenantId: string,
  keys: MigrationKeys,
): Promise<TenantMigrationCounts> {
  return withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (destClient) => {
    const configWatermark = await readWatermark(destClient, DEST_CONFIG_WATERMARK_SQL, tenantId);
    const identityWatermark = await readWatermark(destClient, DEST_IDENTITY_WATERMARK_SQL, tenantId);
    const loginAttemptWatermark = await readWatermark(destClient, DEST_LOGIN_ATTEMPT_WATERMARK_SQL, tenantId);

    const sourceRows = await withRoleScopedTenantTransaction(sourcePool, SOURCE_READER_ROLE, tenantId, async (sourceClient) => {
      const configs = (
        await sourceClient.query<OidcConfigSourceRow>(SELECT_OIDC_CONFIG_SQL, [tenantId, configWatermark])
      ).rows;
      const identities = (
        await sourceClient.query<OidcIdentitySourceRow>(SELECT_OIDC_IDENTITY_SQL, [tenantId, identityWatermark])
      ).rows;
      const loginAttempts = (
        await sourceClient.query<OidcLoginAttemptSourceRow>(SELECT_OIDC_LOGIN_ATTEMPT_SQL, [
          tenantId,
          loginAttemptWatermark,
        ])
      ).rows;
      return { configs, identities, loginAttempts };
    });

    for (const row of sourceRows.configs) {
      const reencrypted = reencryptClientSecret(row, keys);
      await destClient.query(UPSERT_OIDC_CONFIG_SQL, [
        row.id,
        row.tenant_id,
        row.issuer,
        row.client_id,
        reencrypted,
        row.allowed_email_domain,
        row.sso_enforced,
        row.has_been_used_successfully,
        row.status,
        row.created_at,
        row.updated_at,
      ]);
    }

    for (const row of sourceRows.identities) {
      await destClient.query(UPSERT_OIDC_IDENTITY_SQL, [row.id, row.tenant_id, row.user_id, row.subject, row.created_at]);
    }

    for (const row of sourceRows.loginAttempts) {
      await destClient.query(UPSERT_OIDC_LOGIN_ATTEMPT_SQL, [
        row.id,
        row.tenant_id,
        row.state_hash,
        row.pkce_verifier,
        row.expires_at,
        row.consumed_at,
        row.created_at,
      ]);
    }

    return {
      oidc_config: sourceRows.configs.length,
      oidc_identity: sourceRows.identities.length,
      oidc_login_attempt: sourceRows.loginAttempts.length,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Reconciliation (requirement 8) — also independently exported/invocable, per the plan's own
// "reusable for diagnosis outside the cutover script" requirement, not just folded into the
// migration run.
// ---------------------------------------------------------------------------------------------

type ReconcileTableName = "oidc_config" | "oidc_identity" | "oidc_login_attempt";

interface ReconcileTableSpec {
  table: ReconcileTableName;
  sourceSql: string;
  destSql: string;
}

// Deliberately excludes client_secret_ciphertext — checksum equality can never hold for it after
// a genuine key/nonce rotation even on a byte-for-byte-correct copy (this file's header comment;
// plan's own "checksum equality and plaintext equality are two different claims"). Round-trip
// fidelity of the secret is a separate, dedicated check (this script's integration test suite),
// not this function's job.
const RECONCILE_SPECS: ReconcileTableSpec[] = [
  {
    table: "oidc_config",
    sourceSql: `SELECT id, tenant_id, issuer, client_id, allowed_email_domain, sso_enforced, has_been_used_successfully, status, created_at, updated_at FROM accounts.oidc_config WHERE tenant_id = $1 ORDER BY id`,
    destSql: `SELECT id, tenant_id, issuer, client_id, allowed_email_domain, sso_enforced, has_been_used_successfully, status, created_at, updated_at FROM tier1_sso.oidc_config WHERE tenant_id = $1 ORDER BY id`,
  },
  {
    table: "oidc_identity",
    sourceSql: `SELECT id, tenant_id, user_id, subject, created_at FROM accounts.oidc_identity WHERE tenant_id = $1 ORDER BY id`,
    destSql: `SELECT id, tenant_id, user_id, subject, created_at FROM tier1_sso.oidc_identity WHERE tenant_id = $1 ORDER BY id`,
  },
  {
    table: "oidc_login_attempt",
    sourceSql: `SELECT id, tenant_id, state_hash, pkce_verifier, expires_at, consumed_at, created_at FROM accounts.oidc_login_attempt WHERE tenant_id = $1 ORDER BY id`,
    destSql: `SELECT id, tenant_id, state_hash, pkce_verifier, expires_at, consumed_at, created_at FROM tier1_sso.oidc_login_attempt WHERE tenant_id = $1 ORDER BY id`,
  },
];

export function canonicalizeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("hex");
  return value;
}

/** Deterministic across the two sides as long as both SELECTs return the same column order
 *  (RECONCILE_SPECS guarantees this) — order-of-rows is fixed by `ORDER BY id` on both sides, so
 *  this never depends on the source and destination happening to return rows in the same
 *  incidental order. */
export function hashRows(rows: Record<string, unknown>[]): string {
  const hash = createHash("sha256");
  for (const row of rows) {
    hash.update(JSON.stringify(Object.values(row).map(canonicalizeValue)));
    hash.update(" ");
  }
  return hash.digest("hex");
}

export interface TableReconciliation {
  sourceCount: number;
  destCount: number;
  countsMatch: boolean;
  checksumsMatch: boolean;
  ok: boolean;
}

export interface TenantReconciliationResult {
  tenantId: string;
  ok: boolean;
  tables: Record<ReconcileTableName, TableReconciliation>;
}

export async function reconcileTenant(sourcePool: Pool, destPool: Pool, tenantId: string): Promise<TenantReconciliationResult> {
  const tables = {} as Record<ReconcileTableName, TableReconciliation>;

  // A transient read error (dropped connection, statement timeout, ...) must resolve to a
  // fail-closed "not ok" result, the same as a genuine count/checksum mismatch — never throw out
  // of this function. Both callers (runDeltaSyncWindow's per-poll Promise.all and reconcileAll's
  // own Promise.all) run this concurrently across every tenant in one batch; an unhandled
  // rejection here would crash that whole batch's Promise.all instead of just marking this one
  // tenant unreconciled (code-review finding, fixed 2026-09-10 — during a cutover this meant a
  // single transient error could leave apps-server stopped with no path back to startContainer).
  try {
    for (const spec of RECONCILE_SPECS) {
      // Source and dest reads hit independent pools/transactions with no data
      // dependency between them — run them concurrently rather than
      // serializing every table's reconciliation into 2x its necessary time
      // (same "independent I/O, don't serialize" reasoning this file's own
      // `reconcileAll`/`Promise.all` comment above applies at the tenant level).
      const [sourceRows, destRows] = await Promise.all([
        withRoleScopedTenantTransaction(sourcePool, SOURCE_READER_ROLE, tenantId, async (client) => {
          return (await client.query(spec.sourceSql, [tenantId])).rows;
        }),
        withRoleScopedTenantTransaction(destPool, DEST_WRITER_ROLE, tenantId, async (client) => {
          return (await client.query(spec.destSql, [tenantId])).rows;
        }),
      ]);

      const sourceCount = sourceRows.length;
      const destCount = destRows.length;
      const countsMatch = sourceCount === destCount;
      const checksumsMatch = hashRows(sourceRows) === hashRows(destRows);

      tables[spec.table] = { sourceCount, destCount, countsMatch, checksumsMatch, ok: countsMatch && checksumsMatch };
    }
  } catch (error) {
    console.error(`reconcileTenant: read failed for tenant ${tenantId}: ${safeErrorMessage(error)}`);
    for (const spec of RECONCILE_SPECS) {
      tables[spec.table] ??= { sourceCount: 0, destCount: 0, countsMatch: false, checksumsMatch: false, ok: false };
    }
    return { tenantId, ok: false, tables };
  }

  const ok = Object.values(tables).every((t) => t.ok);
  return { tenantId, ok, tables };
}

// Each tenant's reconciliation reads its own independent per-tenant-scoped transaction (same
// independence rollback-orphan-tenant-check.ts's own checkTenant already relies on for its
// Promise.all) — running them concurrently keeps a cutover-critical, time-sensitive script's
// wall-clock cost from scaling linearly with tenant count. `Promise.all` preserves `tenantIds`'
// order in the resolved array regardless of per-tenant completion order, so callers that assert
// on `results` ordering (e.g. runMigration's own tests) see the exact same order as the previous
// sequential loop.
export async function reconcileAll(sourcePool: Pool, destPool: Pool, tenantIds: string[]): Promise<TenantReconciliationResult[]> {
  return Promise.all(tenantIds.map((tenantId) => reconcileTenant(sourcePool, destPool, tenantId)));
}

// ---------------------------------------------------------------------------------------------
// Orchestration — one run: migrate every requested tenant (unless --reconcile-only), continuing
// past a per-tenant failure (requirement 6), then reconcile every touched tenant (requirement 8)
// and exit non-zero on any mismatch or failure.
// ---------------------------------------------------------------------------------------------

export interface RunMigrationOptions {
  sourcePool: Pool;
  destPool: Pool;
  tenantIds: string[];
  keys: MigrationKeys;
  operator: string;
  mode: "migrate" | "reconcile-only";
}

export interface RunMigrationSummary {
  operator: string;
  mode: "migrate" | "reconcile-only";
  startedAt: string;
  finishedAt: string;
  tenantsTouched: string[];
  migrated: { tenantId: string; counts: TenantMigrationCounts }[];
  failed: { tenantId: string; error: string }[];
  reconciliation: TenantReconciliationResult[];
  exitCode: number;
}

export async function runMigration(opts: RunMigrationOptions): Promise<RunMigrationSummary> {
  const startedAt = new Date().toISOString();
  logEvent("info", "tier1_migration_run_started", {
    operator: opts.operator,
    mode: opts.mode,
    tenantIds: opts.tenantIds,
    startedAt,
  });

  const migrated: RunMigrationSummary["migrated"] = [];
  const failed: RunMigrationSummary["failed"] = [];

  if (opts.mode === "migrate") {
    // Each tenant's copy step is an independent transaction (same reasoning as reconcileAll's own
    // comment above) — migrated/failed below are built by iterating this Promise.all's resolved
    // array (which preserves opts.tenantIds order regardless of completion order), NOT by pushing
    // during the async map itself, so migrated/failed stay in the exact tenantIds order the
    // previous sequential loop produced (requirement 6's per-tenant continue-past-failure
    // behavior is unchanged: a rejection here is caught per-tenant, never propagated to
    // Promise.all itself).
    const outcomes = await Promise.all(
      opts.tenantIds.map(async (tenantId) => {
        try {
          const counts = await migrateTenant(opts.sourcePool, opts.destPool, tenantId, opts.keys);
          return { tenantId, ok: true as const, counts };
        } catch (error) {
          return { tenantId, ok: false as const, error: safeErrorMessage(error) };
        }
      }),
    );

    for (const outcome of outcomes) {
      if (outcome.ok) {
        migrated.push({ tenantId: outcome.tenantId, counts: outcome.counts });
        logEvent("info", "tenant_migration_completed", { tenantId: outcome.tenantId, counts: outcome.counts });
      } else {
        failed.push({ tenantId: outcome.tenantId, error: outcome.error });
        // Logged immediately after the migrate pass (requirement 6) — not deferred to the
        // end-of-run reconciliation summary below, which is only the backstop confirming every
        // tenant reached a consistent state, not the first signal that one didn't.
        logEvent("error", "tenant_migration_failed", { tenantId: outcome.tenantId, error: outcome.error });
        // Deliberately no rethrow — one tenant's bad row must not block the rest of the run.
      }
    }
  }

  const reconciliation = await reconcileAll(opts.sourcePool, opts.destPool, opts.tenantIds);
  for (const result of reconciliation) {
    logEvent(result.ok ? "info" : "error", "tenant_reconciliation_result", result as unknown as Record<string, unknown>);
  }

  const finishedAt = new Date().toISOString();
  const reconciliationMismatchCount = reconciliation.filter((r) => !r.ok).length;
  const exitCode = failed.length > 0 || reconciliationMismatchCount > 0 ? 1 : 0;

  logEvent(exitCode === 0 ? "info" : "error", "tier1_migration_run_completed", {
    operator: opts.operator,
    mode: opts.mode,
    finishedAt,
    tenantsTouched: opts.tenantIds,
    succeededCount: migrated.length,
    failedCount: failed.length,
    reconciliationMismatchCount,
    exitCode,
  });

  return {
    operator: opts.operator,
    mode: opts.mode,
    startedAt,
    finishedAt,
    tenantsTouched: opts.tenantIds,
    migrated,
    failed,
    reconciliation,
    exitCode,
  };
}

// ---------------------------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`migrate-oidc-to-tier1-sso: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  let keys: MigrationKeys;
  let sourceConfig: PgConnectionConfig;
  let destConfig: PgConnectionConfig;
  let operator: string;
  try {
    keys = loadKeysFromEnv();
    sourceConfig = loadSourceConnectionConfigFromEnv();
    destConfig = loadDestConnectionConfigFromEnv();
    operator = loadOperatorFromEnv();
  } catch (error) {
    console.error(`migrate-oidc-to-tier1-sso: ${safeErrorMessage(error)}`);
    printUsage();
    return 2;
  }

  const sourcePool = new Pool({ ...sourceConfig, connectionTimeoutMillis: 5000 });
  const destPool = new Pool({ ...destConfig, connectionTimeoutMillis: 5000 });

  try {
    const summary = await runMigration({
      sourcePool,
      destPool,
      tenantIds: args.tenantIds,
      keys,
      operator,
      mode: args.reconcileOnly ? "reconcile-only" : "migrate",
    });
    return summary.exitCode;
  } finally {
    await sourcePool.end().catch(() => {});
    await destPool.end().catch(() => {});
  }
}

// Guards the auto-invoke below so a test can import this module's named exports without
// triggering a real Postgres connection attempt at import time — same pattern
// apps/server/src/tooling/wiki-admin-cli.ts already uses for the identical reason.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error("migrate-oidc-to-tier1-sso: unexpected failure", err);
    process.exitCode = 1;
  }
}

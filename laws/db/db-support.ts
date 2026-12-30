// Shared support for the database-backed laws (NOT a law file: the name does not end in .test.ts).
//
// docs/rules/rule-testing.md rule 10: these laws may only ever touch a dedicated test database. They
// refuse to run (the law file registers a skipped test instead) unless POSTGRES_DB is set to a name
// that is not the dev database and contains "test". Nothing is ever committed: every run lives in
// the lexlegis outer transaction, schemas that are missing are created INSIDE it and rolled back too.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { begin, type Tx } from "@quodlex/lexlegis/pg";
import pg from "pg";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGES = path.join(HERE, "../../packages");
const ACCOUNTS_MIGRATIONS = path.join(PACKAGES, "accounts/src/adapters/postgres/migrations");
const IDENTITY_MIGRATIONS = path.join(PACKAGES, "identity/src/adapters/postgres/migrations");
const TENANCY_MIGRATIONS = path.join(PACKAGES, "tenancy/src/adapters/postgres/migrations");

export type DbGate = { ok: true } | { ok: false; reason: string };

/** Fail-closed gate: only a clearly-named, non-dev test database passes. */
export function testDatabaseGate(env: NodeJS.ProcessEnv = process.env): DbGate {
  const db = env.POSTGRES_DB;
  if (!db) return { ok: false, reason: "POSTGRES_DB is unset (no dedicated test database configured)" };
  if (db === "knowhow") return { ok: false, reason: 'POSTGRES_DB is the real dev database "knowhow" (rule-testing rule 10)' };
  if (!/test/i.test(db)) return { ok: false, reason: `POSTGRES_DB "${db}" does not look like a test database (expected a name containing "test", e.g. knowhow_test)` };
  return { ok: true };
}

/** Opens a connection to the gated test DB and starts the lexlegis outer transaction. Throws if the gate fails. */
export async function openTx(): Promise<Tx> {
  const gate = testDatabaseGate();
  if (!gate.ok) throw new Error(`refusing to connect: ${gate.reason}`);
  const client = new pg.Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5000,
  });
  return begin(client);
}

type Queryable = { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> };

const sqlFiles = (dir: string, only?: string[]): string[] =>
  readdirSync(dir).filter((f) => f.endsWith(".sql") && (!only || only.includes(f))).sort().map((f) => readFileSync(path.join(dir, f), "utf-8"));

async function missing(db: Queryable, rel: string): Promise<boolean> {
  const { rows } = await db.query("SELECT to_regclass($1) IS NULL AS missing", [rel]);
  return rows[0].missing === true;
}

/**
 * Applies the real, shipped migrations (read verbatim) for any schema not already present, inside the
 * current outer transaction, so a pristine test database works and nothing is left behind.
 */
export async function ensureSchemas(db: Queryable): Promise<void> {
  if (await missing(db, "tenancy.tenant")) for (const s of sqlFiles(TENANCY_MIGRATIONS, ["0001_create_tenant.sql"])) await db.query(s);
  if (await missing(db, "accounts.user")) for (const s of sqlFiles(ACCOUNTS_MIGRATIONS)) await db.query(s);
  if (await missing(db, "identity.api_key")) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0001_identity_schema.sql", "0002_api_key_tenant_id_index.sql"])) await db.query(s);
  // plan-rag-gaps-2026-12.md Phase 7: api_key.default_scopes (applied to a schema that predates it, too).
  const { rows: defaultScopesColumn } = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'identity' AND table_name = 'api_key' AND column_name = 'default_scopes'");
  if (defaultScopesColumn.length === 0) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0006_api_key_default_scopes.sql"])) await db.query(s);
  // plan-agent-memory.md P2-02: agent_key (0005) and its memory_write capability (0007), each applied to a schema that predates it.
  if (await missing(db, "identity.agent_key")) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0005_agent_key.sql"])) await db.query(s);
  const { rows: memoryWriteColumn } = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'identity' AND table_name = 'agent_key' AND column_name = 'memory_write'");
  if (memoryWriteColumn.length === 0) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0007_agent_key_memory_write.sql"])) await db.query(s);
  if (await missing(db, "identity.webhook_token")) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0003_webhook_token.sql"])) await db.query(s);
  if (await missing(db, "identity.oauth_client")) for (const s of sqlFiles(IDENTITY_MIGRATIONS, ["0004_oauth_client.sql"])) await db.query(s);
}

/** The other tables the management use cases write (webhook containers, sync state and inbox, indexing, wiki export). */
export async function ensureManagementSchemas(db: Queryable): Promise<void> {
  await ensureSchemas(db);
  const modules: [sentinel: string, dir: string, only?: string[]][] = [
    ["public.webhook_container", "connectors/webhook"],
    ["public.connector_sync_state", "connectors/runtime"],
    ["public.documents", "indexing"],
    ["wiki.confluence_export_config", "wiki", ["0001_create_tenant_config.sql", "0006_create_confluence_export_config.sql", "0007_create_confluence_export_page_map.sql"]],
  ];
  for (const [sentinel, dir, only] of modules) {
    if (await missing(db, sentinel)) for (const s of sqlFiles(path.join(PACKAGES, dir, "src/adapters/postgres/migrations"), only)) await db.query(s);
  }
}

/** Fixture row for tenancy.tenant (tenancy has no create use case at this layer; this mirrors the integration suites' seeding). */
export async function insertTenant(db: Queryable, id: string, label: string, status: "active" | "suspended" = "active"): Promise<void> {
  await db.query("INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, $3, $4)", [id, `law-${label}-${id}`, `Law ${label}`, status]);
}

/**
 * identity's resolveWithRole sends `BEGIN; SAVEPOINT ..; SET LOCAL ROLE ..;` as ONE multi-statement text,
 * which the lexlegis pg adapter refuses (control statements must be sent alone). This wrapper only splits
 * that text into single statements; semantics are unchanged. LIMIT: if an `identity_resolution` role exists
 * in the test DB the SET LOCAL ROLE would stick for the rest of the outer transaction (the adapter commits
 * nothing), so such a database must not be used for these laws.
 */
export function splitControlStatements<P extends { connect(): Promise<any> }>(pool: P): P {
  return {
    connect: async () => {
      const lease = await pool.connect();
      return {
        release: () => lease.release(),
        query: async (sql: string, params?: unknown[]) => {
          if (params === undefined && /^\s*BEGIN\s*;/i.test(sql)) {
            let last: unknown = { rows: [] };
            for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) last = await lease.query(stmt);
            return last;
          }
          return lease.query(sql, params);
        },
      };
    },
  } as unknown as P;
}

/** identity's resolveWithRole logs a console.warn on every resolve when the role is not provisioned; mute only that line. */
export function muteIdentityRoleWarning(): () => void {
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].startsWith("identity: identity_resolution role not provisioned")) return;
    original(...args);
  };
  return () => {
    console.warn = original;
  };
}

/**
 * Indexing schema for the visibility laws: applies every indexing migration when `documents` is missing, and (for a test
 * database whose schema predates it) the idempotent 0027 visibility migration when `documents.visibility` is absent.
 * Runs inside the lexlegis outer transaction, so nothing is left behind.
 */
export async function ensureIndexingVisibilitySchema(db: Queryable): Promise<void> {
  const dir = path.join(PACKAGES, "indexing/src/adapters/postgres/migrations");
  await db.query("CREATE EXTENSION IF NOT EXISTS vector");
  if (await missing(db, "public.documents")) for (const s of sqlFiles(dir)) await db.query(s);
  const { rows } = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'visibility'");
  if (rows.length === 0) for (const s of sqlFiles(dir, ["0027_documents_visibility.sql", "0028_documents_expires_at.sql", "0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql"])) await db.query(s);
  // plan-memory-groups.md G2: idempotent; a database whose documents table predates group_id gets 0031_documents_group_visibility.sql.
  const grp = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'group_id'");
  if (grp.rows.length === 0) for (const s of sqlFiles(dir, ["0031_documents_group_visibility.sql"])) await db.query(s);
  // plan-memory-reflect.md Phase 2: a database whose memory_costing_settings predates reflect gets 0032_memory_costing_reflect.sql.
  const rf = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'memory_costing_settings' AND column_name = 'reflect_enabled'");
  if (rf.rows.length === 0) for (const s of sqlFiles(dir, ["0032_memory_costing_reflect.sql"])) await db.query(s);
}

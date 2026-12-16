// Helpers shared by the one-off ops scripts in tools/.
import { Pool, type PoolClient } from "pg";

import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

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

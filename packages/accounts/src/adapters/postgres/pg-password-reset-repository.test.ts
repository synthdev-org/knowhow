// Unit majority for PgPasswordResetRepository (rule-testing rule 1).
// Exercises row-mapping (snake_case columns -> the camelCase PasswordReset
// DTO, including the BYTEA token_hash -> hex-string mapping), the
// bootstrapping findByTokenHash path against a faked PgClient, and the
// management-path SET-LOCAL-then-write sequence against a faked PgPool —
// all against faked ports (rule-testing rule 4), never a real Postgres
// connection.

import { describe, expect, it } from "vitest";

import { PgPasswordResetRepository } from "./pg-password-reset-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TOKEN_HASH = Buffer.from("password-reset-token-hash");

const PASSWORD_RESET_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  tenant_id: "22222222-2222-2222-2222-222222222222",
  user_id: "33333333-3333-3333-3333-333333333333",
  token_hash: TOKEN_HASH,
  status: "pending" as const,
  expires_at: "2026-01-02T00:00:00.000Z",
  created_at: "2026-01-01T00:00:00.000Z",
};

function fakeResolutionClient(rows: unknown[]): {
  client: PgClient;
  calls: Array<{ sql: string; params?: unknown[] }>;
} {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client: PgClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as never[] };
    },
  };
  return { client, calls };
}

function fakePool(
  handler: (sql: string, params?: unknown[]) => { rows: unknown[] } | Promise<{ rows: unknown[] }>,
): PgPool & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let released = false;
  const client: PgPoolClient = {
    query: async <T = unknown>(sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      const result = await handler(sql, params);
      return result as { rows: T[] };
    },
    release: () => {
      released = true;
    },
  };
  return {
    calls,
    get released() {
      return released;
    },
    connect: async () => client,
  };
}

describe("PgPasswordResetRepository.findByTokenHash", () => {
  it("maps a resolved row's snake_case columns, hex-encoding the BYTEA token_hash", async () => {
    const { client } = fakeResolutionClient([PASSWORD_RESET_ROW]);
    const repo = new PgPasswordResetRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByTokenHash(TOKEN_HASH)).resolves.toEqual({
      id: PASSWORD_RESET_ROW.id,
      tenantId: PASSWORD_RESET_ROW.tenant_id,
      userId: PASSWORD_RESET_ROW.user_id,
      tokenHash: TOKEN_HASH.toString("hex"),
      status: "pending",
      expiresAt: PASSWORD_RESET_ROW.expires_at,
      createdAt: PASSWORD_RESET_ROW.created_at,
    });
  });

  it("normalizes Date-typed timestamptz columns to ISO strings (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      {
        ...PASSWORD_RESET_ROW,
        expires_at: new Date("2026-01-02T00:00:00.000Z"),
        created_at: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);
    const repo = new PgPasswordResetRepository(client, fakePool(() => ({ rows: [] })));

    const reset = await repo.findByTokenHash(TOKEN_HASH);

    expect(reset?.expiresAt).toBe("2026-01-02T00:00:00.000Z");
    expect(reset?.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("returns null when no row matches the token hash", async () => {
    const { client } = fakeResolutionClient([]);
    const repo = new PgPasswordResetRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByTokenHash(TOKEN_HASH)).resolves.toBeNull();
  });

  it("sends the resolve_password_reset_by_token SECURITY DEFINER SQL with the token hash as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const repo = new PgPasswordResetRepository(client, fakePool(() => ({ rows: [] })));

    await repo.findByTokenHash(TOKEN_HASH);

    expect(calls).toEqual([
      { sql: "SELECT * FROM accounts.resolve_password_reset_by_token($1)", params: [TOKEN_HASH] },
    ]);
  });
});

describe("PgPasswordResetRepository.insert", () => {
  it("sets app.tenant_id before inserting, commits, releases, and returns the mapped row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.password_reset")) {
        return { rows: [PASSWORD_RESET_ROW] };
      }
      return { rows: [] };
    });
    const repo = new PgPasswordResetRepository(resolutionClient, pool);

    const result = await repo.insert({
      tenantId: PASSWORD_RESET_ROW.tenant_id,
      userId: PASSWORD_RESET_ROW.user_id,
      tokenHash: TOKEN_HASH,
      expiresAt: PASSWORD_RESET_ROW.expires_at,
    });

    expect(result.id).toBe(PASSWORD_RESET_ROW.id);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "INSERT",
      "COMMIT",
    ]);
    expect(pool.calls[1]?.params).toEqual([PASSWORD_RESET_ROW.tenant_id]);
    expect(pool.calls[2]?.params).toEqual([
      PASSWORD_RESET_ROW.tenant_id,
      PASSWORD_RESET_ROW.user_id,
      TOKEN_HASH,
      PASSWORD_RESET_ROW.expires_at,
    ]);
    expect(pool.released).toBe(true);
  });

  it("throws when the INSERT returns no row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgPasswordResetRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: PASSWORD_RESET_ROW.tenant_id,
        userId: PASSWORD_RESET_ROW.user_id,
        tokenHash: TOKEN_HASH,
        expiresAt: PASSWORD_RESET_ROW.expires_at,
      }),
    ).rejects.toThrow("accounts.password_reset insert returned no row");
  });
});

describe("PgPasswordResetRepository.markUsed", () => {
  it("marks the token used, scoped to tenant and id", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgPasswordResetRepository(resolutionClient, pool);

    await repo.markUsed(PASSWORD_RESET_ROW.tenant_id, PASSWORD_RESET_ROW.id);

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.password_reset"));
    expect(updateCall?.sql).toContain("status = 'used'");
    expect(updateCall?.params).toEqual([PASSWORD_RESET_ROW.tenant_id, PASSWORD_RESET_ROW.id]);
  });
});

// Unit majority for PgSessionStore (rule-testing rule 1). Exercises
// row-mapping (snake_case columns -> the camelCase Session DTO, including
// the BYTEA token_hash -> hex-string mapping), the bootstrapping
// findByTokenHash path against a faked PgClient, and the management-path
// SET-LOCAL-then-write/revoke sequence against a faked PgPool — including
// idempotent revoke (architecture rule 12) — all against faked ports
// (rule-testing rule 4), never a real Postgres connection.

import { describe, expect, it } from "vitest";

import { PgSessionStore } from "./pg-session-store.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TOKEN_HASH = Buffer.from("session-token-hash");

const SESSION_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  user_id: "22222222-2222-2222-2222-222222222222",
  tenant_id: "33333333-3333-3333-3333-333333333333",
  token_hash: TOKEN_HASH,
  created_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-01-02T00:00:00.000Z",
  revoked_at: null as string | null,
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

describe("PgSessionStore.findByTokenHash", () => {
  it("maps a resolved row's snake_case columns, hex-encoding the BYTEA token_hash", async () => {
    const { client } = fakeResolutionClient([SESSION_ROW]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await expect(store.findByTokenHash(TOKEN_HASH)).resolves.toEqual({
      id: SESSION_ROW.id,
      userId: SESSION_ROW.user_id,
      tenantId: SESSION_ROW.tenant_id,
      tokenHash: TOKEN_HASH.toString("hex"),
      createdAt: SESSION_ROW.created_at,
      expiresAt: SESSION_ROW.expires_at,
      revokedAt: null,
    });
  });

  it("normalizes Date-typed timestamptz columns to ISO strings (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      {
        ...SESSION_ROW,
        created_at: new Date("2026-01-01T00:00:00.000Z"),
        expires_at: new Date("2026-01-02T00:00:00.000Z"),
        revoked_at: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    const session = await store.findByTokenHash(TOKEN_HASH);

    expect(session?.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(session?.expiresAt).toBe("2026-01-02T00:00:00.000Z");
    expect(session?.revokedAt).toBe("2026-01-01T12:00:00.000Z");
  });

  it("returns null when no row matches the token hash", async () => {
    const { client } = fakeResolutionClient([]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await expect(store.findByTokenHash(TOKEN_HASH)).resolves.toBeNull();
  });

  it("sends the resolve_session_by_token SECURITY DEFINER SQL with the token hash as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await store.findByTokenHash(TOKEN_HASH);

    expect(calls).toEqual([
      { sql: "SELECT * FROM accounts.resolve_session_by_token($1)", params: [TOKEN_HASH] },
    ]);
  });
});

describe("PgSessionStore.findByTokenHashWithUser", () => {
  const SESSION_WITH_USER_ROW = {
    ...SESSION_ROW,
    user_email: "user@acme.test",
    user_role: "admin" as const,
    user_status: "active" as const,
  };

  it("maps the joined row into the session + user-snapshot DTO", async () => {
    const { client } = fakeResolutionClient([SESSION_WITH_USER_ROW]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await expect(store.findByTokenHashWithUser(TOKEN_HASH)).resolves.toEqual({
      session: {
        id: SESSION_ROW.id,
        userId: SESSION_ROW.user_id,
        tenantId: SESSION_ROW.tenant_id,
        tokenHash: TOKEN_HASH.toString("hex"),
        createdAt: SESSION_ROW.created_at,
        expiresAt: SESSION_ROW.expires_at,
        revokedAt: null,
      },
      user: {
        id: SESSION_ROW.user_id,
        tenantId: SESSION_ROW.tenant_id,
        email: "user@acme.test",
        role: "admin",
        status: "active",
      },
    });
  });

  it("normalizes Date-typed timestamptz columns to ISO strings (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      {
        ...SESSION_WITH_USER_ROW,
        created_at: new Date("2026-01-01T00:00:00.000Z"),
        expires_at: new Date("2026-01-02T00:00:00.000Z"),
      },
    ]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    const resolved = await store.findByTokenHashWithUser(TOKEN_HASH);

    expect(resolved?.session.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(resolved?.session.expiresAt).toBe("2026-01-02T00:00:00.000Z");
    expect(resolved?.session.revokedAt).toBeNull();
  });

  it("returns null when no row matches the token hash", async () => {
    const { client } = fakeResolutionClient([]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await expect(store.findByTokenHashWithUser(TOKEN_HASH)).resolves.toBeNull();
  });

  it("sends the resolve_session_with_user SECURITY DEFINER SQL with the token hash as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const store = new PgSessionStore(client, fakePool(() => ({ rows: [] })));

    await store.findByTokenHashWithUser(TOKEN_HASH);

    expect(calls).toEqual([
      { sql: "SELECT * FROM accounts.resolve_session_with_user($1)", params: [TOKEN_HASH] },
    ]);
  });
});

describe("PgSessionStore.insert", () => {
  it("sets app.tenant_id before inserting, commits, releases, and returns the mapped row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.session")) {
        return { rows: [SESSION_ROW] };
      }
      return { rows: [] };
    });
    const store = new PgSessionStore(resolutionClient, pool);

    const result = await store.insert({
      userId: SESSION_ROW.user_id,
      tenantId: SESSION_ROW.tenant_id,
      tokenHash: TOKEN_HASH,
      expiresAt: SESSION_ROW.expires_at,
    });

    expect(result.id).toBe(SESSION_ROW.id);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "INSERT",
      "COMMIT",
    ]);
    expect(pool.calls[1]?.params).toEqual([SESSION_ROW.tenant_id]);
    expect(pool.calls[2]?.params).toEqual([
      SESSION_ROW.user_id,
      SESSION_ROW.tenant_id,
      TOKEN_HASH,
      SESSION_ROW.expires_at,
    ]);
    expect(pool.released).toBe(true);
  });

  it("throws when the INSERT returns no row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const store = new PgSessionStore(resolutionClient, pool);

    await expect(
      store.insert({
        userId: SESSION_ROW.user_id,
        tenantId: SESSION_ROW.tenant_id,
        tokenHash: TOKEN_HASH,
        expiresAt: SESSION_ROW.expires_at,
      }),
    ).rejects.toThrow("accounts.session insert returned no row");
  });
});

describe("PgSessionStore.revoke", () => {
  it("scopes the revoke to tenant and id, guarded to not-already-revoked rows (idempotent)", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const store = new PgSessionStore(resolutionClient, pool);

    await store.revoke(SESSION_ROW.tenant_id, SESSION_ROW.id);

    const revokeCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.session SET revoked_at"));
    expect(revokeCall?.sql).toContain("revoked_at IS NULL");
    expect(revokeCall?.params).toEqual([SESSION_ROW.tenant_id, SESSION_ROW.id]);
  });

  it("succeeds without error when called on an already-revoked session (idempotent, architecture rule 12)", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const store = new PgSessionStore(resolutionClient, pool);

    await expect(store.revoke(SESSION_ROW.tenant_id, SESSION_ROW.id)).resolves.toBeUndefined();
  });
});

describe("PgSessionStore.revokeAllForUser", () => {
  it("scopes the bulk revoke to tenant and user", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const store = new PgSessionStore(resolutionClient, pool);

    await store.revokeAllForUser(SESSION_ROW.tenant_id, SESSION_ROW.user_id);

    const revokeCall = pool.calls.find((c) =>
      c.sql.startsWith("UPDATE accounts.session SET revoked_at"),
    );
    expect(revokeCall?.params).toEqual([SESSION_ROW.tenant_id, SESSION_ROW.user_id]);
  });
});

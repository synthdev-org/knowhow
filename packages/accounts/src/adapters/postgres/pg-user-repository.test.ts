// Unit majority for PgUserRepository (rule-testing rule 1 — new logic
// requires a unit test in the same change). Exercises row-mapping
// (snake_case columns -> the camelCase User DTO), the bootstrapping
// findByEmail path against a faked PgClient, the management-path
// SET-LOCAL-then-write sequence against a faked PgPool, and the
// unique-violation -> EmailAlreadyInUseError translation — all against
// faked ports (rule-testing rule 4), never a real Postgres connection.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, LastAdminError } from "../../domain/errors.js";
import { PgUserRepository } from "./pg-user-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const USER_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  tenant_id: "22222222-2222-2222-2222-222222222222",
  email: "admin@acme.test",
  password_hash: "argon2id$hash",
  role: "admin" as const,
  status: "active" as const,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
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

describe("PgUserRepository.findByEmail", () => {
  it("maps a resolved row's snake_case columns to the camelCase User shape", async () => {
    const { client } = fakeResolutionClient([USER_ROW]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByEmail("admin@acme.test")).resolves.toEqual({
      id: USER_ROW.id,
      tenantId: USER_ROW.tenant_id,
      email: USER_ROW.email,
      passwordHash: USER_ROW.password_hash,
      role: "admin",
      status: "active",
      createdAt: USER_ROW.created_at,
      updatedAt: USER_ROW.updated_at,
    });
  });

  it("normalizes Date-typed timestamptz columns to ISO strings (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      {
        ...USER_ROW,
        created_at: new Date("2026-01-01T00:00:00.000Z"),
        updated_at: new Date("2026-01-02T00:00:00.000Z"),
      },
    ]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    const user = await repo.findByEmail("admin@acme.test");

    expect(user?.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(user?.updatedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("returns null when no row matches the email", async () => {
    const { client } = fakeResolutionClient([]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByEmail("nobody@acme.test")).resolves.toBeNull();
  });

  it("sends the resolve_user_by_email SECURITY DEFINER SQL with the email as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await repo.findByEmail("admin@acme.test");

    expect(calls).toEqual([
      { sql: "SELECT * FROM accounts.resolve_user_by_email($1)", params: ["admin@acme.test"] },
    ]);
  });
});

describe("PgUserRepository.emailInUse", () => {
  it("sends the email_in_use SECURITY DEFINER SQL on the resolution client with the email as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([{ in_use: false }]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await repo.emailInUse("admin@acme.test");

    expect(calls).toEqual([
      { sql: "SELECT accounts.email_in_use($1) AS in_use", params: ["admin@acme.test"] },
    ]);
  });

  it("returns true when the function reports the email is taken", async () => {
    const { client } = fakeResolutionClient([{ in_use: true }]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.emailInUse("admin@acme.test")).resolves.toBe(true);
  });

  it("returns false when the function reports the email is free", async () => {
    const { client } = fakeResolutionClient([{ in_use: false }]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.emailInUse("nobody@acme.test")).resolves.toBe(false);
  });
});

describe("PgUserRepository.insert", () => {
  it("sets app.tenant_id before inserting, commits, releases, and returns the mapped row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [USER_ROW] };
      }
      return { rows: [] };
    });
    const repo = new PgUserRepository(resolutionClient, pool);

    const result = await repo.insert({
      tenantId: USER_ROW.tenant_id,
      email: USER_ROW.email,
      passwordHash: USER_ROW.password_hash,
      role: "admin",
    });

    expect(result.id).toBe(USER_ROW.id);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "INSERT",
      "COMMIT",
    ]);
    expect(pool.calls[1]?.params).toEqual([USER_ROW.tenant_id]);
    expect(pool.calls[2]?.params).toEqual([
      USER_ROW.tenant_id,
      USER_ROW.email,
      USER_ROW.password_hash,
      "admin",
    ]);
    expect(pool.released).toBe(true);
  });

  it("throws when the INSERT returns no row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: USER_ROW.tenant_id,
        email: USER_ROW.email,
        passwordHash: USER_ROW.password_hash,
        role: "admin",
      }),
    ).rejects.toThrow("accounts.user insert returned no row");
  });

  it("translates a unique-violation into EmailAlreadyInUseError and rolls back", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        const error = new Error("duplicate key value violates unique constraint") as Error & {
          code: string;
        };
        error.code = "23505";
        throw error;
      }
      return { rows: [] };
    });
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: USER_ROW.tenant_id,
        email: USER_ROW.email,
        passwordHash: USER_ROW.password_hash,
        role: "admin",
      }),
    ).rejects.toBeInstanceOf(EmailAlreadyInUseError);

    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "INSERT",
      "ROLLBACK",
    ]);
    expect(pool.released).toBe(true);
  });

  it("throws (not EmailAlreadyInUseError) for an unrelated database error", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        throw new Error("connection reset");
      }
      return { rows: [] };
    });
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: USER_ROW.tenant_id,
        email: USER_ROW.email,
        passwordHash: USER_ROW.password_hash,
        role: "admin",
      }),
    ).rejects.toThrow("connection reset");
  });
});

describe("PgUserRepository.findById", () => {
  it("scopes the lookup to both tenant and id, returning null on no match", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(repo.findById(USER_ROW.tenant_id, "unknown-id")).resolves.toBeNull();

    const selectCall = pool.calls.find((c) => c.sql.includes("SELECT * FROM accounts.user"));
    expect(selectCall?.params).toEqual([USER_ROW.tenant_id, "unknown-id"]);
  });
});

describe("PgUserRepository.findActiveByTenantId", () => {
  it("scopes the query to the tenant and filters to active status", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("SELECT * FROM accounts.user")) {
        return { rows: [USER_ROW] };
      }
      return { rows: [] };
    });
    const repo = new PgUserRepository(resolutionClient, pool);

    const result = await repo.findActiveByTenantId(USER_ROW.tenant_id);

    expect(result).toEqual([
      {
        id: USER_ROW.id,
        tenantId: USER_ROW.tenant_id,
        email: USER_ROW.email,
        passwordHash: USER_ROW.password_hash,
        role: "admin",
        status: "active",
        createdAt: USER_ROW.created_at,
        updatedAt: USER_ROW.updated_at,
      },
    ]);
    const selectCall = pool.calls.find((c) => c.sql.includes("SELECT * FROM accounts.user"));
    expect(selectCall?.sql).toContain("status = 'active'");
    expect(selectCall?.params).toEqual([USER_ROW.tenant_id]);
  });
});

// The "last admin" guard's SERIALIZATION property (the FOR UPDATE locking
// behavior itself) is a real-Postgres concern proven by
// accounts-management.integration.test.ts's concurrency suite, not by SQL-
// substring assertions here (rule-testing rule 2) — these unit tests pin
// only the guard's observable in-transaction BEHAVIOR against a faked pool:
// which admin rosters abort with LastAdminError (rolling back, never
// issuing the UPDATE) and which proceed.
describe("PgUserRepository last-admin guard (updateRole to member / updateStatus to suspended)", () => {
  /** Faked pool whose active-admin lock query reports `adminIds`. */
  function poolWithActiveAdmins(adminIds: string[]) {
    return fakePool((sql) => {
      if (sql.includes("FOR UPDATE")) {
        return { rows: adminIds.map((id) => ({ id })) };
      }
      return { rows: [] };
    });
  }

  it("demoting the tenant's only active admin throws LastAdminError, rolls back, and never issues the UPDATE", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = poolWithActiveAdmins([USER_ROW.id]);
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(repo.updateRole(USER_ROW.tenant_id, USER_ROW.id, "member")).rejects.toBeInstanceOf(
      LastAdminError,
    );

    expect(pool.calls.some((c) => c.sql.startsWith("UPDATE accounts.user"))).toBe(false);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toContain("ROLLBACK");
    expect(pool.released).toBe(true);
  });

  it("demoting an admin proceeds inside the same transaction when another active admin remains", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = poolWithActiveAdmins([USER_ROW.id, "other-admin"]);
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateRole(USER_ROW.tenant_id, USER_ROW.id, "member");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET role"));
    expect(updateCall?.params).toEqual(["member", USER_ROW.tenant_id, USER_ROW.id]);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toContain("COMMIT");
  });

  it("suspending the tenant's only active admin throws LastAdminError and never issues the UPDATE", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = poolWithActiveAdmins([USER_ROW.id]);
    const repo = new PgUserRepository(resolutionClient, pool);

    await expect(
      repo.updateStatus(USER_ROW.tenant_id, USER_ROW.id, "suspended"),
    ).rejects.toBeInstanceOf(LastAdminError);

    expect(pool.calls.some((c) => c.sql.startsWith("UPDATE accounts.user"))).toBe(false);
    expect(pool.released).toBe(true);
  });

  it("suspending a target that is not among the active admins proceeds even when the tenant has only one admin", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = poolWithActiveAdmins(["some-admin"]);
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateStatus(USER_ROW.tenant_id, "a-plain-member", "suspended");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET status"));
    expect(updateCall?.params).toEqual(["suspended", USER_ROW.tenant_id, "a-plain-member"]);
  });

  it("reactivating (status 'active') is unguarded and issues the UPDATE directly", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateStatus(USER_ROW.tenant_id, USER_ROW.id, "active");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET status"));
    expect(updateCall?.params).toEqual(["active", USER_ROW.tenant_id, USER_ROW.id]);
  });
});

describe("PgUserRepository revokes the invitations of a user who is not steadily an active admin", () => {
  it.each([
    ["demoted", true, false, true],
    ["promoted", false, true, true],
    ["left a non-admin", false, false, true],
    ["left an active admin", true, true, false],
  ])("when %s", async (_name, before, after, revokes) => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.startsWith("UPDATE accounts.user")) return { rows: [{ active_admin: after }] };
      if (sql.startsWith("SELECT role")) return { rows: [{ active_admin: before }] };
      return { rows: [] };
    });
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateRole(USER_ROW.tenant_id, USER_ROW.id, "admin");

    const revoke = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.invitation"));
    expect(revoke?.params).toEqual(revokes ? [USER_ROW.tenant_id, USER_ROW.id] : undefined);
    const dropLink = pool.calls.find((c) => c.sql.startsWith("DELETE FROM accounts.invite_link"));
    expect(dropLink?.params).toEqual(revokes ? [USER_ROW.tenant_id, USER_ROW.id] : undefined);
  });
});

describe("PgUserRepository.updateRole/updateStatus/updatePasswordHash", () => {
  it("updates the role scoped to tenant and id, bumping updated_at", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateRole(USER_ROW.tenant_id, USER_ROW.id, "member");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET role"));
    expect(updateCall?.sql).toContain("updated_at = now()");
    expect(updateCall?.params).toEqual(["member", USER_ROW.tenant_id, USER_ROW.id]);
  });

  it("updates status scoped to tenant and id", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updateStatus(USER_ROW.tenant_id, USER_ROW.id, "suspended");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET status"));
    expect(updateCall?.params).toEqual(["suspended", USER_ROW.tenant_id, USER_ROW.id]);
  });

  it("updates password_hash scoped to tenant and id", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgUserRepository(resolutionClient, pool);

    await repo.updatePasswordHash(USER_ROW.tenant_id, USER_ROW.id, "new-hash");

    const updateCall = pool.calls.find((c) => c.sql.startsWith("UPDATE accounts.user SET password_hash"));
    expect(updateCall?.params).toEqual(["new-hash", USER_ROW.tenant_id, USER_ROW.id]);
  });
});

describe("PgUserRepository.anyUserExists", () => {
  it("asks the any_user_exists SECURITY DEFINER function on the resolution client, with no parameters", async () => {
    const { client, calls } = fakeResolutionClient([{ any_exists: true }]);
    const repo = new PgUserRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.anyUserExists()).resolves.toBe(true);
    expect(calls).toEqual([{ sql: "SELECT accounts.any_user_exists() AS any_exists", params: undefined }]);
  });

  it("is false when the function says so or returns nothing", async () => {
    await expect(new PgUserRepository(fakeResolutionClient([{ any_exists: false }]).client, fakePool(() => ({ rows: [] }))).anyUserExists()).resolves.toBe(false);
    await expect(new PgUserRepository(fakeResolutionClient([]).client, fakePool(() => ({ rows: [] }))).anyUserExists()).resolves.toBe(false);
  });
});

describe("PgUserRepository.insertFirstAdmin", () => {
  const INPUT = { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: USER_ROW.password_hash, role: "admin" as const };

  it("takes the claim lock, re-checks for any user, then inserts, in one transaction", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("any_user_exists")) return { rows: [{ any_exists: false }] };
      if (sql.startsWith("\n  INSERT")) return { rows: [USER_ROW] };
      return { rows: [] };
    });
    const repo = new PgUserRepository(fakeResolutionClient([]).client, pool);

    await expect(repo.insertFirstAdmin(INPUT)).resolves.toMatchObject({ id: USER_ROW.id, role: "admin" });

    const sqls = pool.calls.map((c) => c.sql.trim().split("\n")[0]);
    expect(sqls[0]).toBe("BEGIN");
    expect(pool.calls[2]?.sql).toContain("pg_advisory_xact_lock");
    expect(pool.calls[3]?.sql).toContain("any_user_exists");
    expect(pool.calls[4]?.sql).toContain("INSERT INTO accounts.user");
    expect(sqls.at(-1)).toBe("COMMIT");
  });

  it("returns null and inserts nothing when a user already exists (lost the race)", async () => {
    const pool = fakePool((sql) => (sql.includes("any_user_exists") ? { rows: [{ any_exists: true }] } : { rows: [] }));
    const repo = new PgUserRepository(fakeResolutionClient([]).client, pool);

    await expect(repo.insertFirstAdmin(INPUT)).resolves.toBeNull();
    expect(pool.calls.some((c) => c.sql.includes("INSERT INTO accounts.user"))).toBe(false);
  });

  it("translates a unique violation to EmailAlreadyInUseError", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("any_user_exists")) return { rows: [{ any_exists: false }] };
      if (sql.includes("INSERT INTO accounts.user")) throw Object.assign(new Error("dup"), { code: "23505" });
      return { rows: [] };
    });
    const repo = new PgUserRepository(fakeResolutionClient([]).client, pool);

    await expect(repo.insertFirstAdmin(INPUT)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });
});

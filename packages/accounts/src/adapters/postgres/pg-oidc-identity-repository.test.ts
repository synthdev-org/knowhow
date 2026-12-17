// Unit majority for PgOidcIdentityRepository (rule-testing rule 1 — new
// logic requires a unit test in the same change). Exercises row-mapping
// (snake_case columns -> the camelCase DTOs, including the Date->ISO
// normalization), the bootstrapping findBySubject path against a faked
// PgClient, the management-path SET-LOCAL-then-write sequence for
// provisionUser against a faked PgPool, its two defensive no-row guards, and
// the unique-violation -> EmailAlreadyInUseError translation — all against
// faked ports (rule-testing rule 4), never a real Postgres connection.
// Complements pg-oidc-identity-repository.integration.test.ts, which proves
// the same behavior against real Postgres (RLS, real trigger-suppressed
// no-row cases, real FK violations).

import { describe, expect, it, vi } from "vitest";

import { EmailAlreadyInUseError } from "../../domain/errors.js";
import { PgOidcIdentityRepository } from "./pg-oidc-identity-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const IDENTITY_ROW = {
  id: "33333333-3333-3333-3333-333333333333",
  tenant_id: "22222222-2222-2222-2222-222222222222",
  user_id: "11111111-1111-1111-1111-111111111111",
  issuer: "https://idp.example.com",
  subject: "oidc-subject-1",
  created_at: "2026-01-01T00:00:00.000Z",
};

const USER_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  tenant_id: "22222222-2222-2222-2222-222222222222",
  email: "jit@acme.test",
  password_hash: null,
  role: "member" as const,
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

describe("PgOidcIdentityRepository.findBySubject", () => {
  it("maps a resolved row's snake_case columns to the camelCase OidcIdentity shape", async () => {
    const { client } = fakeResolutionClient([IDENTITY_ROW]);
    const repo = new PgOidcIdentityRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findBySubject(IDENTITY_ROW.tenant_id, IDENTITY_ROW.issuer, IDENTITY_ROW.subject)).resolves.toEqual({
      id: IDENTITY_ROW.id,
      tenantId: IDENTITY_ROW.tenant_id,
      userId: IDENTITY_ROW.user_id,
      issuer: IDENTITY_ROW.issuer,
      subject: IDENTITY_ROW.subject,
      createdAt: IDENTITY_ROW.created_at,
    });
  });

  it("normalizes a Date-typed created_at column to an ISO string (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      { ...IDENTITY_ROW, created_at: new Date("2026-02-03T04:05:06.000Z") },
    ]);
    const repo = new PgOidcIdentityRepository(client, fakePool(() => ({ rows: [] })));

    const identity = await repo.findBySubject(IDENTITY_ROW.tenant_id, IDENTITY_ROW.issuer, IDENTITY_ROW.subject);

    expect(identity?.createdAt).toBe("2026-02-03T04:05:06.000Z");
  });

  it("returns null when no row matches the (tenantId, issuer, subject) triple", async () => {
    const { client } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findBySubject(IDENTITY_ROW.tenant_id, IDENTITY_ROW.issuer, "no-such-subject")).resolves.toBeNull();
  });

  it("sends the resolve_oidc_identity_by_subject SECURITY DEFINER SQL with tenantId, issuer and subject as the bound parameters, in that order", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(client, fakePool(() => ({ rows: [] })));

    await repo.findBySubject(IDENTITY_ROW.tenant_id, IDENTITY_ROW.issuer, IDENTITY_ROW.subject);

    expect(calls).toEqual([
      {
        sql: "SELECT * FROM accounts.resolve_oidc_identity_by_subject($1, $2, $3)",
        params: [IDENTITY_ROW.tenant_id, IDENTITY_ROW.issuer, IDENTITY_ROW.subject],
      },
    ]);
  });
});

describe("PgOidcIdentityRepository.provisionUser", () => {
  it("sets app.tenant_id, inserts accounts.user then accounts.oidc_identity, commits, releases, and returns both mapped rows", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [USER_ROW] };
      }
      if (sql.includes("INSERT INTO accounts.oidc_identity")) {
        return { rows: [IDENTITY_ROW] };
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    const result = await repo.provisionUser(
      { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );

    expect(result.user).toEqual({
      id: USER_ROW.id,
      tenantId: USER_ROW.tenant_id,
      email: USER_ROW.email,
      passwordHash: null,
      role: "member",
      status: "active",
      createdAt: USER_ROW.created_at,
      updatedAt: USER_ROW.updated_at,
    });
    expect(result.identity).toEqual({
      id: IDENTITY_ROW.id,
      tenantId: IDENTITY_ROW.tenant_id,
      userId: IDENTITY_ROW.user_id,
      issuer: IDENTITY_ROW.issuer,
      subject: IDENTITY_ROW.subject,
      createdAt: IDENTITY_ROW.created_at,
    });

    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "SELECT",
      "INSERT",
      "INSERT",
      "COMMIT",
    ]);
    expect(pool.calls[1]?.params).toEqual([USER_ROW.tenant_id]);
    expect(pool.calls[2]?.params).toEqual([USER_ROW.tenant_id, USER_ROW.email]);
    expect(pool.calls[3]?.params).toEqual([USER_ROW.tenant_id, USER_ROW.email]);
    expect(pool.calls[4]?.params).toEqual([USER_ROW.tenant_id, USER_ROW.email, null, "member"]);
    expect(pool.calls[5]?.params).toEqual([USER_ROW.tenant_id, USER_ROW.id, IDENTITY_ROW.issuer, IDENTITY_ROW.subject]);
    expect(pool.released).toBe(true);
  });

  it.each([
    ["the pending invitation's role", [{ id: "invitation-1", role: "admin" }], "admin", 1],
    ["the given role when no invitation is pending", [], "member", 0],
  ])("inserts the user with %s", async (_name, invitations, role, audits) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const pool = fakePool((sql) => {
      if (sql.includes("FOR SHARE")) {
        return { rows: [{ id: "sender" }] };
      }
      if (sql.includes("UPDATE accounts.invitation")) {
        return { rows: invitations };
      }
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [USER_ROW] };
      }
      return { rows: sql.includes("INSERT INTO accounts.oidc_identity") ? [IDENTITY_ROW] : [] };
    });
    const repo = new PgOidcIdentityRepository(fakeResolutionClient([]).client, pool);

    await repo.provisionUser(
      { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );

    expect(pool.calls.find((c) => c.sql.includes("INSERT INTO accounts.user"))?.params?.[3]).toBe(role);
    expect(info).toHaveBeenCalledTimes(audits);
    info.mockRestore();
  });

  it("throws a descriptive error and never attempts the identity insert when the accounts.user INSERT returns no row", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [] };
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    await expect(
      repo.provisionUser(
        { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
        IDENTITY_ROW.issuer,
        IDENTITY_ROW.subject,
      ),
    ).rejects.toThrow("accounts.user insert (JIT provisioning) returned no row");

    expect(pool.calls.some((c) => c.sql.includes("INSERT INTO accounts.oidc_identity"))).toBe(false);
  });

  it("throws a descriptive error when the accounts.oidc_identity INSERT returns no row, even though accounts.user succeeded", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [USER_ROW] };
      }
      if (sql.includes("INSERT INTO accounts.oidc_identity")) {
        return { rows: [] };
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    await expect(
      repo.provisionUser(
        { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
        IDENTITY_ROW.issuer,
        IDENTITY_ROW.subject,
      ),
    ).rejects.toThrow("accounts.oidc_identity insert (JIT provisioning) returned no row");
  });

  it("translates a unique-violation into EmailAlreadyInUseError, using the requested email, and rolls back", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        const error = new Error("duplicate key value violates unique constraint") as Error & { code: string };
        error.code = "23505";
        throw error;
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    const attempt = repo.provisionUser(
      { tenantId: USER_ROW.tenant_id, email: "dup@acme.test", passwordHash: null, role: "member" },
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );

    await expect(attempt).rejects.toBeInstanceOf(EmailAlreadyInUseError);
    await expect(attempt).rejects.toThrow(/dup@acme\.test/);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN", "SELECT", "SELECT", "SELECT", "INSERT", "ROLLBACK"]);
    expect(pool.released).toBe(true);
  });

  it("propagates an unrelated database error unchanged (not EmailAlreadyInUseError) and still rolls back", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        throw new Error("connection reset");
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    const attempt = repo.provisionUser(
      { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );

    await expect(attempt).rejects.not.toBeInstanceOf(EmailAlreadyInUseError);
    await expect(attempt).rejects.toThrow("connection reset");
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toContain("ROLLBACK");
    expect(pool.released).toBe(true);
  });

  it("a unique-violation surfacing on the accounts.oidc_identity insert (not the accounts.user insert) is also translated to EmailAlreadyInUseError", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) {
        return { rows: [USER_ROW] };
      }
      if (sql.includes("INSERT INTO accounts.oidc_identity")) {
        const error = new Error("duplicate key value violates unique constraint") as Error & { code: string };
        error.code = "23505";
        throw error;
      }
      return { rows: [] };
    });
    const { client: resolutionClient } = fakeResolutionClient([]);
    const repo = new PgOidcIdentityRepository(resolutionClient, pool);

    await expect(
      repo.provisionUser(
        { tenantId: USER_ROW.tenant_id, email: USER_ROW.email, passwordHash: null, role: "member" },
        IDENTITY_ROW.issuer,
        IDENTITY_ROW.subject,
      ),
    ).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });
});

describe("PgOidcIdentityRepository.linkUser hands over an invite-link account (Q11)", () => {
  const linkWith = async (joinedByLink: boolean) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.oidc_identity")) return { rows: [IDENTITY_ROW] };
      if (sql.includes("SELECT joined_by_link")) return { rows: [{ joined_by_link: joinedByLink }] };
      return { rows: [] };
    });
    await new PgOidcIdentityRepository(fakeResolutionClient([]).client, pool).linkUser(
      IDENTITY_ROW.tenant_id,
      IDENTITY_ROW.user_id,
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );
    info.mockRestore();
    return pool.calls.map((c) => c.sql);
  };

  it("clears the password and the flag, and revokes the sessions, in the same transaction", async () => {
    const sqls = await linkWith(true);

    expect(sqls.some((q) => q.startsWith("UPDATE accounts.user SET password_hash = NULL, joined_by_link = false"))).toBe(true);
    expect(sqls.some((q) => q.startsWith("UPDATE accounts.session SET revoked_at"))).toBe(true);
    expect(sqls.indexOf("COMMIT")).toBeGreaterThan(sqls.findIndex((q) => q.startsWith("UPDATE accounts.session")));
  });

  it("leaves a normal account's password and sessions alone", async () => {
    const sqls = await linkWith(false);

    expect(sqls.some((q) => q.startsWith("UPDATE accounts."))).toBe(false);
  });
});

describe("PgOidcIdentityRepository.linkUser", () => {
  const link = (pool: PgPool) =>
    new PgOidcIdentityRepository(fakeResolutionClient([]).client, pool).linkUser(
      IDENTITY_ROW.tenant_id,
      IDENTITY_ROW.user_id,
      IDENTITY_ROW.issuer,
      IDENTITY_ROW.subject,
    );
  const failingInsert = (error: Error) =>
    fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.oidc_identity")) {
        throw error;
      }
      return { rows: [] };
    });

  it("inserts the identity under the tenant and writes an audit line", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const pool = fakePool((sql) => ({ rows: sql.includes("INSERT INTO accounts.oidc_identity") ? [IDENTITY_ROW] : [] }));

    await expect(link(pool)).resolves.toMatchObject({ userId: IDENTITY_ROW.user_id, issuer: IDENTITY_ROW.issuer });

    expect(pool.calls[1]?.params).toEqual([IDENTITY_ROW.tenant_id]);
    expect(info).toHaveBeenCalledWith("accounts: sso identity linked", {
      userId: IDENTITY_ROW.user_id,
      tenantId: IDENTITY_ROW.tenant_id,
      issuer: IDENTITY_ROW.issuer,
    });
    info.mockRestore();
  });

  it("returns null on a unique violation", async () => {
    await expect(link(failingInsert(Object.assign(new Error("duplicate"), { code: "23505" })))).resolves.toBeNull();
  });

  it("propagates any other database error", async () => {
    await expect(link(failingInsert(new Error("connection reset")))).rejects.toThrow("connection reset");
  });

  it("throws when the insert returns no row", async () => {
    await expect(link(fakePool(() => ({ rows: [] })))).rejects.toThrow("returned no row");
  });
});

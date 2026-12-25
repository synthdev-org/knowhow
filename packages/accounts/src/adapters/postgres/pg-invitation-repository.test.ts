// Unit majority for PgInvitationRepository (rule-testing rule 1). Exercises
// row-mapping (snake_case columns -> the camelCase Invitation DTO, including
// the BYTEA token_hash -> hex-string mapping), the bootstrapping
// findByTokenHash path against a faked PgClient, and the management-path
// SET-LOCAL-then-write sequence against a faked PgPool — all against faked
// ports (rule-testing rule 4), never a real Postgres connection.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, ForbiddenError } from "../../domain/errors.js";
import { PgInvitationRepository } from "./pg-invitation-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TOKEN_HASH = Buffer.from("invitation-token-hash");

const INVITATION_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  tenant_id: "22222222-2222-2222-2222-222222222222",
  email: "invitee@acme.test",
  role: "member" as const,
  invited_by_user_id: "33333333-3333-3333-3333-333333333333",
  token_hash: TOKEN_HASH,
  status: "pending" as const,
  expires_at: "2026-02-01T00:00:00.000Z",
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

describe("PgInvitationRepository.findByTokenHash", () => {
  it("maps a resolved row's snake_case columns, hex-encoding the BYTEA token_hash", async () => {
    const { client } = fakeResolutionClient([INVITATION_ROW]);
    const repo = new PgInvitationRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByTokenHash(TOKEN_HASH)).resolves.toEqual({
      id: INVITATION_ROW.id,
      tenantId: INVITATION_ROW.tenant_id,
      email: INVITATION_ROW.email,
      role: "member",
      invitedByUserId: INVITATION_ROW.invited_by_user_id,
      tokenHash: TOKEN_HASH.toString("hex"),
      status: "pending",
      expiresAt: INVITATION_ROW.expires_at,
      createdAt: INVITATION_ROW.created_at,
    });
  });

  it("normalizes Date-typed timestamptz columns to ISO strings (node-pg returns Date by default)", async () => {
    const { client } = fakeResolutionClient([
      {
        ...INVITATION_ROW,
        expires_at: new Date("2026-02-01T00:00:00.000Z"),
        created_at: new Date("2026-01-01T00:00:00.000Z"),
      },
    ]);
    const repo = new PgInvitationRepository(client, fakePool(() => ({ rows: [] })));

    const invitation = await repo.findByTokenHash(TOKEN_HASH);

    expect(invitation?.expiresAt).toBe("2026-02-01T00:00:00.000Z");
    expect(invitation?.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("returns null when no row matches the token hash", async () => {
    const { client } = fakeResolutionClient([]);
    const repo = new PgInvitationRepository(client, fakePool(() => ({ rows: [] })));

    await expect(repo.findByTokenHash(TOKEN_HASH)).resolves.toBeNull();
  });

  it("sends the resolve_invitation_by_token SECURITY DEFINER SQL with the token hash as the sole bound parameter", async () => {
    const { client, calls } = fakeResolutionClient([]);
    const repo = new PgInvitationRepository(client, fakePool(() => ({ rows: [] })));

    await repo.findByTokenHash(TOKEN_HASH);

    expect(calls).toEqual([
      { sql: "SELECT * FROM accounts.resolve_invitation_by_token($1)", params: [TOKEN_HASH] },
    ]);
  });
});

describe("PgInvitationRepository.insert", () => {
  it("sets app.tenant_id before inserting, commits, releases, and returns the mapped row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.invitation")) {
        return { rows: [INVITATION_ROW] };
      }
      return { rows: sql.includes("FOR SHARE") ? [{ id: INVITATION_ROW.invited_by_user_id }] : [] };
    });
    const repo = new PgInvitationRepository(resolutionClient, pool);

    const result = await repo.insert({
      tenantId: INVITATION_ROW.tenant_id,
      email: INVITATION_ROW.email,
      role: "member",
      invitedByUserId: INVITATION_ROW.invited_by_user_id,
      tokenHash: TOKEN_HASH,
      expiresAt: INVITATION_ROW.expires_at,
    });

    expect(result.id).toBe(INVITATION_ROW.id);
    expect(pool.calls.map((c) => c.sql.trim().split(/\s+/)[0])).toEqual([
      "BEGIN",
      "SELECT",
      "SELECT",
      "SELECT",
      "UPDATE",
      "INSERT",
      "COMMIT",
    ]);
    expect(pool.calls[1]?.params).toEqual([INVITATION_ROW.tenant_id]);
    expect(pool.calls[2]?.params).toEqual([INVITATION_ROW.tenant_id, INVITATION_ROW.email]);
    expect(pool.calls[3]?.params).toEqual([INVITATION_ROW.tenant_id, INVITATION_ROW.invited_by_user_id]);
    expect(pool.calls[4]?.params).toEqual([INVITATION_ROW.tenant_id, INVITATION_ROW.email]);
    expect(pool.calls[5]?.params).toEqual([
      INVITATION_ROW.tenant_id,
      INVITATION_ROW.email,
      "member",
      INVITATION_ROW.invited_by_user_id,
      TOKEN_HASH,
      INVITATION_ROW.expires_at,
    ]);
    expect(pool.released).toBe(true);
  });

  it("throws when the INSERT returns no row", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => ({ rows: sql.includes("FOR SHARE") ? [{ id: "inviter" }] : [] }));
    const repo = new PgInvitationRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: INVITATION_ROW.tenant_id,
        email: INVITATION_ROW.email,
        role: "member",
        invitedByUserId: INVITATION_ROW.invited_by_user_id,
        tokenHash: TOKEN_HASH,
        expiresAt: INVITATION_ROW.expires_at,
      }),
    ).rejects.toThrow("accounts.invitation insert returned no row");
  });
});

describe("PgInvitationRepository sender standing", () => {
  it("refuses an insert from someone who is no longer an active admin, writing nothing", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgInvitationRepository(resolutionClient, pool);

    await expect(
      repo.insert({
        tenantId: INVITATION_ROW.tenant_id,
        email: INVITATION_ROW.email,
        role: "member",
        invitedByUserId: INVITATION_ROW.invited_by_user_id,
        tokenHash: TOKEN_HASH,
        expiresAt: INVITATION_ROW.expires_at,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(pool.calls.some((c) => /^\s*(UPDATE|INSERT)/.test(c.sql))).toBe(false);
    expect(pool.calls.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("claims nothing when the newest invitation's sender is no longer an active admin", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgInvitationRepository(resolutionClient, pool);

    await expect(
      repo.accept({ tenantId: INVITATION_ROW.tenant_id, id: INVITATION_ROW.id, email: INVITATION_ROW.email }, "h"),
    ).resolves.toBeNull();

    expect(pool.calls.some((c) => /^\s*(UPDATE|INSERT)/.test(c.sql))).toBe(false);
  });
});

describe("PgInvitationRepository.findById", () => {
  it("scopes the lookup to both tenant and id", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgInvitationRepository(resolutionClient, pool);

    await expect(repo.findById(INVITATION_ROW.tenant_id, "unknown-id")).resolves.toBeNull();

    const selectCall = pool.calls.find((c) => c.sql.includes("SELECT * FROM accounts.invitation"));
    expect(selectCall?.params).toEqual([INVITATION_ROW.tenant_id, "unknown-id"]);
  });
});

describe("PgInvitationRepository.updateStatus", () => {
  it("updates status scoped to tenant and id", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool(() => ({ rows: [] }));
    const repo = new PgInvitationRepository(resolutionClient, pool);

    await repo.updateStatus(INVITATION_ROW.tenant_id, INVITATION_ROW.id, "revoked");

    const updateCall = pool.calls.find((c) => c.sql.trim().startsWith("UPDATE accounts.invitation"));
    expect(updateCall?.params).toEqual(["revoked", INVITATION_ROW.tenant_id, INVITATION_ROW.id]);
    expect(updateCall?.sql).toContain("status = 'pending'");
  });
});

describe("PgInvitationRepository.provisionSsoUser", () => {
  const TENANT = INVITATION_ROW.tenant_id;
  const USER_ROW = { id: "u1", tenant_id: TENANT, email: INVITATION_ROW.email, password_hash: null, role: "admin", status: "active", created_at: "2026-01-01T00:00:00.000Z" };

  it("claims the newest invitation and inserts the user with its role in one transaction", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("FOR SHARE")) return { rows: [{ id: "sender" }] };
      if (sql.includes("RETURNING id, role")) return { rows: [{ id: INVITATION_ROW.id, role: "admin" }] };
      if (sql.includes("INSERT INTO accounts.user")) return { rows: [USER_ROW] };
      return { rows: [] };
    });

    const user = await new PgInvitationRepository(resolutionClient, pool).provisionSsoUser(TENANT, INVITATION_ROW.email);

    expect(user.role).toBe("admin");
    const insert = pool.calls.find((c) => c.sql.includes("INSERT INTO accounts.user"));
    expect(insert?.params).toEqual([TENANT, INVITATION_ROW.email, null, "admin"]);
    expect(pool.calls.at(-1)?.sql).toBe("COMMIT");
  });

  it("inserts a member when nothing is claimable", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => (sql.includes("INSERT INTO accounts.user") ? { rows: [{ ...USER_ROW, role: "member" }] } : { rows: [] }));

    await new PgInvitationRepository(resolutionClient, pool).provisionSsoUser(TENANT, INVITATION_ROW.email);

    expect(pool.calls.find((c) => c.sql.includes("INSERT INTO accounts.user"))?.params).toEqual([TENANT, INVITATION_ROW.email, null, "member"]);
    expect(pool.calls.some((c) => /^\s*UPDATE/.test(c.sql))).toBe(false);
  });

  it("rolls back the claim and throws EmailAlreadyInUseError on a unique violation", async () => {
    const { client: resolutionClient } = fakeResolutionClient([]);
    const pool = fakePool((sql) => {
      if (sql.includes("FOR SHARE")) return { rows: [{ id: "sender" }] };
      if (sql.includes("RETURNING id, role")) return { rows: [{ id: INVITATION_ROW.id, role: "admin" }] };
      if (sql.includes("INSERT INTO accounts.user")) throw Object.assign(new Error("duplicate"), { code: "23505" });
      return { rows: [] };
    });

    await expect(new PgInvitationRepository(resolutionClient, pool).provisionSsoUser(TENANT, INVITATION_ROW.email)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
    expect(pool.calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(pool.calls.some((c) => c.sql === "COMMIT")).toBe(false);
  });
});

// Unit tests for PgInviteLinkRepository against faked pg ports (rule-testing
// rule 4): the query sequence, lock order and refusals. The real locking and
// RLS behaviour is proven in pg-invite-link-repository.integration.test.ts.

import { describe, expect, it } from "vitest";

import { EmailAlreadyInUseError, ForbiddenError } from "../../domain/errors.js";
import { PgInviteLinkRepository } from "./pg-invite-link-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TENANT = "22222222-2222-2222-2222-222222222222";
const ADMIN = "11111111-1111-1111-1111-111111111111";
const HASH = Buffer.from("hash");

const LINK_ROW = {
  tenant_id: TENANT,
  allowed_email_domain: "acme.test",
  created_by_user_id: ADMIN,
  expires_at: new Date("2026-08-03T00:00:00.000Z"),
  created_at: "2026-07-27T00:00:00.000Z",
};

const USER_ROW = {
  id: "33333333-3333-3333-3333-333333333333",
  tenant_id: TENANT,
  email: "ann@acme.test",
  password_hash: "h",
  role: "member",
  status: "active",
  created_at: "2026-07-27T00:00:00.000Z",
  updated_at: "2026-07-27T00:00:00.000Z",
};

function fakePool(handler: (sql: string) => { rows: unknown[] }): PgPool & { calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client: PgPoolClient = {
    query: async <T = unknown>(sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return handler(sql) as { rows: T[] };
    },
    release: () => undefined,
  };
  return { calls, connect: async () => client } as unknown as PgPool & { calls: Array<{ sql: string; params?: unknown[] }> };
}

const noResolution: PgClient = { query: async () => ({ rows: [] }) } as unknown as PgClient;

const sqlOf = (pool: { calls: Array<{ sql: string }> }) => pool.calls.map((c) => c.sql.trim().split("\n")[0]!.slice(0, 60));

describe("PgInviteLinkRepository.upsert", () => {
  const input = { tenantId: TENANT, allowedEmailDomain: "acme.test", createdByUserId: ADMIN, tokenHash: HASH, expiresAt: "2026-08-03T00:00:00.000Z" };

  it("locks the creator, then upserts the tenant's row and maps it", async () => {
    const pool = fakePool((sql) => ({ rows: sql.includes("FOR SHARE") ? [{ id: ADMIN }] : [LINK_ROW] }));

    const link = await new PgInviteLinkRepository(noResolution, pool).upsert(input);

    expect(link).toEqual({
      tenantId: TENANT,
      allowedEmailDomain: "acme.test",
      createdByUserId: ADMIN,
      expiresAt: "2026-08-03T00:00:00.000Z",
      createdAt: "2026-07-27T00:00:00.000Z",
    });
    const order = pool.calls.map((c) => (c.sql.includes("FOR SHARE") ? "lock" : c.sql.includes("INSERT INTO accounts.invite_link") ? "upsert" : "other"));
    expect(order.filter((o) => o !== "other")).toEqual(["lock", "upsert"]);
    expect(pool.calls.find((c) => c.sql.includes("INSERT INTO accounts.invite_link"))?.sql).toContain("ON CONFLICT (tenant_id) DO UPDATE");
  });

  it("throws ForbiddenError and writes nothing when the creator is no longer an active admin", async () => {
    const pool = fakePool(() => ({ rows: [] }));

    await expect(new PgInviteLinkRepository(noResolution, pool).upsert(input)).rejects.toBeInstanceOf(ForbiddenError);
    expect(pool.calls.some((c) => c.sql.includes("INSERT INTO accounts.invite_link"))).toBe(false);
  });
});

describe("PgInviteLinkRepository.findByTokenHash", () => {
  it("maps the resolution row, including the creator's standing", async () => {
    const client = { query: async () => ({ rows: [{ ...LINK_ROW, creator_active_admin: false }] }) } as unknown as PgClient;

    const link = await new PgInviteLinkRepository(client, fakePool(() => ({ rows: [] }))).findByTokenHash(HASH);

    expect(link).toMatchObject({ tenantId: TENANT, creatorActiveAdmin: false });
  });

  it("is null for an unknown hash", async () => {
    expect(await new PgInviteLinkRepository(noResolution, fakePool(() => ({ rows: [] }))).findByTokenHash(HASH)).toBeNull();
  });
});

describe("PgInviteLinkRepository.join", () => {
  const input = { tenantId: TENANT, tokenHash: HASH, email: "ann@acme.test", passwordHash: "h" };

  /** A pool that answers the three guard reads and the insert. */
  function joinPool(guards: { link?: boolean; creatorLocked?: boolean; linkLocked?: boolean }) {
    return fakePool((sql) => {
      if (sql.startsWith("SELECT created_by_user_id")) return { rows: guards.link === false ? [] : [{ created_by_user_id: ADMIN }] };
      if (sql.startsWith("SELECT id FROM accounts.user")) return { rows: guards.creatorLocked === false ? [] : [{ id: ADMIN }] };
      if (sql.includes("FROM accounts.invite_link") && sql.includes("FOR SHARE")) return { rows: guards.linkLocked === false ? [] : [{}] };
      if (sql.includes("INSERT INTO accounts.user")) return { rows: [USER_ROW] };
      return { rows: [] };
    });
  }

  it("locks the creator row before the link row, then inserts a member flagged as link-joined", async () => {
    const pool = joinPool({});

    const user = await new PgInviteLinkRepository(noResolution, pool).join(input);

    expect(user).toMatchObject({ id: USER_ROW.id, role: "member" });
    const kinds = pool.calls
      .map((c) => (c.sql.startsWith("SELECT id FROM accounts.user") ? "creator" : c.sql.includes("FROM accounts.invite_link") && c.sql.includes("FOR SHARE") ? "link" : c.sql.includes("INSERT INTO accounts.user") ? "insert" : ""))
      .filter(Boolean);
    expect(kinds).toEqual(["creator", "link", "insert"]);
    const insert = pool.calls.find((c) => c.sql.includes("INSERT INTO accounts.user"));
    expect(insert?.sql).toContain("'member'");
    expect(insert?.sql).toContain("joined_by_link");
    expect(insert?.params).toEqual([TENANT, "ann@acme.test", "h"]);
  });

  it.each([
    ["the link is gone", { link: false }],
    ["the creator is no longer an active admin", { creatorLocked: false }],
    ["the link was replaced or expired under the lock", { linkLocked: false }],
  ])("returns null and inserts nothing when %s", async (_name, guards) => {
    const pool = joinPool(guards);

    expect(await new PgInviteLinkRepository(noResolution, pool).join(input)).toBeNull();
    expect(pool.calls.some((c) => c.sql.includes("INSERT INTO accounts.user"))).toBe(false);
  });

  it("compares the presented token hash and the creator under the lock", async () => {
    const pool = joinPool({});

    await new PgInviteLinkRepository(noResolution, pool).join(input);

    const lock = pool.calls.find((c) => c.sql.includes("FROM accounts.invite_link") && c.sql.includes("FOR SHARE"));
    expect(lock?.params).toEqual([TENANT, HASH, ADMIN]);
  });

  it("translates a unique violation into EmailAlreadyInUseError", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) throw Object.assign(new Error("dup"), { code: "23505" });
      return { rows: sql.startsWith("SELECT created_by_user_id") ? [{ created_by_user_id: ADMIN }] : [{ id: ADMIN }] };
    });

    await expect(new PgInviteLinkRepository(noResolution, pool).join(input)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
  });
});

describe("PgInviteLinkRepository.delete", () => {
  it("deletes the tenant's row", async () => {
    const pool = fakePool(() => ({ rows: [] }));

    await new PgInviteLinkRepository(noResolution, pool).delete(TENANT);

    expect(sqlOf(pool).some((s) => s.startsWith("DELETE FROM accounts.invite_link"))).toBe(true);
  });
});

describe("PgInviteLinkRepository no-row guards and reads", () => {
  const upsertInput = { tenantId: TENANT, allowedEmailDomain: "acme.test", createdByUserId: ADMIN, tokenHash: HASH, expiresAt: "2026-08-03T00:00:00.000Z" };

  it("fails loudly when the upsert returns no row", async () => {
    const pool = fakePool((sql) => ({ rows: sql.includes("FOR SHARE") ? [{ id: ADMIN }] : [] }));

    await expect(new PgInviteLinkRepository(noResolution, pool).upsert(upsertInput)).rejects.toThrow(/upsert returned no row/);
  });

  it("fails loudly when the member insert returns no row", async () => {
    const pool = fakePool((sql) => {
      if (sql.includes("INSERT INTO accounts.user")) return { rows: [] };
      return { rows: sql.startsWith("SELECT created_by_user_id") ? [{ created_by_user_id: ADMIN }] : [{ id: ADMIN }] };
    });

    await expect(
      new PgInviteLinkRepository(noResolution, pool).join({ tenantId: TENANT, tokenHash: HASH, createdByUserId: ADMIN, email: "ann@acme.test", passwordHash: "h" } as never),
    ).rejects.toThrow(/returned no row/);
  });

  it("finds the tenant's link and maps it, or returns null", async () => {
    const found = await new PgInviteLinkRepository(noResolution, fakePool(() => ({ rows: [LINK_ROW] }))).findByTenantId(TENANT);
    const none = await new PgInviteLinkRepository(noResolution, fakePool(() => ({ rows: [] }))).findByTenantId(TENANT);

    expect(found?.tenantId).toBe(TENANT);
    expect(none).toBeNull();
  });
});

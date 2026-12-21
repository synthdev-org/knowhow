// Integration suite for the invite link (docs/plans/plan-first-run.md Phase 3;
// rule-testing rule 7 — real Postgres). Proves what a fake cannot: the lookup
// works with no tenant context and no table grant, FORCE RLS isolates tenants,
// one link per tenant, a revoke that has committed beats a racing join, a
// demote-then-promote leaves no link, and Q11's hand-over on first SSO link.
// Row mapping and query order are unit concerns (pg-invite-link-repository.test.ts).
//
// Applies the real tenancy and accounts migration files verbatim. Needs the
// dedicated test database (`just test-integration`).

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashOpaqueToken } from "../../domain/hash-token.js";
import { ForbiddenError } from "../../domain/errors.js";
import { PgInviteLinkRepository } from "./pg-invite-link-repository.js";
import { PgOidcIdentityRepository } from "./pg-oidc-identity-repository.js";
import { PgUserRepository } from "./pg-user-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_MIGRATIONS = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATIONS = path.join(CURRENT_DIR, "../../../../tenancy/src/adapters/postgres/migrations");

const RESOLUTION_ROLE = "invite_link_resolution_test_role";
const MANAGEMENT_ROLE = "invite_link_management_test_role";

const connection = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function applyAll(client: Client, dir: string): Promise<unknown> {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .reduce<Promise<unknown>>((chain, f) => chain.then(() => client.query(readFileSync(path.join(dir, f), "utf-8"))), Promise.resolve());
}

const FUTURE = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();

describe("invite link — real Postgres", () => {
  const client = new Client(connection);
  const pool = new Pool({ ...connection, max: 12 });
  const links = new PgInviteLinkRepository(pool, pool);
  const users = new PgUserRepository(pool, pool);

  let tenantA = "";
  let tenantB = "";
  let adminA = "";
  let adminA2 = "";
  let adminB = "";
  let counter = 0;

  async function newLink(tenantId: string, createdByUserId: string, token: string, domain: string | null = "acme.test") {
    return links.upsert({ tenantId, allowedEmailDomain: domain, createdByUserId, tokenHash: hashOpaqueToken(token), expiresAt: FUTURE });
  }

  function join(token: string, email = `joiner${++counter}@acme.test`) {
    return links.join({ tenantId: tenantA, tokenHash: hashOpaqueToken(token), email, passwordHash: "hash" });
  }

  async function seedAdmin(tenantId: string, email: string): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, $2, 'h', 'admin') RETURNING id",
      [tenantId, email],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await applyAll(client, TENANCY_MIGRATIONS);
    await applyAll(client, ACCOUNTS_MIGRATIONS);

    tenantA = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('a', 'A') RETURNING id")).rows[0]!.id;
    tenantB = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('b', 'B') RETURNING id")).rows[0]!.id;
    adminA = await seedAdmin(tenantA, "admin-a@acme.test");
    adminA2 = await seedAdmin(tenantA, "admin-a2@acme.test");
    adminB = await seedAdmin(tenantB, "admin-b@other.test");

    await client.query(`CREATE ROLE ${RESOLUTION_ROLE} NOLOGIN; CREATE ROLE ${MANAGEMENT_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA accounts TO ${RESOLUTION_ROLE}, ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT EXECUTE ON FUNCTION accounts.resolve_invite_link_by_token(BYTEA) TO ${RESOLUTION_ROLE};`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON accounts.invite_link TO ${MANAGEMENT_ROLE};`);
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE}; DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.end();
    await pool.end();
  });

  it("resolves a link by token hash with no tenant context and no table grant", async () => {
    await newLink(tenantA, adminA, "resolve-me");
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
      const { rows } = await client.query("SELECT * FROM accounts.resolve_invite_link_by_token($1)", [hashOpaqueToken("resolve-me")]);
      expect(rows).toEqual([expect.objectContaining({ tenant_id: tenantA, allowed_email_domain: "acme.test", creator_active_admin: true })]);
      await expect(client.query("SELECT * FROM accounts.invite_link")).rejects.toThrow();
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("reports an unknown hash as no row", async () => {
    expect(await links.findByTokenHash(hashOpaqueToken("never-issued"))).toBeNull();
  });

  it("FORCE RLS hides a tenant's link from another tenant's context", async () => {
    await newLink(tenantA, adminA, "rls-a");
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
      expect((await client.query("SELECT * FROM accounts.invite_link")).rows).toEqual([]);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
      expect((await client.query("SELECT * FROM accounts.invite_link")).rows).toHaveLength(1);
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("keeps one link per tenant: a replace stops the old token and leaves one row", async () => {
    await newLink(tenantA, adminA, "old-token");
    await newLink(tenantA, adminA2, "new-token", "acme.test");

    expect(await links.findByTokenHash(hashOpaqueToken("old-token"))).toBeNull();
    expect(await links.findByTokenHash(hashOpaqueToken("new-token"))).toMatchObject({ tenantId: tenantA, createdByUserId: adminA2 });
    const { rows } = await client.query("SELECT 1 FROM accounts.invite_link WHERE tenant_id = $1", [tenantA]);
    expect(rows).toHaveLength(1);
    expect(await join("old-token")).toBeNull();
  });

  it("refuses to create a link for a creator who is not an active admin", async () => {
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, 'plain@acme.test', 'h', 'member') RETURNING id",
      [tenantA],
    );

    await expect(newLink(tenantA, rows[0]!.id, "member-link")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("joins as a member flagged joined_by_link, twice from the same link", async () => {
    await newLink(tenantA, adminA, "shared");

    const first = await join("shared");
    const second = await join("shared");

    expect([first?.role, second?.role]).toEqual(["member", "member"]);
    const { rows } = await client.query("SELECT joined_by_link FROM accounts.user WHERE id = $1", [first!.id]);
    expect(rows[0]).toEqual({ joined_by_link: true });
  });

  it("refuses a join once SSO has been switched on for the tenant", async () => {
    await newLink(tenantA, adminA, "sso-flip");
    await client.query(
      "INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain, status) VALUES ($1, 'https://idp.acme.test', 'cid', $2, 'acme.test', 'active')",
      [tenantA, Buffer.from("x")],
    );

    expect(await join("sso-flip")).toBeNull();
    await client.query("DELETE FROM accounts.oidc_config WHERE tenant_id = $1", [tenantA]);
  });

  it("refuses a join once the link has expired", async () => {
    await links.upsert({ tenantId: tenantA, allowedEmailDomain: "acme.test", createdByUserId: adminA, tokenHash: hashOpaqueToken("stale"), expiresAt: new Date(Date.now() - 1000).toISOString() });

    expect(await join("stale")).toBeNull();
  });

  it("a revoke that is still committing beats a racing join", async () => {
    await newLink(tenantA, adminA, "race-revoke");
    const revoker = await pool.connect();
    await revoker.query("BEGIN");
    await revoker.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    await revoker.query("DELETE FROM accounts.invite_link WHERE tenant_id = $1", [tenantA]);

    const racing = join("race-revoke");
    await waitUntilBlocked();
    await revoker.query("COMMIT");
    revoker.release();

    expect(await racing).toBeNull();
  });

  it("a replace that is still committing beats a racing join with the old token", async () => {
    await newLink(tenantA, adminA, "race-old");
    const replacer = await pool.connect();
    await replacer.query("BEGIN");
    await replacer.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
    await replacer.query("UPDATE accounts.invite_link SET token_hash = $2 WHERE tenant_id = $1", [tenantA, hashOpaqueToken("race-new")]);

    const racing = join("race-old");
    await waitUntilBlocked();
    await replacer.query("COMMIT");
    replacer.release();

    expect(await racing).toBeNull();
  });

  /** Polls until some backend waits on a row lock (rule-testing rule 6: no fixed sleeps). */
  async function waitUntilBlocked(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { rows } = await client.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()");
      if (rows.length > 0) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("the racing join never blocked on the link lock");
  }

  it("demoting the creator deletes the link, and promoting them again does not bring it back", async () => {
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, 'temp-admin@acme.test', 'h', 'admin') RETURNING id",
      [tenantA],
    );
    const temp = rows[0]!.id;
    await newLink(tenantA, temp, "temp-link");

    await users.updateRole(tenantA, temp, "member");
    expect(await links.findByTokenHash(hashOpaqueToken("temp-link"))).toBeNull();

    await users.updateRole(tenantA, temp, "admin");
    expect(await links.findByTokenHash(hashOpaqueToken("temp-link"))).toBeNull();
    expect(await links.findByTenantId(tenantA)).toBeNull();
  });

  it("suspending the creator deletes the link, and another admin's link is untouched", async () => {
    await newLink(tenantB, adminB, "b-link", "other.test");
    await newLink(tenantA, adminA2, "a2-link");

    await users.updateStatus(tenantA, adminA2, "suspended");

    expect(await links.findByTokenHash(hashOpaqueToken("a2-link"))).toBeNull();
    expect(await links.findByTokenHash(hashOpaqueToken("b-link"))).not.toBeNull();
    await users.updateStatus(tenantA, adminA2, "active");
  });

  describe("Q11: the first SSO link of a link-joined account", () => {
    const identities = new PgOidcIdentityRepository(pool, pool);

    async function seedSession(userId: string, tenantId: string, hash: string): Promise<void> {
      await client.query("INSERT INTO accounts.session (user_id, tenant_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [
        userId,
        tenantId,
        hashOpaqueToken(hash),
      ]);
    }

    it("clears the password, revokes the sessions and clears the flag", async () => {
      await newLink(tenantA, adminA, "q11");
      const joiner = (await join("q11", "ceo@acme.test"))!;
      await seedSession(joiner.id, tenantA, "q11-session");

      const identity = await identities.linkUser(tenantA, joiner.id, "https://idp.acme.test", "sub-ceo");

      expect(identity).not.toBeNull();
      const user = (await client.query("SELECT password_hash, joined_by_link FROM accounts.user WHERE id = $1", [joiner.id])).rows[0];
      expect(user).toEqual({ password_hash: null, joined_by_link: false });
      const session = (await client.query("SELECT revoked_at FROM accounts.session WHERE user_id = $1", [joiner.id])).rows[0];
      expect(session.revoked_at).not.toBeNull();
    });

    it("leaves a normal account's password and sessions alone", async () => {
      await seedSession(adminA, tenantA, "admin-session");

      await identities.linkUser(tenantA, adminA, "https://idp.acme.test", "sub-admin");

      expect((await client.query("SELECT password_hash FROM accounts.user WHERE id = $1", [adminA])).rows[0]).toEqual({ password_hash: "h" });
      expect((await client.query("SELECT revoked_at FROM accounts.session WHERE user_id = $1", [adminA])).rows[0].revoked_at).toBeNull();
    });

    it("keeps the password when the link fails on a duplicate subject", async () => {
      await newLink(tenantA, adminA, "q11-dup");
      const joiner = (await join("q11-dup", "dup@acme.test"))!;

      expect(await identities.linkUser(tenantA, joiner.id, "https://idp.acme.test", "sub-ceo")).toBeNull();

      expect((await client.query("SELECT password_hash, joined_by_link FROM accounts.user WHERE id = $1", [joiner.id])).rows[0]).toEqual({
        password_hash: "hash",
        joined_by_link: true,
      });
    });
  });
});

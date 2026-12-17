// The one per-adapter integration suite for accounts/ (docs/rules/rule-testing.md
// rule 7; spec-accounts.md "Testing implications"). Real dependency only —
// connects to the actual compose Postgres container, never a mock, and
// applies accounts/'s OWN real migration file verbatim (not a hand-copied
// duplicate) so this suite proves the artifact that actually ships, not a
// parallel description of it. Mirrors
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts's
// exact structure, generalized from two tables/functions to four.
//
// Proves the two properties spec-accounts.md calls out explicitly:
//   (a) each of the four SECURITY DEFINER resolution functions
//       (resolve_user_by_email, resolve_invitation_by_token,
//       resolve_session_by_token, resolve_password_reset_by_token) works
//       with app.tenant_id UNSET — resolution happens before any tenant
//       context exists (the bootstrapping property) — AND the resolution
//       role has no direct SELECT on any of the four base tables.
//   (b) base-table FORCE RLS blocks the MANAGEMENT path from reading
//       another tenant's rows on EACH of the four tables, and a missing
//       SET LOCAL on a reused connection fails closed (never returns
//       another tenant's rows) — reusing tenancy's exact
//       tenant_isolation/FORCE-RLS template.
//
// Row-mapping itself is a pure unit concern (see the sibling
// pg-*-repository.test.ts files), not re-tested here — this suite only
// proves the SQL-side wiring.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AcceptInvitation } from "../../app/accept-invitation.js";
import { EmailAlreadyInUseError, ForbiddenError, LastAdminError } from "../../domain/errors.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import { PgInvitationRepository } from "./pg-invitation-repository.js";
import { PgOidcIdentityRepository } from "./pg-oidc-identity-repository.js";
import { PgSessionStore } from "./pg-session-store.js";
import { PgUserRepository } from "./pg-user-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(CURRENT_DIR, "migrations");
// tenancy/'s own real migration — read verbatim (see identity's own
// equivalent comment) rather than hand-rolled, so this suite's fixture is
// never a second, divergent definition of a table it doesn't own.
const TENANCY_MIGRATION_PATH = path.join(
  CURRENT_DIR,
  "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql",
);

const RESOLUTION_ROLE = "accounts_resolution_test_role";
const MANAGEMENT_ROLE = "accounts_management_test_role";

describe("accounts/adapters/postgres — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  let userA: string;
  let userB: string;

  const invitationTokenHashA = Buffer.from("integration-test-invitation-token-a");
  const invitationTokenHashB = Buffer.from("integration-test-invitation-token-b");

  const sessionTokenHashA = Buffer.from("integration-test-session-token-a");
  const sessionTokenHashB = Buffer.from("integration-test-session-token-b");

  const resetTokenHashA = Buffer.from("integration-test-reset-token-a");
  const resetTokenHashB = Buffer.from("integration-test-reset-token-b");

  beforeAll(async () => {
    await client.connect();

    // accounts/ owns exactly this schema (architecture rule 11) — drop only
    // its own schema for idempotency across repeated local runs.
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE;");

    // Fixture stand-in for tenancy.tenant's FK target — additive only,
    // applied from tenancy/'s OWN real migration file (read verbatim), and
    // gated on the table not already existing (same no-op-when-another-
    // suite-already-created-it discipline identity's own suite documents).
    const { rows: tenancyTenantRows } = await client.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query(
      "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Accounts Test Tenant A'), ($3, $4, 'Accounts Test Tenant B');",
      [tenantA, `accounts-test-tenant-a-${tenantA}`, tenantB, `accounts-test-tenant-b-${tenantB}`],
    );

    // The exact production artifacts — every accounts/ migration read and
    // applied verbatim in filename order (the same *.sql-sorted discovery
    // apps/server's migration runner uses), not hand-copied, so this suite
    // catches real drift in the shipped files.
    for (const filename of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      await client.query(readFileSync(path.join(MIGRATIONS_DIR, filename), "utf-8"));
    }

    // Fixture rows, seeded over the (RLS-bypassing) superuser connection —
    // deterministic fixture data, not itself exercising a policy (same
    // convention as identity's/tenancy's own suites). One user per tenant
    // first, since invitation/session/password_reset all FK into
    // accounts.user.
    const { rows: userRows } = await client.query<{ id: string }>(
      `INSERT INTO accounts.user (tenant_id, email, password_hash, role, status)
       VALUES ($1, $2, 'argon2id$fixture', 'admin', 'active'),
              ($3, $4, 'argon2id$fixture', 'admin', 'active')
       RETURNING id;`,
      [tenantA, `admin-a-${tenantA}@acme.test`, tenantB, `admin-b-${tenantB}@acme.test`],
    );
    userA = userRows[0]!.id;
    userB = userRows[1]!.id;

    await client.query(
      `INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, expires_at)
       VALUES ($1, 'invitee-a@acme.test', 'member', $2, $3, now() + interval '1 day'),
              ($4, 'invitee-b@acme.test', 'member', $5, $6, now() + interval '1 day');`,
      [tenantA, userA, invitationTokenHashA, tenantB, userB, invitationTokenHashB],
    );

    await client.query(
      `INSERT INTO accounts.session (user_id, tenant_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day'),
              ($4, $5, $6, now() + interval '1 day');`,
      [userA, tenantA, sessionTokenHashA, userB, tenantB, sessionTokenHashB],
    );

    await client.query(
      `INSERT INTO accounts.password_reset (tenant_id, user_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day'),
              ($4, $5, $6, now() + interval '1 day');`,
      [tenantA, userA, resetTokenHashA, tenantB, userB, resetTokenHashB],
    );

    // Two disposable, NOLOGIN roles mirroring the two access paths
    // spec-accounts.md fixes: a resolution role with EXECUTE-only (no direct
    // SELECT), and a management role with ordinary SELECT/INSERT/UPDATE
    // subject to RLS.
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`CREATE ROLE ${RESOLUTION_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA accounts TO ${RESOLUTION_ROLE};`);
    await client.query(
      `GRANT EXECUTE ON FUNCTION accounts.resolve_user_by_email(accounts.citext) TO ${RESOLUTION_ROLE};`,
    );
    await client.query(
      `GRANT EXECUTE ON FUNCTION accounts.resolve_invitation_by_token(BYTEA) TO ${RESOLUTION_ROLE};`,
    );
    await client.query(
      `GRANT EXECUTE ON FUNCTION accounts.resolve_session_by_token(BYTEA) TO ${RESOLUTION_ROLE};`,
    );
    await client.query(
      `GRANT EXECUTE ON FUNCTION accounts.resolve_password_reset_by_token(BYTEA) TO ${RESOLUTION_ROLE};`,
    );
    // Deliberately NO SELECT grant on any of the four base tables for this
    // role — it must be able to neither enumerate any store nor read a row
    // it doesn't already hold the exact email/token for.

    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.query(`CREATE ROLE ${MANAGEMENT_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA accounts TO ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON accounts.user TO ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON accounts.invitation TO ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON accounts.session TO ${MANAGEMENT_ROLE};`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE ON accounts.password_reset TO ${MANAGEMENT_ROLE};`,
    );
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    // Clean up only the fixture rows this suite added to tenancy.tenant — it
    // is not tenancy/'s data owner, so it never drops that schema/table.
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await client.end();
  });

  describe("resolution path — works with app.tenant_id unset (bootstrapping property)", () => {
    it("resolves a user by email through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here — resolution must not
        // presuppose one.

        const { rows } = await client.query<{ id: string; tenant_id: string }>(
          "SELECT * FROM accounts.resolve_user_by_email($1);",
          [`admin-a-${tenantA}@acme.test`],
        );

        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe(userA);
        expect(rows[0]?.tenant_id).toBe(tenantA);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("resolves an invitation by token through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query<{ tenant_id: string; email: string }>(
          "SELECT * FROM accounts.resolve_invitation_by_token($1);",
          [invitationTokenHashA],
        );

        expect(rows).toEqual([expect.objectContaining({ tenant_id: tenantA, email: "invitee-a@acme.test" })]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("resolves a session by token through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query<{ tenant_id: string; user_id: string }>(
          "SELECT * FROM accounts.resolve_session_by_token($1);",
          [sessionTokenHashA],
        );

        expect(rows).toEqual([expect.objectContaining({ tenant_id: tenantA, user_id: userA })]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("resolves a password reset by token through the SECURITY DEFINER function with no tenant context set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const { rows } = await client.query<{ tenant_id: string; user_id: string }>(
          "SELECT * FROM accounts.resolve_password_reset_by_token($1);",
          [resetTokenHashA],
        );

        expect(rows).toEqual([expect.objectContaining({ tenant_id: tenantA, user_id: userA })]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns no row for an unknown email/token, never another tenant's row", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        const byEmail = await client.query(
          "SELECT * FROM accounts.resolve_user_by_email($1);",
          ["nobody@acme.test"],
        );
        expect(byEmail.rows).toEqual([]);

        const byInvitationToken = await client.query(
          "SELECT * FROM accounts.resolve_invitation_by_token($1);",
          [Buffer.from("never-issued-invitation-token")],
        );
        expect(byInvitationToken.rows).toEqual([]);

        const bySessionToken = await client.query(
          "SELECT * FROM accounts.resolve_session_by_token($1);",
          [Buffer.from("never-issued-session-token")],
        );
        expect(bySessionToken.rows).toEqual([]);

        const byResetToken = await client.query(
          "SELECT * FROM accounts.resolve_password_reset_by_token($1);",
          [Buffer.from("never-issued-reset-token")],
        );
        expect(byResetToken.rows).toEqual([]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("denies the resolution role direct SELECT on every one of the four base tables (no enumeration path)", async () => {
      const tables = ["accounts.user", "accounts.invitation", "accounts.session", "accounts.password_reset"];

      await client.query("BEGIN");
      try {
        for (const table of tables) {
          const { rows } = await client.query<{ has_privilege: boolean }>(
            "SELECT has_table_privilege($1, $2, 'SELECT') AS has_privilege;",
            [RESOLUTION_ROLE, table],
          );
          expect(rows[0]?.has_privilege).toBe(false);
        }

        // Same ordering-artifact note as identity's own suite: set a valid
        // app.tenant_id first so the tenant_isolation policy's predicate
        // doesn't itself raise before the executor's ACL check — the
        // property under test is the missing SELECT grant, independent of
        // any RLS predicate outcome (proven separately above via
        // has_table_privilege).
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
        await client.query(`SET LOCAL ROLE ${RESOLUTION_ROLE};`);

        // Each denied SELECT aborts the current transaction (Postgres's
        // standard behavior for any statement-level error), which would
        // make every subsequent iteration's query fail with "current
        // transaction is aborted" instead of exercising the real
        // permission check. A SAVEPOINT per iteration isolates each denial
        // so the loop can assert all four tables independently within the
        // one outer transaction (needed to keep the SET LOCAL ROLE above in
        // effect across all four checks).
        for (const table of tables) {
          await client.query("SAVEPOINT permission_check");
          await expect(client.query(`SELECT * FROM ${table};`)).rejects.toThrow(/permission denied/);
          await client.query("ROLLBACK TO SAVEPOINT permission_check");
        }
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  describe("management path — base-table FORCE RLS blocks cross-tenant reads on all four tables", () => {
    it("returns only the scoped tenant's row on accounts.user", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ id: string }>("SELECT id FROM accounts.user;");

        expect(rows).toEqual([{ id: userA }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns only the scoped tenant's row on accounts.invitation", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ email: string }>("SELECT email FROM accounts.invitation;");

        expect(rows).toEqual([{ email: "invitee-a@acme.test" }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns only the scoped tenant's row on accounts.session", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ user_id: string }>("SELECT user_id FROM accounts.session;");

        expect(rows).toEqual([{ user_id: userA }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("returns only the scoped tenant's row on accounts.password_reset", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ user_id: string }>(
          "SELECT user_id FROM accounts.password_reset;",
        );

        expect(rows).toEqual([{ user_id: userA }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

        const { rows } = await client.query<{ id: string }>("SELECT id FROM accounts.user;");

        expect(rows).toEqual([{ id: userB }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      // Same physical connection as the previous tests — the reused-pooled-
      // connection hazard identity's/tenancy's own suites document: a
      // transaction that forgets to scope itself must not inherit the
      // prior tenant's scope.
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${MANAGEMENT_ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(client.query("SELECT id FROM accounts.user;")).rejects.toThrow(
          /invalid input syntax for type uuid/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  describe("one pending invitation per email and tenant", () => {
    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const invitations = new PgInvitationRepository(pool, pool);
    afterAll(() => pool.end());

    const input = (email: string, role: "admin" | "member" = "member", tenantId = tenantA) => ({
      tenantId,
      email,
      role,
      invitedByUserId: tenantId === tenantA ? userA : userB,
      tokenHash: Buffer.from(randomUUID()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const statuses = async (email: string, tenantId = tenantA) =>
      (
        await client.query<{ status: string }>(
          "SELECT status FROM accounts.invitation WHERE tenant_id = $1 AND lower(email::text) = lower($2) ORDER BY created_at",
          [tenantId, email],
        )
      ).rows.map((r) => r.status);
    /** A row as written before inviting cancelled the earlier ones. */
    const legacy = async (email: string, role: string, ageSeconds: number) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', now() - make_interval(secs => $6)) RETURNING id`,
          [tenantA, email, role, userA, Buffer.from(randomUUID()), ageSeconds],
        )
      ).rows[0]!.id;

    it("revokes the earlier invitation on re-invite, ignoring case, in that tenant only", async () => {
      await invitations.insert(input("again@acme.test", "admin"));
      await invitations.insert(input("again@acme.test", "admin", tenantB));
      await invitations.insert(input("Again@ACME.test"));

      expect(await statuses("again@acme.test")).toEqual(["revoked", "pending"]);
      expect(await statuses("again@acme.test", tenantB)).toEqual(["pending"]);
    });

    it("leaves exactly one pending after concurrent invites", async () => {
      await Promise.all(Array.from({ length: 8 }, () => invitations.insert(input("race@acme.test"))));

      // ...and it is the newest one, the only one that can be claimed.
      expect(await statuses("race@acme.test")).toEqual([...Array(7).fill("revoked"), "pending"]);
    });

    it("revokes the older duplicate along with the revoked one", async () => {
      await legacy("dup-revoke@acme.test", "admin", 60);
      const newer = await legacy("Dup-Revoke@acme.test", "member", 0);

      await invitations.updateStatus(tenantA, newer, "revoked");

      expect(await statuses("dup-revoke@acme.test")).toEqual(["revoked", "revoked"]);
    });

    it("revokes the older duplicate when SSO provisioning claims the newest", async () => {
      await legacy("dup-claim@acme.test", "admin", 60);
      await legacy("dup-claim@acme.test", "member", 0);

      const { user } = await new PgOidcIdentityRepository(pool, pool).provisionUser(
        { tenantId: tenantA, email: "dup-claim@acme.test", passwordHash: null, role: "member" },
        "https://idp.acme.test",
        randomUUID(),
      );

      expect(user.role).toBe("member");
      expect(await statuses("dup-claim@acme.test")).toEqual(["revoked", "accepted"]);
    });
  });

  describe("password accept claims the invitation atomically", () => {
    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const invitations = new PgInvitationRepository(pool, pool);
    afterAll(() => pool.end());

    async function invite(email: string, expiresInMs = 3_600_000) {
      const token = randomUUID();
      const invitation = await invitations.insert({
        tenantId: tenantA,
        email,
        role: "admin",
        invitedByUserId: userA,
        tokenHash: hashOpaqueToken(token),
        expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      });
      return { token, invitation };
    }
    const accept = (token: string, duringHash: () => Promise<unknown> = async () => {}) =>
      new AcceptInvitation({
        invitationRepository: invitations,
        sessionStore: new PgSessionStore(pool, pool),
        passwordHasher: { hash: async () => (await duringHash(), "h"), verify: async () => true },
        secureTokenGenerator: { next: () => randomUUID() },
        clock: { now: () => new Date() },
        sessionTtlMs: 3_600_000,
      }).execute({ token, password: "correct-horse" });
    const users = async (email: string) =>
      (await client.query("SELECT role FROM accounts.user WHERE email::text = $1", [email])).rows;

    it("creates no user when the invitation is revoked while the password is being hashed", async () => {
      const { token, invitation } = await invite("revoked-midway@acme.test");

      const result = await accept(token, () => invitations.updateStatus(tenantA, invitation.id, "revoked"));

      expect(result.ok).toBe(false);
      expect(await users("revoked-midway@acme.test")).toEqual([]);
    });

    it("creates exactly one user for two concurrent accepts of one token", async () => {
      const { token } = await invite("twice@acme.test");

      const results = await Promise.all([accept(token), accept(token)]);

      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await users("twice@acme.test")).toEqual([{ role: "admin" }]);
    });

    it("claims nothing once the invitation has expired", async () => {
      const { invitation } = await invite("late@acme.test", -1000);

      await expect(invitations.accept(invitation, "h")).resolves.toBeNull();
    });

    it("never claims an older invitation left pending behind a revoked newer one", async () => {
      const { token } = await invite("stale@acme.test");
      await client.query(
        `INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, status, expires_at)
         VALUES ($1, 'Stale@acme.test', 'member', $2, $3, 'revoked', now() + interval '1 day')`,
        [tenantA, userA, Buffer.from(randomUUID())],
      );

      expect((await accept(token)).ok).toBe(false);
      expect(await users("stale@acme.test")).toEqual([]);
    });

    it("leaves the invitation pending when the email is already in use", async () => {
      const email = `admin-b-${tenantB}@acme.test`;
      const { token, invitation } = await invite(email);

      await expect(accept(token)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
      await expect(invitations.findById(tenantA, invitation.id)).resolves.toMatchObject({ status: "pending" });
    });
  });

  describe("invitations die with their sender's admin role", () => {
    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const invitations = new PgInvitationRepository(pool, pool);
    const users = new PgUserRepository(pool, pool);
    afterAll(() => pool.end());

    /** A second admin of tenant A (userA stays, so removing this one is allowed). */
    const sender = async () =>
      (await users.insert({ tenantId: tenantA, email: `sender-${randomUUID()}@acme.test`, passwordHash: "h", role: "admin" })).id;
    const input = (invitedByUserId: string, email = `invitee-${randomUUID()}@acme.test`) => ({
      tenantId: tenantA,
      email,
      role: "admin" as const,
      invitedByUserId,
      tokenHash: Buffer.from(randomUUID()),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const status = async (id: string) =>
      (await client.query<{ status: string }>("SELECT status FROM accounts.invitation WHERE id = $1", [id])).rows[0]?.status;
    /** Demotes behind the repository's back, as before invitations were revoked with the role. */
    const demoteOnly = (id: string) => client.query("UPDATE accounts.user SET role = 'member' WHERE id = $1", [id]);

    /** Runs `blocked` while `holder`'s open transaction holds what it needs, then commits it. */
    async function whileUncommitted<T>(holder: (tx: PoolClient) => Promise<unknown>, blocked: () => Promise<T>): Promise<T> {
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await holder(tx);
        const result = blocked();
        result.catch(() => {});
        await expect
          .poll(async () => (await client.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows.length)
          .toBeGreaterThan(0);
        await tx.query("COMMIT");
        return await result;
      } finally {
        tx.release();
      }
    }

    it.each([
      ["demoted", (id: string) => users.updateRole(tenantA, id, "member")],
      ["removed", (id: string) => users.updateStatus(tenantA, id, "suspended")],
    ])("revokes the pending invitations of a sender who is %s, and nobody else's", async (_name, reduce) => {
      const id = await sender();
      const theirs = await invitations.insert(input(id));
      const others = await invitations.insert(input(userA));

      await reduce(id);

      expect(await status(theirs.id)).toBe("revoked");
      expect(await status(others.id)).toBe("pending");
    });

    it("keeps them when an active admin is set to admin again", async () => {
      const id = await sender();
      const invitation = await invitations.insert(input(id));

      await users.updateRole(tenantA, id, "admin");

      expect(await status(invitation.id)).toBe("pending");
    });

    it("never honours an invitation left pending by an earlier demotion, by password or SSO", async () => {
      const id = await sender();
      const invitation = await invitations.insert(input(id));
      await demoteOnly(id);

      await expect(invitations.accept(invitation, "h")).resolves.toBeNull();
      const { user } = await new PgOidcIdentityRepository(pool, pool).provisionUser(
        { tenantId: tenantA, email: invitation.email, passwordHash: null, role: "member" },
        "https://idp.acme.test",
        randomUUID(),
      );

      expect(user.role).toBe("member");
      expect(await status(invitation.id)).toBe("pending");
    });

    it("revokes such a leftover when the sender is promoted again", async () => {
      const id = await sender();
      const invitation = await invitations.insert(input(id));
      await demoteOnly(id);

      await users.updateRole(tenantA, id, "admin");

      expect(await status(invitation.id)).toBe("revoked");
      await expect(invitations.accept(invitation, "h")).resolves.toBeNull();
    });

    it("makes an accept wait for an uncommitted demotion, then claim nothing", async () => {
      const id = await sender();
      const invitation = await invitations.insert(input(id));

      const user = await whileUncommitted(
        (tx) => tx.query("UPDATE accounts.user SET role = 'member' WHERE id = $1", [id]),
        () => invitations.accept(invitation, "h"),
      );

      expect(user).toBeNull();
    });

    it("makes an invite wait for an uncommitted demotion, then refuse", async () => {
      const id = await sender();
      const email = `late-invite-${randomUUID()}@acme.test`;

      await expect(
        whileUncommitted(
          (tx) => tx.query("UPDATE accounts.user SET role = 'member' WHERE id = $1", [id]),
          () => invitations.insert(input(id, email)),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect((await client.query("SELECT 1 FROM accounts.invitation WHERE email::text = $1", [email])).rows).toEqual([]);
    });

    it("leaves nothing pending, and never deadlocks, when re-invites race the demotion", async () => {
      for (let round = 0; round < 20; round++) {
        const id = await sender();
        const email = `race-${randomUUID()}@acme.test`;
        await invitations.insert(input(id, email));

        const results = await Promise.allSettled([
          invitations.insert(input(id, email)),
          users.updateRole(tenantA, id, "member"),
          invitations.insert(input(id, email)),
        ]);

        for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ForbiddenError);
        const { rows } = await client.query("SELECT 1 FROM accounts.invitation WHERE invited_by_user_id = $1 AND status = 'pending'", [id]);
        expect(rows).toEqual([]);
      }
    });
  });

  describe("last-admin invariant — atomic under concurrent admin-reducing writes", () => {
    // The check-then-act race this suite pins closed: two admin-reducing
    // writes racing each other must NOT both pass the "another active admin
    // remains" guard — PgUserRepository folds the guard into the same
    // transaction as the UPDATE, serialized on the tenant's active-admin
    // rows via SELECT ... FOR UPDATE, which only a REAL Postgres can prove
    // (rule-testing rule 7; the unit suite deliberately does not assert the
    // locking SQL).
    const tenantC = randomUUID();
    let pool: Pool;
    let repo: PgUserRepository;

    /** Fresh pair of active admins for tenant C — one pair per test so each
     *  race starts from the same two-admin state. */
    async function seedTwoAdmins(): Promise<[string, string]> {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO accounts.user (tenant_id, email, password_hash, role, status)
         VALUES ($1, $2, 'argon2id$fixture', 'admin', 'active'),
                ($1, $3, 'argon2id$fixture', 'admin', 'active')
         RETURNING id;`,
        [tenantC, `race-admin-1-${randomUUID()}@acme.test`, `race-admin-2-${randomUUID()}@acme.test`],
      );
      return [rows[0]!.id, rows[1]!.id];
    }

    async function countActiveAdmins(): Promise<number> {
      const { rows } = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM accounts.user WHERE tenant_id = $1 AND role = 'admin' AND status = 'active';",
        [tenantC],
      );
      return rows[0]!.n;
    }

    /** Suspend every remaining tenant-C admin fixture so the next test's
     *  seeded pair is the only active-admin state. */
    async function retireTenantCAdmins(): Promise<void> {
      await client.query(
        "UPDATE accounts.user SET status = 'suspended' WHERE tenant_id = $1;",
        [tenantC],
      );
    }

    beforeAll(async () => {
      await client.query(
        "INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Accounts Test Tenant C');",
        [tenantC, `accounts-test-tenant-c-${tenantC}`],
      );
      // A real Pool (not the shared single Client) — the whole point is two
      // transactions genuinely in flight on two connections.
      pool = new Pool({
        host: process.env.POSTGRES_HOST ?? "localhost",
        port: Number(process.env.POSTGRES_PORT ?? 5432),
        database: process.env.POSTGRES_DB,
        user: process.env.POSTGRES_USER,
        password: process.env.POSTGRES_PASSWORD,
        max: 4,
      });
      // The Pool serves both constructor slots (same shape the e2e suite
      // uses); the resolution slot is unused by these tests.
      repo = new PgUserRepository(pool, pool);
    });

    afterAll(async () => {
      await pool.end();
      // tenant C's accounts.user rows go with the outer afterAll's schema
      // drop; its tenancy.tenant fixture row must be removed AFTER that drop
      // (FK), which inner-before-outer afterAll ordering would violate — so
      // delete the user rows here first, then the tenant row.
      await client.query("DELETE FROM accounts.user WHERE tenant_id = $1;", [tenantC]);
      await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantC]);
    });

    it("throws LastAdminError (and updates nothing) when demoting a tenant's only active admin", async () => {
      const [admin1, admin2] = await seedTwoAdmins();
      await client.query("UPDATE accounts.user SET status = 'suspended' WHERE id = $1;", [admin2]);

      await expect(repo.updateRole(tenantC, admin1, "member")).rejects.toBeInstanceOf(LastAdminError);

      expect(await countActiveAdmins()).toBe(1);
      await retireTenantCAdmins();
    });

    it("lets exactly ONE of two concurrent mutual demotions through — never both (zero admins impossible)", async () => {
      const [admin1, admin2] = await seedTwoAdmins();

      const results = await Promise.allSettled([
        repo.updateRole(tenantC, admin1, "member"),
        repo.updateRole(tenantC, admin2, "member"),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(LastAdminError);
      // The invariant itself, read straight from the table: an active admin
      // survives the race.
      expect(await countActiveAdmins()).toBe(1);
      await retireTenantCAdmins();
    });

    it("lets exactly ONE of a concurrent demotion and removal through — never both", async () => {
      const [admin1, admin2] = await seedTwoAdmins();

      const results = await Promise.allSettled([
        repo.updateRole(tenantC, admin1, "member"),
        repo.updateStatus(tenantC, admin2, "suspended"),
      ]);

      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(LastAdminError);
      expect(await countActiveAdmins()).toBe(1);
      await retireTenantCAdmins();
    });
  });
});

// Integration suite for PgInvitationRepository.provisionSsoUser (rule-testing rule 7 — real Postgres). Proves
// what a fake cannot: the invitation claim and the user insert commit or roll back together. Row mapping and
// query order are unit concerns (pg-invitation-repository.test.ts). Needs the dedicated test database.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EmailAlreadyInUseError } from "../../domain/errors.js";
import { PgInvitationRepository } from "./pg-invitation-repository.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_MIGRATIONS = path.join(CURRENT_DIR, "migrations");
const TENANCY_MIGRATIONS = path.join(CURRENT_DIR, "../../../../tenancy/src/adapters/postgres/migrations");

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

describe("PgInvitationRepository.provisionSsoUser — real Postgres", () => {
  const client = new Client(connection);
  const pool = new Pool({ ...connection, max: 4 });
  const invitations = new PgInvitationRepository(pool, pool);
  let tenant = "";
  let admin = "";
  let counter = 0;

  async function invite(email: string, role: "admin" | "member") {
    return invitations.insert({ tenantId: tenant, email, role, invitedByUserId: admin, tokenHash: Buffer.from(`t${++counter}`), expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  }

  async function statusOf(id: string): Promise<string> {
    return (await client.query<{ status: string }>("SELECT status FROM accounts.invitation WHERE id = $1", [id])).rows[0]!.status;
  }

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await applyAll(client, TENANCY_MIGRATIONS);
    await applyAll(client, ACCOUNTS_MIGRATIONS);
    tenant = (await client.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name) VALUES ('a', 'A') RETURNING id")).rows[0]!.id;
    admin = (await client.query<{ id: string }>("INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, 'admin@acme.test', 'h', 'admin') RETURNING id", [tenant])).rows[0]!.id;
  });

  afterAll(async () => {
    await client.query("DROP SCHEMA IF EXISTS accounts CASCADE; DROP SCHEMA IF EXISTS tenancy CASCADE;");
    await client.end();
    await pool.end();
  });

  it("creates the user with the invited role and marks the invitation accepted", async () => {
    const inv = await invite("new-admin@acme.test", "admin");

    const user = await invitations.provisionSsoUser(tenant, "new-admin@acme.test");

    expect(user).toMatchObject({ role: "admin", passwordHash: null, status: "active" });
    expect(await statusOf(inv.id)).toBe("accepted");
  });

  it("creates a plain member when there is no invitation", async () => {
    await expect(invitations.provisionSsoUser(tenant, "walk-in@acme.test")).resolves.toMatchObject({ role: "member" });
  });

  it("leaves the invitation pending when the user insert fails", async () => {
    const inv = await invite("taken@acme.test", "admin");
    await client.query("INSERT INTO accounts.user (tenant_id, email, password_hash, role) VALUES ($1, 'taken@acme.test', 'h', 'member')", [tenant]);

    await expect(invitations.provisionSsoUser(tenant, "taken@acme.test")).rejects.toBeInstanceOf(EmailAlreadyInUseError);

    expect(await statusOf(inv.id)).toBe("pending");
  });
});

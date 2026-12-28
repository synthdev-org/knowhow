// Interleaving test for IssueAgentKey's commit-then-recheck (spec-agent-notes.md R9a,
// plan-agent-notes.md Phase 2): real identity adapters on the dedicated test
// database (rule-testing rules 7 and 10), two pool connections. A member is
// suspended and their keys revoked-all on a SECOND connection at the worst
// moments, and the key must still end revoked.
//
// Requires the compose `postgres` service and a test database (`just test-integration`).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgAgentKeyIssuer, PgAgentKeyLister, PgAgentKeyRevoker, type PgPool } from "@knowhow/identity";

import { ForbiddenError } from "../domain/errors.js";
import type { User } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";
import { IssueAgentKey } from "./issue-agent-key.js";
import { fakeUserRepository, makeUser } from "./test-support.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IDENTITY_MIGRATIONS_DIR = path.join(CURRENT_DIR, "../../../identity/src/adapters/postgres/migrations");
const IDENTITY_MIGRATION_FILES = ["0001_identity_schema.sql", "0002_api_key_tenant_id_index.sql", "0003_webhook_token.sql", "0004_oauth_client.sql", "0005_agent_key.sql", "0007_agent_key_memory_write.sql"];
const TENANCY_MIGRATION_PATH = path.join(CURRENT_DIR, "../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");

describe("IssueAgentKey commit-then-recheck against real Postgres", () => {
  const connection = {
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  };
  const client = new Client(connection);
  const pool = new Pool(connection);
  const identityPool = pool as unknown as PgPool;
  const tenantId = randomUUID();
  const issuer = new PgAgentKeyIssuer(identityPool);
  const lister = new PgAgentKeyLister(identityPool);
  const revoker = new PgAgentKeyRevoker(identityPool);

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    const { rows } = await client.query<{ exists: boolean }>("SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists");
    if (!rows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Issue Agent Key Tenant');", [tenantId, `issue-agent-key-${tenantId}`]);
    for (const file of IDENTITY_MIGRATION_FILES) {
      await client.query(readFileSync(path.join(IDENTITY_MIGRATIONS_DIR, file), "utf-8"));
    }
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantId]);
    await client.end();
  });

  /** A UserRepository whose findById answers from `answers`, running `beforeAnswer(n)` on call n first. */
  function scriptedUsers(user: User, beforeAnswer: (call: number) => Promise<void>, suspendedFromCall: number): UserRepository {
    let call = 0;
    return {
      ...fakeUserRepository({}),
      findById: async () => {
        call += 1;
        await beforeAnswer(call);
        return call >= suspendedFromCall ? { ...user, status: "suspended" } : user;
      },
    };
  }

  async function statuses(userId: string): Promise<string[]> {
    return (await lister.list({ tenantId, userId })).map((k) => k.status);
  }

  it("revokes the key when the member is suspended and revoke-all ran right after the insert committed", async () => {
    const user = { ...makeUser(randomUUID(), "member"), tenantId };
    const users = scriptedUsers(user, async (call) => {
      if (call === 2) {
        await revoker.revokeAllForUser({ tenantId, userId: user.id });
      }
    }, 2);
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: revoker, userRepository: users });

    await expect(useCase.execute({ actingRole: "member", actingUserId: user.id, tenantId })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await statuses(user.id)).toEqual(["revoked"]);
  });

  it("revokes the key when revoke-all already ran BEFORE the late insert committed (the race the re-check closes)", async () => {
    const user = { ...makeUser(randomUUID(), "member"), tenantId };
    const users = scriptedUsers(user, async (call) => {
      if (call === 1) {
        // Another request suspends the member and revokes all keys on a second connection;
        // the issue below then inserts a key that revoke-all never saw.
        await revoker.revokeAllForUser({ tenantId, userId: user.id });
      }
    }, 2);
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: revoker, userRepository: users });

    await expect(useCase.execute({ actingRole: "member", actingUserId: user.id, tenantId })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await statuses(user.id)).toEqual(["revoked"]);
  });

  it("keeps the key active when the member stays active", async () => {
    const user = { ...makeUser(randomUUID(), "member"), tenantId };
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: revoker, userRepository: scriptedUsers(user, async () => {}, Number.POSITIVE_INFINITY) });

    const issued = await useCase.execute({ actingRole: "member", actingUserId: user.id, tenantId, displayName: "Kept" });
    expect(issued.displayName).toBe("Kept");
    expect(await statuses(user.id)).toEqual(["active"]);
    expect(issued.memoryWrite).toBe(false);
  });

  it("stores memory_write true when requested, false otherwise", async () => {
    const user = { ...makeUser(randomUUID(), "member"), tenantId };
    const useCase = new IssueAgentKey({ agentKeyIssuer: issuer, agentKeyRevoker: revoker, userRepository: scriptedUsers(user, async () => {}, Number.POSITIVE_INFINITY) });

    const rw = await useCase.execute({ actingRole: "member", actingUserId: user.id, tenantId, displayName: "RW", memoryWrite: true });
    const ro = await useCase.execute({ actingRole: "member", actingUserId: user.id, tenantId, displayName: "RO" });
    const stored = new Map((await lister.list({ tenantId, userId: user.id })).map((k) => [k.id, k.memoryWrite]));
    expect(stored.get(rw.id)).toBe(true);
    expect(stored.get(ro.id)).toBe(false);
  });
});

// Integration suite for the agent_note_key credential (plan-agent-notes.md Phase 2;
// spec-agent-notes.md D8/D13/D14/R6/R7): real Postgres on the dedicated test
// database (rule-testing rules 7 and 10), applying identity/'s real migrations
// verbatim. Business logic (expiry, counters, display name) is unit-tested; this
// proves the SQL: RLS, the two-key limit under concurrency, the SECURITY DEFINER
// function's shape and privileges, cross-tenant isolation and kind isolation.
//
// Requires the compose `postgres` service and a test database (`just test-integration`).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { AgentKeyResolver } from "../../app/agent-key-resolver.js";
import { ApiKeyResolver } from "../../app/api-key-resolver.js";
import { AgentKeyLimitReachedError } from "../../domain/agent-key-issuer.js";
import { hashAgentKey, hashApiKeyToken } from "../../domain/hash-token.js";
import { PgAgentKeyIssuer } from "./pg-agent-key-issuer.js";
import { PgAgentKeyLister } from "./pg-agent-key-lister.js";
import { PgAgentKeyRevoker } from "./pg-agent-key-revoker.js";
import { PgAgentKeyStore } from "./pg-agent-key-store.js";
import { PgApiKeyStore } from "./pg-api-key-store.js";
import type { PgPool } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATHS = [
  "0001_identity_schema.sql",
  "0002_api_key_tenant_id_index.sql",
  "0003_webhook_token.sql",
  "0004_oauth_client.sql",
  "0005_agent_key.sql",
  "0007_agent_key_memory_write.sql",
].map((file) => path.join(CURRENT_DIR, "migrations", file));
const TENANCY_MIGRATION_PATH = path.join(CURRENT_DIR, "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");

const RESOLUTION_ROLE = "agent_key_resolution_test_role";
const MANAGEMENT_ROLE = "agent_key_management_test_role";
const usableTenants: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

describe("identity agent_key — real Postgres", () => {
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

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const issuer = new PgAgentKeyIssuer(identityPool);
  const lister = new PgAgentKeyLister(identityPool);
  const revoker = new PgAgentKeyRevoker(identityPool);
  const store = new PgAgentKeyStore(identityPool);
  const rejections: string[] = [];
  const resolver = new AgentKeyResolver(store, usableTenants, { add: (_v, attrs) => void rejections.push(attrs?.reason ?? "") });

  async function asRole<T>(role: string, tenantId: string | null, fn: () => Promise<T>): Promise<T> {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${role};`);
      if (tenantId !== null) {
        await client.query("SELECT set_config('app.tenant_id', $1, true);", [tenantId]);
      }
      return await fn();
    } finally {
      await client.query("ROLLBACK");
    }
  }

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    const { rows } = await client.query<{ exists: boolean }>("SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists");
    if (!rows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }
    await client.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Agent Key Tenant A'), ($3, $4, 'Agent Key Tenant B');", [
      tenantA,
      `agent-key-a-${tenantA}`,
      tenantB,
      `agent-key-b-${tenantB}`,
    ]);
    for (const migrationPath of MIGRATION_PATHS) {
      await client.query(readFileSync(migrationPath, "utf-8"));
    }
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`CREATE ROLE ${RESOLUTION_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA identity TO ${RESOLUTION_ROLE};`);
    await client.query(`GRANT EXECUTE ON FUNCTION identity.resolve_agent_key(BYTEA) TO ${RESOLUTION_ROLE};`);
    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.query(`CREATE ROLE ${MANAGEMENT_ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA identity TO ${MANAGEMENT_ROLE};`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON identity.agent_key TO ${MANAGEMENT_ROLE};`);
  });

  afterAll(async () => {
    await pool.end();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${RESOLUTION_ROLE};`);
    await client.query(`DROP ROLE IF EXISTS ${MANAGEMENT_ROLE};`);
    await client.query("DELETE FROM tenancy.tenant WHERE id IN ($1, $2);", [tenantA, tenantB]);
    await client.end();
  });

  describe("issue, resolve, list, revoke", () => {
    it("issues a key that resolves to the owner, with display name and last_used_at touched", async () => {
      const userId = randomUUID();
      const issued = await issuer.issue({ tenantId: tenantA, userId, displayName: "Ada" });
      expect(issued.token.startsWith("knk_")).toBe(true);

      const resolved = await resolver.resolve({ kind: "agent_note_key", token: issued.token });
      expect(resolved).toEqual({ ok: true, principal: { tenantId: tenantA, accessLevel: "public", subject: `user:${userId}`, memberId: userId, memoryWrite: false, displayName: "Ada" }, displayName: "Ada" });

      await vi.waitFor(async () => {
        const [summary] = await lister.list({ tenantId: tenantA, userId });
        expect(summary?.lastUsedAt).not.toBeNull();
      });
    });

    it("round-trips memoryWrite through issue, resolve and list; a pre-0007 row resolves read-only", async () => {
      const userId = randomUUID();
      const issued = await issuer.issue({ tenantId: tenantA, userId, displayName: "Writer", memoryWrite: true });
      expect(issued.memoryWrite).toBe(true);
      expect(await resolver.resolve({ kind: "agent_note_key", token: issued.token })).toMatchObject({ ok: true, principal: { memoryWrite: true } });
      expect((await lister.list({ tenantId: tenantA, userId }))[0]?.memoryWrite).toBe(true);

      const legacy = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Legacy" });
      expect(legacy.memoryWrite).toBe(false);
      // A row written without the column (as every pre-0007 row was) takes the DEFAULT.
      const legacyToken = "knk_legacy-row-without-memory-write";
      await client.query(
        "INSERT INTO identity.agent_key (tenant_id, key_hash, user_id, display_name, slot, expires_at) VALUES ($1, $2, $3, 'Old', 1, now() + interval '1 day')",
        [tenantA, hashAgentKey(legacyToken), randomUUID()],
      );
      expect(await resolver.resolve({ kind: "agent_note_key", token: legacyToken })).toMatchObject({ ok: true, principal: { memoryWrite: false } });
    });

    it("stores only the hash, never the token", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Hash" });
      const { rows } = await client.query<{ key_hash: Buffer; leaked: boolean }>(
        "SELECT key_hash, row_to_json(k)::text LIKE '%' || $2 || '%' AS leaked FROM identity.agent_key k WHERE id = $1;",
        [issued.id, issued.token],
      );
      expect(rows[0]?.key_hash).toEqual(hashAgentKey(issued.token));
      expect(rows[0]?.leaked).toBe(false);
    });

    it("rejects a revoked key on the very next resolve, and revoke is idempotent", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Rev" });
      await revoker.revoke({ tenantId: tenantA, keyId: issued.id });
      await revoker.revoke({ tenantId: tenantA, keyId: issued.id });
      await revoker.revoke({ tenantId: tenantA, keyId: randomUUID() });
      expect(await resolver.resolve({ kind: "agent_note_key", token: issued.token })).toEqual({ ok: false, reason: "unauthenticated" });
      expect(rejections.at(-1)).toBe("revoked");
    });

    it("rejects an expired key", async () => {
      const past = new PgAgentKeyIssuer(identityPool, 1000, () => Date.now() - 60_000);
      const issued = await past.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Old" });
      expect(await resolver.resolve({ kind: "agent_note_key", token: issued.token })).toEqual({ ok: false, reason: "unauthenticated" });
      expect(rejections.at(-1)).toBe("expired");
    });

    it("revoke-all revokes only the target user's keys", async () => {
      const target = randomUUID();
      const other = randomUUID();
      const a = await issuer.issue({ tenantId: tenantA, userId: target, displayName: "T1" });
      const b = await issuer.issue({ tenantId: tenantA, userId: target, displayName: "T2" });
      const c = await issuer.issue({ tenantId: tenantA, userId: other, displayName: "O" });
      await revoker.revokeAllForUser({ tenantId: tenantA, userId: target });
      for (const key of [a, b]) {
        expect((await resolver.resolve({ kind: "agent_note_key", token: key.token })).ok).toBe(false);
      }
      expect((await resolver.resolve({ kind: "agent_note_key", token: c.token })).ok).toBe(true);
    });

    it("lists per tenant and per user without exposing hash or token", async () => {
      const userId = randomUUID();
      const issued = await issuer.issue({ tenantId: tenantB, userId, displayName: "Lister" });
      const own = await lister.list({ tenantId: tenantB, userId });
      expect(own).toHaveLength(1);
      expect(JSON.stringify(own)).not.toContain(issued.token);
      expect(Object.keys(own[0]!)).not.toContain("keyHash");
      expect((await lister.list({ tenantId: tenantA, userId })).length).toBe(0);
    });
  });

  describe("two active keys per user", () => {
    it("allows two, refuses a third, and frees a slot on revoke", async () => {
      const userId = randomUUID();
      const first = await issuer.issue({ tenantId: tenantA, userId, displayName: "One" });
      await issuer.issue({ tenantId: tenantA, userId, displayName: "Two" });
      await expect(issuer.issue({ tenantId: tenantA, userId, displayName: "Three" })).rejects.toBeInstanceOf(AgentKeyLimitReachedError);
      await revoker.revoke({ tenantId: tenantA, keyId: first.id });
      await expect(issuer.issue({ tenantId: tenantA, userId, displayName: "Three" })).resolves.toMatchObject({ displayName: "Three" });
    });

    it("lets an expired key's slot be reused", async () => {
      const userId = randomUUID();
      const past = new PgAgentKeyIssuer(identityPool, 1000, () => Date.now() - 60_000);
      await past.issue({ tenantId: tenantA, userId, displayName: "E1" });
      await past.issue({ tenantId: tenantA, userId, displayName: "E2" });
      await expect(issuer.issue({ tenantId: tenantA, userId, displayName: "Fresh" })).resolves.toBeDefined();
    });

    it("never exceeds two under concurrent issue", async () => {
      const userId = randomUUID();
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => issuer.issue({ tenantId: tenantA, userId, displayName: `Racer ${i}` })));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      for (const r of results.filter((r) => r.status === "rejected")) {
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(AgentKeyLimitReachedError);
      }
      const active = (await lister.list({ tenantId: tenantA, userId })).filter((k) => k.status === "active");
      expect(active).toHaveLength(2);
    });

    it("lets different users each hold two keys", async () => {
      const [u1, u2] = [randomUUID(), randomUUID()];
      await Promise.all([u1, u2, u1, u2].map((userId, i) => issuer.issue({ tenantId: tenantA, userId, displayName: `U${i}` })));
      expect((await lister.list({ tenantId: tenantA, userId: u1 })).length).toBe(2);
      expect((await lister.list({ tenantId: tenantA, userId: u2 })).length).toBe(2);
    });
  });

  describe("resolve_agent_key SECURITY DEFINER shape and privileges", () => {
    it("is SECURITY DEFINER with search_path pinned and pg_catalog first", async () => {
      const { rows } = await client.query<{ prosecdef: boolean; proconfig: string[] }>(
        "SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'identity.resolve_agent_key(bytea)'::regprocedure;",
      );
      expect(rows[0]?.prosecdef).toBe(true);
      expect(rows[0]?.proconfig).toEqual(["search_path=pg_catalog, identity"]);
    });

    it("is NOT executable by PUBLIC (revoked, then granted explicitly)", async () => {
      const { rows } = await client.query<{ pub: boolean; app: boolean; resolution: boolean }>(
        `SELECT has_function_privilege('public', 'identity.resolve_agent_key(bytea)', 'EXECUTE') AS pub,
                has_function_privilege(current_user, 'identity.resolve_agent_key(bytea)', 'EXECUTE') AS app,
                has_function_privilege($1, 'identity.resolve_agent_key(bytea)', 'EXECUTE') AS resolution;`,
        [RESOLUTION_ROLE],
      );
      expect(rows[0]).toEqual({ pub: false, app: true, resolution: true });
    });

    it("returns only the principal fields to a role with EXECUTE and no table access", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Shape" });
      const { rows, fields } = await asRole(RESOLUTION_ROLE, null, () =>
        client.query("SELECT * FROM identity.resolve_agent_key($1);", [hashAgentKey(issued.token)]),
      );
      expect(fields.map((f) => f.name)).toEqual(["tenant_id", "user_id", "display_name", "status", "expires_at", "memory_write"]);
      expect(rows).toHaveLength(1);
      const { rows: priv } = await client.query<{ can_select: boolean }>("SELECT has_table_privilege($1, 'identity.agent_key', 'SELECT') AS can_select;", [RESOLUTION_ROLE]);
      expect(priv[0]?.can_select).toBe(false);
    });

    it("returns no row for an unknown hash", async () => {
      const { rows } = await client.query("SELECT * FROM identity.resolve_agent_key($1);", [hashAgentKey("knk_nothing")]);
      expect(rows).toEqual([]);
    });
  });

  describe("tenant isolation (RLS)", () => {
    it("a tenant-scoped management session sees only its own tenant's keys", async () => {
      const keyA = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "RLS-A" });
      await issuer.issue({ tenantId: tenantB, userId: randomUUID(), displayName: "RLS-B" });
      const rows = await asRole(MANAGEMENT_ROLE, tenantA, async () => (await client.query<{ tenant_id: string; id: string }>("SELECT id, tenant_id FROM identity.agent_key;")).rows);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenant_id === tenantA)).toBe(true);
      expect(rows.map((r) => r.id)).toContain(keyA.id);
    });

    it("fails closed with no tenant context", async () => {
      await expect(asRole(MANAGEMENT_ROLE, null, () => client.query("SELECT * FROM identity.agent_key;"))).rejects.toThrow();
    });

    it("cross-tenant same-key: tenant B cannot read, update or overwrite tenant A's key, and the key still resolves to tenant A", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Owner A" });
      const hash = hashAgentKey(issued.token);

      const seenByB = await asRole(MANAGEMENT_ROLE, tenantB, async () => (await client.query("SELECT * FROM identity.agent_key WHERE key_hash = $1;", [hash])).rows);
      expect(seenByB).toEqual([]);

      const updatedByB = await asRole(MANAGEMENT_ROLE, tenantB, async () => (await client.query("UPDATE identity.agent_key SET display_name = 'hijacked', status = 'revoked' WHERE key_hash = $1;", [hash])).rowCount);
      expect(updatedByB).toBe(0);

      await expect(
        asRole(MANAGEMENT_ROLE, tenantB, () =>
          client.query(
            "INSERT INTO identity.agent_key (tenant_id, key_hash, user_id, display_name, slot, expires_at) VALUES ($1, $2, $3, 'overwrite', 1, now() + interval '1 day');",
            [tenantB, hash, randomUUID()],
          ),
        ),
      ).rejects.toThrow(/duplicate key|unique/i);

      const resolved = await resolver.resolve({ kind: "agent_note_key", token: issued.token });
      expect(resolved).toMatchObject({ ok: true, principal: { tenantId: tenantA }, displayName: "Owner A" });
    });

    it("the lister and revoker never touch another tenant's keys", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Guarded" });
      await revoker.revoke({ tenantId: tenantB, keyId: issued.id });
      await revoker.revokeAllForUser({ tenantId: tenantB, userId: issued.userId });
      expect((await resolver.resolve({ kind: "agent_note_key", token: issued.token })).ok).toBe(true);
    });
  });

  describe("kind isolation", () => {
    it("an api_key token never resolves as an agent key", async () => {
      const apiToken = `knk_${randomUUID()}`;
      await client.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active');", [tenantA, hashApiKeyToken(apiToken)]);
      expect(await resolver.resolve({ kind: "agent_note_key", token: apiToken })).toEqual({ ok: false, reason: "unauthenticated" });
    });

    it("an agent key never resolves as an api_key (the /mcp resolver)", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Kind" });
      const apiResolver = new ApiKeyResolver(new PgApiKeyStore(identityPool), usableTenants);
      expect(await apiResolver.resolve({ kind: "api_key", token: issued.token })).toEqual({ ok: false, reason: "unauthenticated" });
    });

    it("the agent resolver ignores other credential kinds even for a live agent key token", async () => {
      const issued = await issuer.issue({ tenantId: tenantA, userId: randomUUID(), displayName: "Kind2" });
      for (const kind of ["api_key", "webhook_token", "oauth"] as const) {
        expect(await resolver.resolve({ kind, token: issued.token })).toEqual({ ok: false, reason: "unauthenticated" });
      }
    });
  });
});

// Unit tests for the PgAgentKey* adapters with a faked PgPool (rule-testing
// rule 4). Real-Postgres behaviour (RLS, slot limit) is in the integration suite.

import { describe, expect, it } from "vitest";

import { AgentKeyLimitReachedError } from "../../domain/agent-key-issuer.js";
import { hashAgentKey } from "../../domain/hash-token.js";
import { PgAgentKeyIssuer } from "./pg-agent-key-issuer.js";
import { PgAgentKeyLister } from "./pg-agent-key-lister.js";
import { PgAgentKeyRevoker } from "./pg-agent-key-revoker.js";
import { PgAgentKeyStore } from "./pg-agent-key-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

type Call = { sql: string; params?: unknown[] };

function fakePool(respond: (sql: string, params?: unknown[]) => unknown[]): { pool: PgPool; calls: Call[]; released: () => boolean } {
  const calls: Call[] = [];
  let released = false;
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: respond(sql, params) as never[] };
    },
    release: () => {
      released = true;
    },
  };
  return { pool: { connect: async () => client }, calls, released: () => released };
}

const verbs = (calls: Call[]): string[] => calls.map((c) => c.sql.trim().split(/\s+/)[0]!);
const NOW = Date.parse("2026-12-23T00:00:00.000Z");

describe("PgAgentKeyIssuer", () => {
  it("mints a knk_ token, stores only its hash in slot 1 with a 90-day expiry, and returns the raw token", async () => {
    const { pool, calls } = fakePool((sql) => (sql.includes("INSERT INTO") ? [{ id: "key-1" }] : []));
    const issued = await new PgAgentKeyIssuer(pool, undefined, () => NOW).issue({ tenantId: "t-1", userId: "u-1", displayName: "Ada" });

    expect(issued.token.startsWith("knk_")).toBe(true);
    expect(issued).toMatchObject({ id: "key-1", tenantId: "t-1", userId: "u-1", displayName: "Ada", expiresAt: "2027-03-23T00:00:00.000Z" });
    const insert = calls.find((c) => c.sql.includes("INSERT INTO"))!;
    expect(insert.params).toEqual(["t-1", hashAgentKey(issued.token), "u-1", "Ada", 1, "2027-03-23T00:00:00.000Z", false]);
    expect(verbs(calls)).toEqual(["BEGIN", "SELECT", "UPDATE", "INSERT", "COMMIT"]);
  });

  it("retires expired keys of the user before claiming a slot", async () => {
    const { pool, calls } = fakePool((sql) => (sql.includes("INSERT INTO") ? [{ id: "k" }] : []));
    await new PgAgentKeyIssuer(pool, undefined, () => NOW).issue({ tenantId: "t-1", userId: "u-1", displayName: "Ada" });
    expect(calls.find((c) => c.sql.includes("UPDATE"))?.params).toEqual(["t-1", "u-1", "2026-12-23T00:00:00.000Z"]);
  });

  it("falls back to slot 2 when slot 1 is taken", async () => {
    const { pool, calls } = fakePool((sql, params) => (sql.includes("INSERT INTO") && params?.[4] === 2 ? [{ id: "key-2" }] : []));
    const issued = await new PgAgentKeyIssuer(pool).issue({ tenantId: "t-1", userId: "u-1", displayName: "Ada" });
    expect(issued.id).toBe("key-2");
    expect(calls.filter((c) => c.sql.includes("INSERT INTO")).map((c) => c.params?.[4])).toEqual([1, 2]);
  });

  it("throws AgentKeyLimitReachedError, rolls back and releases when both slots are taken", async () => {
    const { pool, calls, released } = fakePool(() => []);
    await expect(new PgAgentKeyIssuer(pool).issue({ tenantId: "t-1", userId: "u-1", displayName: "Ada" })).rejects.toBeInstanceOf(AgentKeyLimitReachedError);
    expect(verbs(calls).at(-1)).toBe("ROLLBACK");
    expect(released()).toBe(true);
  });

  it("generates a different token on every call", async () => {
    const mk = () => new PgAgentKeyIssuer(fakePool(() => [{ id: "k" }]).pool).issue({ tenantId: "t", userId: "u", displayName: "A" });
    const [a, b] = await Promise.all([mk(), mk()]);
    expect(a.token).not.toBe(b.token);
  });
});

describe("PgAgentKeyLister", () => {
  const row = { id: "k1", tenant_id: "t-1", user_id: "u-1", display_name: "Ada", status: "active", created_at: new Date("2026-12-01T00:00:00.000Z"), expires_at: "2027-03-01T00:00:00.000Z", last_used_at: null, memory_write: false };

  it("maps rows to summaries without any hash or token", async () => {
    const { pool, calls } = fakePool((sql) => (sql.includes("FROM identity.agent_key") ? [row] : []));
    const result = await new PgAgentKeyLister(pool).list({ tenantId: "t-1" });
    expect(result).toEqual([{ id: "k1", tenantId: "t-1", userId: "u-1", displayName: "Ada", status: "active", createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2027-03-01T00:00:00.000Z", lastUsedAt: null, memoryWrite: false }]);
    expect(calls.find((c) => c.sql.includes("FROM identity.agent_key"))?.params).toEqual(["t-1", null]);
    expect(calls.find((c) => c.sql.includes("FROM identity.agent_key"))?.sql).not.toContain("key_hash");
  });

  it("filters by user when given", async () => {
    const { pool, calls } = fakePool(() => []);
    await new PgAgentKeyLister(pool).list({ tenantId: "t-1", userId: "u-9" });
    expect(calls.find((c) => c.sql.includes("FROM identity.agent_key"))?.params).toEqual(["t-1", "u-9"]);
  });
});

describe("PgAgentKeyRevoker", () => {
  it("revokes one key under the tenant context", async () => {
    const { pool, calls } = fakePool(() => []);
    await new PgAgentKeyRevoker(pool).revoke({ tenantId: "t-1", keyId: "k1" });
    expect(calls.find((c) => c.sql.includes("UPDATE"))?.params).toEqual(["t-1", "k1"]);
    expect(verbs(calls)).toEqual(["BEGIN", "SELECT", "UPDATE", "COMMIT"]);
  });

  it("revokes every active key of a user", async () => {
    const { pool, calls } = fakePool((sql) => (sql.includes("UPDATE") ? [{ id: "k1" }, { id: "k2" }] : []));
    const n = await new PgAgentKeyRevoker(pool).revokeAllForUser({ tenantId: "t-1", userId: "u-1" });
    expect(n).toBe(2);
    const update = calls.find((c) => c.sql.includes("UPDATE"))!;
    expect(update.params).toEqual(["t-1", "u-1"]);
    expect(update.sql).toContain("user_id = $2");
  });
});

describe("PgAgentKeyStore", () => {
  it("touches last_used_at by tenant and hash under the tenant context", async () => {
    const { pool, calls } = fakePool(() => []);
    const hash = hashAgentKey("knk_x");
    await new PgAgentKeyStore(pool).touchLastUsed({ tenantId: "t-1", keyHash: hash });
    expect(calls.find((c) => c.sql.includes("UPDATE"))?.params).toEqual(["t-1", hash]);
  });
});

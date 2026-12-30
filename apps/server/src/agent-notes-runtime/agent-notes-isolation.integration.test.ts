// Integration (rule-testing rules 7, 10): the notes listener with the REAL AgentKeyResolver over real Postgres on the
// dedicated test database. Proves the end-to-end shape of R6 through HTTP: an agent key is accepted on the notes
// endpoint, an api_key token gets 401 there, and an agent key on the /mcp resolver (ApiKeyResolver) is rejected.
// Identity-level isolation, RLS and the SECURITY DEFINER function are proven in identity's own integration test.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AgentKeyResolver, ApiKeyResolver, hashApiKeyToken, PgAgentKeyIssuer, PgAgentKeyStore, PgApiKeyStore } from "@knowhow/identity";
import type { TenantResolver } from "@knowhow/tenancy";

import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesServer } from "./compose-agent-notes.js";

const IDENTITY_MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/identity/src/adapters/postgres/migrations");
const TENANCY_MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");
const usable: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

describe("agent-notes listener with the real agent-key resolver", () => {
  const connection = {
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  };
  const client = new Client(connection);
  const pool = new Pool(connection);
  const tenant = randomUUID();
  const userId = randomUUID();
  const ingested: unknown[][] = [];
  const listedTenants: string[] = [];
  let base = "";
  let close: () => Promise<void> = async () => undefined;
  let agentToken = "";
  const apiToken = `an_api_key_${randomUUID()}`;

  beforeAll(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    const { rows } = await client.query<{ exists: boolean }>("SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists");
    if (!rows[0]?.exists) await client.query(readFileSync(TENANCY_MIGRATION, "utf-8"));
    await client.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Notes Isolation Tenant');", [tenant, `notes-iso-${tenant}`]);
    for (const f of ["0001_identity_schema.sql", "0002_api_key_tenant_id_index.sql", "0003_webhook_token.sql", "0004_oauth_client.sql", "0005_agent_key.sql", "0007_agent_key_memory_write.sql"]) {
      await client.query(readFileSync(path.join(IDENTITY_MIGRATIONS, f), "utf-8"));
    }
    await client.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active');", [tenant, hashApiKeyToken(apiToken)]);
    agentToken = (await new PgAgentKeyIssuer(pool as never).issue({ tenantId: tenant, userId, displayName: "Ada" })).token;

    const composed = composeAgentNotesServer({
      config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 },
      ingest: { execute: async (...args: unknown[]) => void ingested.push(args), dropUpsertsForPrefix: async () => 0 } as never,
      inboxStatus: { pendingCount: async () => 0, statusOf: async () => ({ state: "none" as const }) },
      documentCatalog: { countAll: async () => 0, countByVisibility: async () => ({ org: 0, private: 0, group: 0 }), listExpired: async () => ({ items: [] }), listGroupNotes: async () => ({ items: [] }), count: async () => 0, exists: async () => false, find: async () => null, findContent: async () => null, list: async (t: string) => { listedTenants.push(t); return { items: [{ sourceId: `agent-notes:${userId}/mine`, title: "T", visibility: "private" as const, updatedAt: "2026-01-01T00:00:00.000Z" }], hasMore: false }; } },
      groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] },
      agentKeyResolver: new AgentKeyResolver(new PgAgentKeyStore(pool as never), usable, { add: () => undefined }),
      metrics: new Proxy({}, { get: () => () => undefined }) as never,
    })!;
    await new Promise<void>((r) => composed.server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(composed.server.address() as AddressInfo).port}`;
    close = composed.close;
  });

  afterAll(async () => {
    await close();
    await pool.end();
    await client.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenant]);
    await client.end();
  });

  const put = (token: string) =>
    fetch(`${base}/v1/notes/payments/retry`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ title: "Retry", body: "Use backoff." }) });

  it("accepts a live agent key: the note is attributed to the key's user and tenant, with the key's display name", async () => {
    const res = await put(agentToken);
    expect(res.status).toBe(202);
    const [tenantId, source, , event] = ingested[0] as [string, string, string, { document: { sourceId: string; content: string } }];
    expect([tenantId, source]).toEqual([tenant, "agent-notes"]);
    expect(event.document.sourceId).toBe(`${userId}/payments/retry`);
    expect(event.document.content).toContain(`Author: Ada (user:${userId})`);
  });

  it("an api_key token on the notes endpoint is 401 and writes nothing", async () => {
    const before = ingested.length;
    const res = await put(apiToken);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error_code: string }).error_code).toBe("unauthenticated");
    expect(ingested).toHaveLength(before);
  });

  it("an agent key on the /mcp resolver (ApiKeyResolver) is rejected", async () => {
    const mcpResolver = new ApiKeyResolver(new PgApiKeyStore(pool as never), usable);
    expect(await mcpResolver.resolve({ kind: "api_key", token: agentToken })).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("a garbage or truncated agent key is 401", async () => {
    expect((await put("knk_nope")).status).toBe(401);
    expect((await put(agentToken.slice(0, -2))).status).toBe(401);
  });
  it("memory_write is set at issue time on the member's own key and resolves onto the principal; the default key is read-only", async () => {
    const resolver = new AgentKeyResolver(new PgAgentKeyStore(pool as never), usable, { add: () => undefined });
    const writer = await new PgAgentKeyIssuer(pool as never).issue({ tenantId: tenant, userId: randomUUID(), displayName: "Wes", memoryWrite: true });
    expect(writer.memoryWrite).toBe(true);
    expect(await resolver.resolve({ kind: "agent_note_key", token: writer.token })).toMatchObject({ ok: true, principal: { memoryWrite: true, memberId: writer.userId } });
    expect(await resolver.resolve({ kind: "agent_note_key", token: agentToken })).toMatchObject({ ok: true, principal: { memoryWrite: false } });
  });
  it("forget-all through the listener is bound to the key's own tenant and member: unconfirmed touches nothing, confirmed lists and deletes only that tenant's own prefix", async () => {
    const writer = await new PgAgentKeyIssuer(pool as never).issue({ tenantId: tenant, userId: randomUUID(), displayName: "Wes", memoryWrite: true });
    const del = (confirm: string) => fetch(`${base}/v1/notes${confirm}`, { method: "DELETE", headers: { authorization: `Bearer ${writer.token}` } });
    const before = ingested.length;
    expect((await del("")).status).toBe(400);
    expect(ingested).toHaveLength(before);
    expect(listedTenants).toEqual([]);
    expect((await del("?confirm=true")).status).toBeLessThan(300);
    expect(new Set(listedTenants)).toEqual(new Set([tenant]));
    const pushed = ingested.slice(before) as Array<[string, string, string, { type: string }]>;
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed.every(([t, source, , e]) => t === tenant && source === "agent-notes" && e.type === "delete")).toBe(true);
  });
});

// Unit tests with a scripted pool (rule-testing rule 4: fakes at the port). Real constraints/RLS are the integration suite's
// job; here: every call is tenant-gated and tenant-filtered, rows map to plain DTOs, unique violations map to the clean
// validation error, the state is consumed by one DELETE, and rewrap's compare-and-set targets the right column.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ValidationError } from "../../domain/errors.js";
import type { SealedSecret } from "../../domain/secrets.js";
import { PgGithubConnectionStore, PgSealedSecretStore } from "./pg-github-connection-store.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";

interface Call { sql: string; params: unknown[] | undefined }

function scriptedPool(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] } | Error) {
  const calls: Call[] = [];
  const pool: PgPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("SELECT set_config")) return { rows: [] };
        const out = handler(sql, params);
        if (out instanceof Error) throw out;
        return out as never;
      },
      release: () => undefined,
    }),
  };
  return { pool, calls };
}

const resolver: TenantResolver = { resolve: async (id) => (id === "gone" ? { ok: false, reason: "suspended" } : { ok: true, dbTarget: null }) };
const storeOver = (pool: PgPool) => new PgGithubConnectionStore({ pools: { default: pool } as TenantPoolMap, tenantResolver: resolver });
const unique = (constraint: string) => Object.assign(new Error("dup"), { code: "23505", constraint });
const sealed = (n: string) => ({ keyId: "k", alg: "x", n }) as unknown as SealedSecret;
const row = (over: Record<string, unknown> = {}) => ({ tenant_id: "t-1", id: "c-1", account_login: "Acme", account_type: "organization", app_slug: "kh", installation_id: null, status: "pending", created_at: new Date("2026-01-01T00:00:00Z"), ...over });
const NEW = { tenantId: "t-1", id: "c-1", accountLogin: "Acme", accountType: "organization" as const, appId: 9, appSlug: "kh", clientId: "cid", sealedPrivateKey: sealed("a"), sealedClientSecret: sealed("b") };

describe("PgGithubConnectionStore", () => {
  it("refuses an unusable tenant before touching a pool", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    await expect(storeOver(pool).list("gone")).rejects.toThrow(/suspended/);
    expect(calls).toEqual([]);
  });

  it("maps a row to a DTO: ISO date, installation id as a number, absent installation omitted", async () => {
    const { pool } = scriptedPool(() => ({ rows: [row({ installation_id: "42", status: "connected" })] }));
    expect(await storeOver(pool).get("t-1", "c-1")).toEqual({ id: "c-1", tenantId: "t-1", accountLogin: "Acme", accountType: "organization", appSlug: "kh", installationId: 42, status: "connected", createdAt: "2026-01-01T00:00:00.000Z" });
    const none = scriptedPool(() => ({ rows: [row()] }));
    expect(await storeOver(none.pool).get("t-1", "c-1")).not.toHaveProperty("installationId");
  });

  it("returns undefined for an unknown connection from get, findByAccount, getAppIds and the sealed getters", async () => {
    const { pool } = scriptedPool(() => ({ rows: [] }));
    const s = storeOver(pool);
    expect(await s.get("t-1", "x")).toBeUndefined();
    expect(await s.findByAccount("t-1", "x")).toBeUndefined();
    expect(await s.getAppIds("t-1", "x")).toBeUndefined();
    expect(await s.getSealedPrivateKey("t-1", "x")).toBeUndefined();
    expect(await s.getSealedClientSecret("t-1", "x")).toBeUndefined();
  });

  it("lists and looks up by account within the tenant only, case-insensitively", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [row()] }));
    const s = storeOver(pool);
    expect(await s.list("t-1")).toHaveLength(1);
    expect((await s.findByAccount("t-1", "ACME"))?.id).toBe("c-1");
    const reads = calls.filter((c) => c.sql.startsWith("SELECT id") === false && c.sql.startsWith("SELECT tenant_id"));
    expect(reads.every((c) => c.params![0] === "t-1")).toBe(true);
    expect(reads[1]!.sql).toContain("lower(account_login) = lower($2)");
  });

  it("getAppIds converts the numeric app id; the sealed getters read the right column", async () => {
    const s1 = scriptedPool(() => ({ rows: [{ app_id: "9", client_id: "cid" }] }));
    expect(await storeOver(s1.pool).getAppIds("t-1", "c-1")).toEqual({ appId: 9, clientId: "cid" });
    const s2 = scriptedPool(() => ({ rows: [{ sealed_private_key: sealed("pk"), sealed_client_secret: sealed("cs") }] }));
    expect(await storeOver(s2.pool).getSealedPrivateKey("t-1", "c-1")).toEqual(sealed("pk"));
    expect(await storeOver(s2.pool).getSealedClientSecret("t-1", "c-1")).toEqual(sealed("cs"));
  });

  it("create returns the DTO and maps the two unique violations to duplicate validation errors", async () => {
    const ok = scriptedPool(() => ({ rows: [row()] }));
    expect((await storeOver(ok.pool).create(NEW)).id).toBe("c-1");
    const acct = scriptedPool(() => unique("uq_github_connection_account"));
    await expect(storeOver(acct.pool).create(NEW)).rejects.toMatchObject({ field: "account" });
    const inst = scriptedPool(() => unique("uq_github_connection_installation"));
    await expect(storeOver(inst.pool).create(NEW)).rejects.toBeInstanceOf(ValidationError);
    const other = scriptedPool(() => new Error("disk full"));
    await expect(storeOver(other.pool).create(NEW)).rejects.toThrow("disk full");
    const otherUnique = scriptedPool(() => unique("something_else"));
    await expect(storeOver(otherUnique.pool).create(NEW)).rejects.not.toBeInstanceOf(ValidationError);
  });

  it("bindInstallation returns the connected row, rejects an unknown connection and a bound installation", async () => {
    const ok = scriptedPool(() => ({ rows: [row({ installation_id: 7, status: "connected" })] }));
    expect((await storeOver(ok.pool).bindInstallation("t-1", "c-1", 7)).installationId).toBe(7);
    const missing = scriptedPool(() => ({ rows: [] }));
    await expect(storeOver(missing.pool).bindInstallation("t-1", "c-1", 7)).rejects.toMatchObject({ field: "connection" });
    const dup = scriptedPool(() => unique("uq_github_connection_installation"));
    await expect(storeOver(dup.pool).bindInstallation("t-1", "c-1", 7)).rejects.toMatchObject({ field: "installation_id" });
  });

  it("markRevoked and delete are tenant-filtered statements", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    const s = storeOver(pool);
    await s.markRevoked("t-1", "c-1");
    await s.delete("t-1", "c-1");
    const stmts = calls.filter((c) => /^(UPDATE|DELETE)/.test(c.sql));
    expect(stmts.map((c) => c.params)).toEqual([["t-1", "c-1"], ["t-1", "c-1"]]);
    expect(stmts[0]!.sql).toContain("'revoked'");
  });

  it("saveState purges this tenant's expired states first, then stores only a hash, with a null connection when absent", async () => {
    const { pool, calls } = scriptedPool(() => ({ rows: [] }));
    const exp = new Date("2026-01-01T01:00:00Z");
    await storeOver(pool).saveState("t-1", "hash", "sess", { purpose: "manifest", accountLogin: "acme", accountType: "user" } as never, exp);
    const stmts = calls.filter((c) => /^(DELETE|INSERT)/.test(c.sql));
    expect(stmts[0]!.sql).toMatch(/^DELETE FROM github_connect_state/);
    expect(stmts[1]!.params).toEqual(["t-1", "hash", "sess", "manifest", "acme", "user", null, exp]);
  });

  it("consumeState deletes in one statement scoped by session and purpose, and yields nothing on a replay", async () => {
    const hit = scriptedPool(() => ({ rows: [{ purpose: "install", account_login: "acme", account_type: "user", connection_id: "c-1" }] }));
    const now = new Date();
    expect(await storeOver(hit.pool).consumeState("t-1", "h", "sess", "install", now)).toEqual({ purpose: "install", accountLogin: "acme", accountType: "user", connectionId: "c-1" });
    const del = hit.calls.find((c) => c.sql.startsWith("DELETE"))!;
    expect(del.sql).toContain("session_id = $3");
    expect(del.params).toEqual(["t-1", "h", "sess", "install", now]);
    const noConn = scriptedPool(() => ({ rows: [{ purpose: "manifest", account_login: "a", account_type: "user", connection_id: null }] }));
    expect(await storeOver(noConn.pool).consumeState("t-1", "h", "s", "manifest", now)).not.toHaveProperty("connectionId");
    const replay = scriptedPool(() => ({ rows: [] }));
    expect(await storeOver(replay.pool).consumeState("t-1", "h", "s", "manifest", now)).toBeUndefined();
  });

  it("listSealed returns two refs per connection plus one per pasted token", async () => {
    const { pool } = scriptedPool((sql) => ({ rows: sql.includes("github_connection") ? [{ id: "c-1", sealed_private_key: sealed("a"), sealed_client_secret: sealed("b") }] : [{ source_id: "s-1", source: "code", sealed: sealed("t") }] }));
    const refs = await new PgSealedSecretStore(storeOver(pool)).list("t-1");
    expect(refs.map((r) => [r.kind, r.recordId])).toEqual([["github_app_private_key", "c-1"], ["github_app_client_secret", "c-1"], ["github_pat", "s-1"]]);
  });

  it("listSealed labels each project_source_secret row by its source's type (Phase 8), and skips a type with no kind", async () => {
    const rows = [
      { source_id: "s-1", source: "code", sealed: sealed("a") },
      { source_id: "s-2", source: "confluence", sealed: sealed("b") },
      { source_id: "s-3", source: "slack", sealed: sealed("c") },
      { source_id: "s-4", source: "github", sealed: sealed("d") },
      { source_id: "s-5", source: "notion", sealed: sealed("e") },
    ];
    const { pool, calls } = scriptedPool((sql) => ({ rows: sql.includes("FROM github_connection") ? [] : rows }));
    const refs = await new PgSealedSecretStore(storeOver(pool)).list("t-1");
    expect(refs.map((r) => [r.kind, r.recordId])).toEqual([["github_pat", "s-1"], ["confluence_api_token", "s-2"], ["slack_bot_token", "s-3"], ["github_issues_token", "s-4"]]);
    // the join is tenant-scoped on both sides, so a row can never be labelled from another tenant's source
    const q = calls.find((c) => c.sql.includes("JOIN project_source"))!;
    expect(q.sql).toContain("p.tenant_id = s.tenant_id");
    expect(q.params).toEqual(["t-1"]);
  });

  it.each(["confluence_api_token", "slack_bot_token", "github_issues_token"] as const)("replace of a %s row targets project_source_secret", async (kind) => {
    const hit = scriptedPool(() => ({ rows: [{}] }));
    expect(await new PgSealedSecretStore(storeOver(hit.pool)).replace("t-1", { kind, recordId: "s-1" }, sealed("o"), sealed("n"))).toBe(true);
    expect(hit.calls.find((c) => c.sql.startsWith("UPDATE"))!.sql).toContain("UPDATE project_source_secret SET sealed");
  });

  it("replace is a compare-and-set on the right table and column, true only when exactly one row changed", async () => {
    const hit = scriptedPool(() => ({ rows: [{}] }));
    const store = new PgSealedSecretStore(storeOver(hit.pool));
    expect(await store.replace("t-1", { kind: "github_pat", recordId: "s-1" }, sealed("old"), sealed("new"))).toBe(true);
    const upd = hit.calls.find((c) => c.sql.startsWith("UPDATE"))!;
    expect(upd.sql).toContain("UPDATE project_source_secret SET sealed = $3::jsonb WHERE tenant_id = $1 AND source_id = $2 AND sealed = $4::jsonb");
    expect(upd.params).toEqual(["t-1", "s-1", JSON.stringify(sealed("new")), JSON.stringify(sealed("old"))]);
    const miss = scriptedPool(() => ({ rows: [] }));
    expect(await new PgSealedSecretStore(storeOver(miss.pool)).replace("t-1", { kind: "github_app_private_key", recordId: "c-1" }, sealed("o"), sealed("n"))).toBe(false);
    expect(miss.calls.find((c) => c.sql.startsWith("UPDATE"))!.sql).toContain("UPDATE github_connection SET sealed_private_key");
    const cs = scriptedPool(() => ({ rows: [] }));
    await new PgSealedSecretStore(storeOver(cs.pool)).replace("t-1", { kind: "github_app_client_secret", recordId: "c-1" }, sealed("o"), sealed("n"));
    expect(cs.calls.find((c) => c.sql.startsWith("UPDATE"))!.sql).toContain("sealed_client_secret");
  });
});

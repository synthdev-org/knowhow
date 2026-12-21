// Real Postgres only (rule-testing rules 7 and 10: a dedicated test database, enforced by tools/assert-safe-test-postgres.ts).
// Applies this module's own migrations 0001 and 0003 verbatim, then drives PgGithubConnectionStore and the PAT column of
// PgProjectStore: connection CRUD, the global one-installation-one-tenant rule, single-use state consumption (also under
// concurrency), sealed round trips through jsonb with the 7A protector, rewrap compare-and-set, cascade on source delete.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { AesGcmSecretProtector } from "../crypto/aes-gcm-secret-protector.js";
import { RewrapSecrets } from "../../app/rewrap-secrets.js";
import { ValidationError } from "../../domain/errors.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";
import { PgGithubConnectionStore, PgSealedSecretStore } from "./pg-github-connection-store.js";
import { PgProjectStore } from "./pg-project-store.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const sql = (f: string) => readFileSync(path.join(DIR, "migrations", f), "utf-8");
const PG = { host: process.env.POSTGRES_HOST ?? "localhost", port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD };
const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const T1 = randomUUID();
const T2 = randomUUID();
const DROP = "DROP TABLE IF EXISTS project_source_secret CASCADE; DROP TABLE IF EXISTS github_connect_state CASCADE; DROP TABLE IF EXISTS github_connection CASCADE; DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;";

describe("projects github + secrets adapters/postgres — real Postgres", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const pools = { default: pool as unknown as PgPool } as TenantPoolMap;
  const store = new PgGithubConnectionStore({ pools, tenantResolver: resolver });
  const projects = new PgProjectStore({ pools, tenantResolver: resolver });
  const old = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 1) });
  const next = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 2), previousKeys: [Buffer.alloc(32, 1)] });

  const newConn = async (tenantId: string, login: string) => {
    const id = randomUUID();
    return store.create({
      id, tenantId, accountLogin: login, accountType: "organization", appId: 10, appSlug: `knowhow-${login}`, clientId: "Iv1.abc",
      sealedPrivateKey: await old.seal("PEM-PRIVATE", { tenantId, recordId: id, kind: "github_app_private_key" }),
      sealedClientSecret: await old.seal("client-secret", { tenantId, recordId: id, kind: "github_app_client_secret" }),
    });
  };

  beforeAll(async () => {
    await setup.connect();
    await setup.query(DROP);
    await setup.query(sql("0001_create_project.sql"));
    await setup.query(sql("0003_create_github_and_source_secrets.sql"));
  });
  afterAll(async () => {
    await pool.end();
    await setup.query(DROP);
    await setup.end();
  });

  it("enables and forces RLS on the three new tables", async () => {
    const { rows } = await setup.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('github_connection','github_connect_state','project_source_secret') ORDER BY relname");
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("round-trips a connection; the sealed values are ciphertext at rest and open only in their own context", async () => {
    const c = await newConn(T1, "acme");
    expect(c).toMatchObject({ tenantId: T1, accountLogin: "acme", status: "pending" });
    expect(JSON.stringify(c)).not.toMatch(/PEM-PRIVATE|client-secret/);
    const raw = await setup.query("SELECT sealed_private_key::text AS k FROM github_connection WHERE id = $1", [c.id]);
    expect(raw.rows[0].k).not.toContain("PEM-PRIVATE");
    const sealed = (await store.getSealedPrivateKey(T1, c.id))!;
    expect(await old.open(sealed, { tenantId: T1, recordId: c.id, kind: "github_app_private_key" })).toBe("PEM-PRIVATE");
    await expect(old.open(sealed, { tenantId: T2, recordId: c.id, kind: "github_app_private_key" })).rejects.toThrow();
    expect(await store.getSealedPrivateKey(T2, c.id)).toBeUndefined();
    expect((await store.list(T2)).length).toBe(0);
    expect((await store.findByAccount(T1, "ACME"))?.id).toBe(c.id);
  });

  it("one account name per tenant, case-insensitively", async () => {
    await expect(newConn(T1, "Acme")).rejects.toBeInstanceOf(ValidationError);
  });

  it("an installation can be bound to one connection in the whole system, not just one tenant", async () => {
    const a = await newConn(T1, "globex");
    const b = await newConn(T2, "globex");
    expect((await store.bindInstallation(T1, a.id, 4242)).status).toBe("connected");
    await expect(store.bindInstallation(T2, b.id, 4242)).rejects.toBeInstanceOf(ValidationError);
    expect((await store.get(T2, b.id))?.status).toBe("pending");
  });

  it("disconnect deletes the connection and its sealed values with it, and is repeatable", async () => {
    const c = await newConn(T1, "initech");
    await store.delete(T1, c.id);
    await store.delete(T1, c.id);
    expect(await store.get(T1, c.id)).toBeUndefined();
    expect(await store.getSealedClientSecret(T1, c.id)).toBeUndefined();
  });

  it("a state is consumed exactly once, only by its own session and purpose, never after it expires", async () => {
    const future = new Date(Date.now() + 60_000);
    const st = { purpose: "manifest" as const, accountLogin: "acme", accountType: "organization" as const };
    await store.saveState(T1, "h-1", "sess-a", st, future);
    expect(await store.consumeState(T1, "h-1", "sess-b", "manifest", new Date())).toBeUndefined();
    expect(await store.consumeState(T1, "h-1", "sess-a", "install", new Date())).toBeUndefined();
    expect(await store.consumeState(T2, "h-1", "sess-a", "manifest", new Date())).toBeUndefined();
    expect(await store.consumeState(T1, "h-1", "sess-a", "manifest", new Date())).toEqual(st);
    expect(await store.consumeState(T1, "h-1", "sess-a", "manifest", new Date())).toBeUndefined();
    await store.saveState(T1, "h-2", "sess-a", st, new Date(Date.now() - 1000));
    expect(await store.consumeState(T1, "h-2", "sess-a", "manifest", new Date())).toBeUndefined();
  });

  it("two parallel uses of one state: exactly one wins", async () => {
    const st = { purpose: "install" as const, accountLogin: "acme", accountType: "organization" as const, connectionId: randomUUID() };
    await store.saveState(T1, "h-race", "sess-a", st, new Date(Date.now() + 60_000));
    const results = await Promise.all(Array.from({ length: 8 }, () => store.consumeState(T1, "h-race", "sess-a", "install", new Date())));
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
  });

  it("stores a pasted token sealed beside its source, never in config, and drops it with the source", async () => {
    const made = await projects.createProject({
      tenantId: T1, name: "p", policy: { llmEnrichment: false },
      sources: [{ id: randomUUID(), source: "code", containerKey: "k1", config: { origin: "github", auth: "pat", owner: "acme", repo: "acme/w" }, scopes: [], trustTier: 2, sensitivity: "internal", sealedSecret: undefined }],
    });
    const sid = made.sources[0]!.id;
    expect(await projects.getSourceSecret(T1, sid)).toBeUndefined();
    const sealed = await old.seal("github_pat_TOKEN", { tenantId: T1, recordId: sid, kind: "github_pat" });
    await projects.updateSource(T1, made.project.id, sid, { sealedSecret: sealed });
    expect(await projects.getSourceSecret(T2, sid)).toBeUndefined();
    const stored = (await projects.getSourceSecret(T1, sid))!;
    expect(await old.open(stored, { tenantId: T1, recordId: sid, kind: "github_pat" })).toBe("github_pat_TOKEN");
    expect(JSON.stringify(await projects.getProject(T1, made.project.id))).not.toContain("github_pat_TOKEN");
    await projects.removeSource(T1, made.project.id, sid).catch(() => undefined);
    await projects.deleteProject(T1, made.project.id);
    expect(await projects.getSourceSecret(T1, sid)).toBeUndefined();
    expect((await setup.query("SELECT 1 FROM project_source_secret WHERE source_id = $1", [sid])).rowCount).toBe(0);
  });

  it("RewrapSecrets moves every row to the new key through the real store, is idempotent, and loses nothing", async () => {
    const c = await newConn(T1, "umbrella");
    const secrets = new PgSealedSecretStore(store);
    const run = () => new RewrapSecrets({ store: secrets, from: next, to: next }).execute([T1]);
    const first = await run();
    expect(first.failed).toBe(0);
    const sealed = (await store.getSealedPrivateKey(T1, c.id))!;
    expect(sealed.keyId).toBe(next.currentKeyId());
    expect(await next.open(sealed, { tenantId: T1, recordId: c.id, kind: "github_app_private_key" })).toBe("PEM-PRIVATE");
    const again = await run();
    expect(again.failed).toBe(0);
    expect(await store.getSealedPrivateKey(T1, c.id)).toEqual(sealed);
  });

  it("Phase 8: a credential of each new type rewraps under its own kind, shows in sourceIdsWithSecret, and another tenant sees none of it", async () => {
    const made = await projects.createProject({
      tenantId: T1, name: "p8", policy: { llmEnrichment: false },
      sources: [
        { id: randomUUID(), source: "slack", containerKey: "C0123456789", config: {}, scopes: [], trustTier: 2, sensitivity: "internal" },
        { id: randomUUID(), source: "confluence", containerKey: "DEV", config: {}, scopes: [], trustTier: 2, sensitivity: "internal" },
        { id: randomUUID(), source: "github", containerKey: "acme/widgets", config: {}, scopes: [], trustTier: 2, sensitivity: "internal" },
      ],
    });
    const kinds = { slack: "slack_bot_token", confluence: "confluence_api_token", github: "github_issues_token" } as const;
    for (const s of made.sources) {
      const kind = kinds[s.source as keyof typeof kinds];
      await projects.updateSource(T1, made.project.id, s.id, { sealedSecret: await old.seal(`tok-${s.source}`, { tenantId: T1, recordId: s.id, kind }) });
    }
    expect([...(await projects.sourceIdsWithSecret(T1))].sort()).toEqual(expect.arrayContaining(made.sources.map((s) => s.id)));
    expect((await projects.sourceIdsWithSecret(T2)).size).toBe(0);
    const secrets = new PgSealedSecretStore(store);
    expect((await secrets.list(T1)).filter((r) => made.sources.some((s) => s.id === r.recordId)).map((r) => r.kind).sort()).toEqual(["confluence_api_token", "github_issues_token", "slack_bot_token"]);
    const result = await new RewrapSecrets({ store: secrets, from: next, to: next }).execute([T1]);
    expect(result.failed).toBe(0);
    for (const s of made.sources) {
      const kind = kinds[s.source as keyof typeof kinds];
      expect(await next.open((await projects.getSourceSecret(T1, s.id))!, { tenantId: T1, recordId: s.id, kind })).toBe(`tok-${s.source}`);
    }
    await projects.deleteProject(T1, made.project.id);
  });
});

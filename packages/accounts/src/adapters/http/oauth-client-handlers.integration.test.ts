// Real Postgres integration test for accounts/adapters/http's three new
// OAuth-client routes (docs/plans/plan-oidc-machine-credentials.md Phase 3;
// PRD Testing section's own "accounts/adapters/http route-level test... real
// HTTP against a real Postgres-backed accounts/identity wiring (Unit 3)").
// Unlike every sibling *.integration.test.ts in this directory (which fake
// every use case over a real socket — connector-health-handlers.
// integration.test.ts's own header comment explains why that's normally
// sufficient), THIS suite genuinely persists to and reads back from
// identity.oauth_client: real `PgOAuthClientStore`/`PgOAuthClientLister`/
// `PgOAuthClientRevoker` (identity/adapters/postgres), wrapped by the real
// `RegisterAccountOAuthClient`/`ListAccountOAuthClients`/
// `RevokeAccountOAuthClient` (accounts/app) — a `plan-review`-caliber
// requirement this specific feature's PRD calls out explicitly.
//
// Scoped per rule-testing.md rule 7 / this plan's own instruction: verifies
// real HTTP status codes/response shapes and that the CASL gate is actually
// wired into the route (a member-role request gets a real 403) — NOT
// re-asserting the CASL admin/member business-logic cases already covered by
// this phase's unit tests (authorization.test.ts, register-oauth-client.
// test.ts et al.), and NOT re-proving discovery/JWKS cryptographic
// correctness (identity/'s own Unit-1 unit + integration suites' job) —
// `RegisterOAuthClient` here is constructed with a FAKE
// `OAuthIssuerDiscoverer`/`OAuthTokenVerifier` so this suite doesn't need a
// real local IdP; `apps/server/src/__tests__/
// m11-oidc-machine-credentials.e2e.test.ts` is what proves the full,
// real-JWKS-signed chain end to end.
//
// `resolveSession` is FAKED (same convention as every existing
// accounts/adapters/http integration test in this directory) — this suite
// only needs a resolved role, not a real login round trip; that's m9's/m4's
// job.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  PgOAuthClientLister,
  PgOAuthClientRevoker,
  PgOAuthClientStore,
  RegisterOAuthClient,
  type Counter,
  type OAuthIssuerDiscoverer,
  type OAuthTokenVerifier,
} from "@knowhow/identity";

import { ListAccountOAuthClients } from "../../app/list-oauth-clients.js";
import { RegisterAccountOAuthClient } from "../../app/register-oauth-client.js";
import { RevokeAccountOAuthClient } from "../../app/revoke-oauth-client.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IDENTITY_MIGRATIONS_DIR = path.join(CURRENT_DIR, "../../../../identity/src/adapters/postgres/migrations");
const IDENTITY_MIGRATION_FILES = ["0001_identity_schema.sql", "0002_api_key_tenant_id_index.sql", "0003_webhook_token.sql", "0004_oauth_client.sql"];
const TENANCY_MIGRATION_PATH = path.join(CURRENT_DIR, "../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");

const noopCounter: Counter = { add: () => undefined };

/** A no-op fake — this suite never exercises registration's discovery/JWKS
 * path (see header comment); every register test either succeeds via this
 * always-`ok` fake or short-circuits before reaching it. */
function fakeDiscoverer(): OAuthIssuerDiscoverer {
  return { discover: async () => ({ ok: true }) };
}

/** A no-op fake — see fakeDiscoverer's own comment. `verify` is only ever
 * reached by the register-success test below, which needs it to resolve. */
function fakeVerifier(): OAuthTokenVerifier {
  return {
    decodeUnverified: () => null,
    verify: async () => ({ subject: "svc-a" }),
  };
}

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

function buildDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return {
    registerAccount: unexercisedUseCase("registerAccount"),
    login: unexercisedUseCase("login"),
    logout: unexercisedUseCase("logout"),
    resolveSession: unexercisedUseCase("resolveSession"),
    inviteMember: unexercisedUseCase("inviteMember"),
    acceptInvitation: unexercisedUseCase("acceptInvitation"),
    listMembers: unexercisedUseCase("listMembers"),
    changeRole: unexercisedUseCase("changeRole"),
    removeMember: unexercisedUseCase("removeMember"),
    revokeInvitation: unexercisedUseCase("revokeInvitation"),
    requestPasswordReset: unexercisedUseCase("requestPasswordReset"),
    resetPassword: unexercisedUseCase("resetPassword"),
    issueAccountApiKey: unexercisedUseCase("issueAccountApiKey"),
    listAccountApiKeys: unexercisedUseCase("listAccountApiKeys"),
    revokeAccountApiKey: unexercisedUseCase("revokeAccountApiKey"),
    registerAccountOAuthClient: unexercisedUseCase("registerAccountOAuthClient"),
    listAccountOAuthClients: unexercisedUseCase("listAccountOAuthClients"),
    revokeAccountOAuthClient: unexercisedUseCase("revokeAccountOAuthClient"),
    createAccountWebhookContainer: unexercisedUseCase("createAccountWebhookContainer"),
    updateAccountWebhookContainer: unexercisedUseCase("updateAccountWebhookContainer"),
    disableAccountWebhookContainer: unexercisedUseCase("disableAccountWebhookContainer"),
    issueAccountWebhookToken: unexercisedUseCase("issueAccountWebhookToken"),
    listAccountWebhookTokens: unexercisedUseCase("listAccountWebhookTokens"),
    revokeAccountWebhookToken: unexercisedUseCase("revokeAccountWebhookToken"),
    getAccountWebhookContainerHealth: unexercisedUseCase("getAccountWebhookContainerHealth"),
    listConflicts: unexercisedUseCase("listConflicts"),
    dismissConflict: unexercisedUseCase("dismissConflict"),
    revertResolution: unexercisedUseCase("revertResolution"),
    getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
    getConnectorFailingDocuments: unexercisedUseCase("getConnectorFailingDocuments"),
    getWebhookHealth: unexercisedUseCase("getWebhookHealth"),
    getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
    updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
    getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
    retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
    clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
    redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
    getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
    getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
    listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
    exportLlmUsageCsv: { execute: async function* () { throw new Error("not exercised by this test: exportLlmUsageCsv"); } },
    publicSignupEnabled: true,
    getInstallStatus: { execute: async () => ({ claimed: false }) },
    sessionTtlMs: 3_600_000,
    trustedProxyHops: 1,
    ...overrides,
  };
}

async function startServer(deps: AccountsServerDeps) {
  const { server, close } = createAccountsServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  return { baseURL, close };
}

function fakeResolvedSession(role: "admin" | "member", tenantId: string) {
  return {
    execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId, role, sessionId: "session-1" })),
  };
}

describe("accounts/adapters/http — OAuth-client routes, real HTTP + real Postgres-backed accounts/identity wiring", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantId = randomUUID();
  let registerAccountOAuthClient: RegisterAccountOAuthClient;
  let listAccountOAuthClients: ListAccountOAuthClients;
  let revokeAccountOAuthClient: RevokeAccountOAuthClient;

  beforeAll(async () => {
    await client.connect();

    // Guarded, non-destructive: this file does not own identity.oauth_client
    // or tenancy.tenant (architecture rule 11), so it never drops either
    // schema — only applies the migration if the table isn't already present
    // Tenancy goes first: identity's migrations FK into tenancy.tenant, so a
    // fresh DB (CI) fails with 'schema "tenancy" does not exist' otherwise.
    // (mirrors packages/identity/src/adapters/postgres/pg-oauth-client.
    // integration.test.ts's own guarded tenancy check, applied here to
    // identity.oauth_client too).
    const { rows: tenantTableRows } = await client.query<{ exists: boolean }>("SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists");
    if (!tenantTableRows[0]?.exists) {
      await client.query(readFileSync(TENANCY_MIGRATION_PATH, "utf-8"));
    }

    const { rows: oauthClientRows } = await client.query<{ exists: boolean }>("SELECT to_regclass('identity.oauth_client') IS NOT NULL AS exists");
    if (!oauthClientRows[0]?.exists) {
      for (const file of IDENTITY_MIGRATION_FILES) {
        await client.query(readFileSync(path.join(IDENTITY_MIGRATIONS_DIR, file), "utf-8"));
      }
    }

    await client.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'OAuth HTTP Integration Tenant');", [tenantId, `oauth-http-integration-${tenantId}`]);

    // node-pg's Client and Pool both satisfy identity/'s narrow `PgPool`
    // structural port ({ connect(): Promise<PgPoolClient> }) — a single
    // already-connected Client, handed back on every `connect()` call and
    // never actually `.release()`d (Client has no such method; PgPoolClient's
    // `release()` is a no-op here), works identically to a real `pg.Pool`
    // since this suite never needs concurrent connections.
    const pgPool = { connect: async () => Object.assign(client, { release: () => undefined }) };
    const oauthClientStore = new PgOAuthClientStore(pgPool);
    const oauthClientLister = new PgOAuthClientLister(pgPool);
    const oauthClientRevoker = new PgOAuthClientRevoker(pgPool);

    const registrar = new RegisterOAuthClient(fakeDiscoverer(), fakeVerifier(), oauthClientStore, noopCounter);
    registerAccountOAuthClient = new RegisterAccountOAuthClient({ oauthClientRegistrar: registrar });
    listAccountOAuthClients = new ListAccountOAuthClients({ oauthClientLister });
    revokeAccountOAuthClient = new RevokeAccountOAuthClient({ oauthClientRevoker });
  });

  afterAll(async () => {
    await client.query("DELETE FROM identity.oauth_client WHERE tenant_id = $1;", [tenantId]);
    await client.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantId]);
    await client.end();
  });

  afterEach(async () => {
    await client.query("DELETE FROM identity.oauth_client WHERE tenant_id = $1;", [tenantId]);
  });

  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("POST /api/accounts/oauth-clients persists a real row (visible to a following real GET), 201, correct response shape", async () => {
    const resolveSession = fakeResolvedSession("admin", tenantId);
    const server = await startServer(buildDeps({ resolveSession, registerAccountOAuthClient, listAccountOAuthClients }));
    close = server.close;

    const issuer = `https://idp-${randomUUID()}.example.com`;
    const registerResponse = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify({ issuer, clientId: "client-abc", proofToken: "a-real-looking-proof-token", accessLevel: "internal" }),
    });
    expect(registerResponse.status).toBe(201);
    const registered = (await registerResponse.json()) as { oauthClient: { id: string; issuer: string; status: string } };
    expect(registered.oauthClient.issuer).toBe(issuer);
    expect(registered.oauthClient.status).toBe("active");

    // A SEPARATE, following real GET request — proves the POST actually
    // persisted to real Postgres, not just returned an in-memory value.
    const listResponse = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), { headers: { cookie: "knowhow_session=tok" } });
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as { oauthClients: Array<{ id: string; issuer: string }> };
    expect(listed.oauthClients.map((c) => c.id)).toContain(registered.oauthClient.id);
  });

  it("POST /api/accounts/oauth-clients returns a real 409 on a genuine UNIQUE(issuer, client_id) violation", async () => {
    const resolveSession = fakeResolvedSession("admin", tenantId);
    const server = await startServer(buildDeps({ resolveSession, registerAccountOAuthClient }));
    close = server.close;

    const issuer = `https://idp-${randomUUID()}.example.com`;
    const body = { issuer, clientId: "client-abc", proofToken: "a-real-looking-proof-token", accessLevel: "internal" };

    const first = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(201);

    const second = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify(body),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "conflict" });
  });

  it("POST /api/accounts/oauth-clients returns a real 403 for a member-role session — the CASL gate is actually wired into the route", async () => {
    const resolveSession = fakeResolvedSession("member", tenantId);
    const server = await startServer(buildDeps({ resolveSession, registerAccountOAuthClient }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify({ issuer: "https://idp.example.com", clientId: "client-abc", proofToken: "x", accessLevel: "internal" }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });

    // Nothing was persisted — a rejected registration writes no row.
    const { rows } = await client.query("SELECT * FROM identity.oauth_client WHERE tenant_id = $1;", [tenantId]);
    expect(rows).toHaveLength(0);
  });

  it("GET /api/accounts/oauth-clients returns a real 403 for a member-role session", async () => {
    const resolveSession = fakeResolvedSession("member", tenantId);
    const server = await startServer(buildDeps({ resolveSession, listAccountOAuthClients }));
    close = server.close;

    const response = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), { headers: { cookie: "knowhow_session=tok" } });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("DELETE /api/accounts/oauth-clients/{id} really revokes the row (a following GET shows status: revoked), 204", async () => {
    const resolveSession = fakeResolvedSession("admin", tenantId);
    const server = await startServer(buildDeps({ resolveSession, registerAccountOAuthClient, listAccountOAuthClients, revokeAccountOAuthClient }));
    close = server.close;

    const registerResponse = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify({ issuer: `https://idp-${randomUUID()}.example.com`, clientId: "client-abc", proofToken: "x", accessLevel: "internal" }),
    });
    const registered = (await registerResponse.json()) as { oauthClient: { id: string } };

    const revokeResponse = await fetch(new URL(`/api/accounts/oauth-clients/${registered.oauthClient.id}`, server.baseURL), {
      method: "DELETE",
      headers: { cookie: "knowhow_session=tok" },
    });
    expect(revokeResponse.status).toBe(204);

    const listResponse = await fetch(new URL("/api/accounts/oauth-clients", server.baseURL), { headers: { cookie: "knowhow_session=tok" } });
    const listed = (await listResponse.json()) as { oauthClients: Array<{ id: string; status: string }> };
    expect(listed.oauthClients.find((c) => c.id === registered.oauthClient.id)?.status).toBe("revoked");
  });

  it("DELETE /api/accounts/oauth-clients/{id} returns a real 403 for a member-role session, and the row is left untouched", async () => {
    const adminSession = fakeResolvedSession("admin", tenantId);
    const registerServer = await startServer(buildDeps({ resolveSession: adminSession, registerAccountOAuthClient }));
    const registerResponse = await fetch(new URL("/api/accounts/oauth-clients", registerServer.baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "knowhow_session=tok" },
      body: JSON.stringify({ issuer: `https://idp-${randomUUID()}.example.com`, clientId: "client-abc", proofToken: "x", accessLevel: "internal" }),
    });
    const registered = (await registerResponse.json()) as { oauthClient: { id: string } };
    await registerServer.close();

    const memberSession = fakeResolvedSession("member", tenantId);
    const server = await startServer(buildDeps({ resolveSession: memberSession, revokeAccountOAuthClient }));
    close = server.close;

    const response = await fetch(new URL(`/api/accounts/oauth-clients/${registered.oauthClient.id}`, server.baseURL), {
      method: "DELETE",
      headers: { cookie: "knowhow_session=tok" },
    });

    expect(response.status).toBe(403);
    const { rows } = await client.query<{ status: string }>("SELECT status FROM identity.oauth_client WHERE id = $1;", [registered.oauthClient.id]);
    expect(rows[0]?.status).toBe("active");
  });
});

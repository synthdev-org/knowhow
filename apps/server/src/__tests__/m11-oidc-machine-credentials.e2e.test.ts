// The ELEVENTH system E2E (docs/plans/plan-oidc-machine-credentials.md
// Phase 3's own "Tests" subsection — PRD Testing / Key Scenarios' two E2E
// bullets, "assigned here since this is the first phase where both
// registration (Phase 3) and resolve-time wiring (Phase 1+2) exist
// together"). Mirrors m9-sso-login.e2e.test.ts's own real-Postgres,
// ephemeral-port, real-`fetch`/real-MCP-client-driven E2E boot pattern:
// compose the real adapters inline against compose Postgres, drop and
// re-run migrations in `beforeAll`, stand up the real `createAccountsServer`
// AND the real `createMcpServer` on `listen(0, "127.0.0.1")`, and drive the
// scenario under test ONLY via `fetch`/a real MCP client (rule-testing rule
// 8) — never reach into internals.
//
// Scenario (PRD Testing / Key Scenarios, both E2E bullets in one flow):
//   1. Register a company + admin over the real accounts/ HTTP transport.
//   2. Mint a real, currently-valid PROOF token from a local test JWKS
//      fixture (mirrors identity/'s own
//      jwks-oauth-token-verifier.integration.test.ts fixture shape — a
//      SEPARATE implementation per that file's own header comment, not
//      imported, since it exports nothing reusable) and register an OAuth
//      client via the real POST /api/accounts/oauth-clients.
//   3. Mint a SECOND, freshly-minted token from the SAME fixture (the proof
//      token itself has no special standing after registration — PRD
//      Decision 9's "verified once, then discarded") and present it as
//      `Authorization: Bearer` to mcp-server/'s real HTTP edge → a real
//      `knowhow_search` tool call succeeds.
//   4. The admin revokes the registration via the real
//      DELETE /api/accounts/oauth-clients/{id}.
//   5. The SAME still-unexpired second token is rejected on its very next
//      use — a real 401 at mcp-server/'s edge.
//
// Real dependencies throughout (no fakes/mocks anywhere in this file except
// `tenantEntitlementWriter` — the SAME minimal no-op stub
// m6-connector-health.e2e.test.ts/m9-sso-login.e2e.test.ts already use for
// the identical reason, licensing isn't this file's concern — and
// mcp-server/'s own `search`/`getRef`/`getRelated` Query port, faked the
// SAME way packages/mcp-server/src/adapters/http/
// mcp-http-server.integration.test.ts's own suite fakes it: this E2E proves
// the identity/oauth trust chain end to end, not search/'s business logic,
// which has its own dedicated M2 E2E) — REAL Postgres 16, REAL accounts/
// Postgres repositories, REAL identity/ Postgres adapters
// (PgOAuthClientStore/Lister/Revoker, PgTenantResolver), a REAL
// `JwksOAuthTokenVerifier` talking to a REAL (locally-run) mock IdP, REAL
// `RegisterOAuthClient`/`OAuthResolver`/`DispatchingIdentityResolver`, REAL
// `createAccountsServer`/`createMcpServer` driven over real TCP sockets via
// `fetch`/a real MCP client.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";

import { generateProviderKeys, signToken, startMockOidcProvider, type ProviderKeys } from "@knowhow/oidc-test-fixtures";

import {
  createAccountsServer,
  CryptoSecureTokenGenerator,
  GetLicenseStatus,
  HashWasmPasswordHasher,
  ListAccountOAuthClients,
  Login,
  Logout,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  RegisterAccountOAuthClient,
  ResolveSession,
  RevokeAccountOAuthClient,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  type AccountsServerDeps,
} from "@knowhow/accounts";
import {
  DispatchingIdentityResolver,
  JwksOAuthTokenVerifier,
  OAuthResolver,
  PgOAuthClientLister,
  PgOAuthClientRevoker,
  PgOAuthClientStore,
  RegisterOAuthClient,
  type IdentityResolver,
} from "@knowhow/identity";
import {
  LicenseStatusProviderImpl,
  ManagedTenantSource,
  PostgresTenantLicenseStore,
  type Clock as LicensingClock,
} from "@knowhow/licensing";
import { createMcpServer } from "@knowhow/mcp-server";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";
import { stubWikiIngressIssuer, stubWikiTenantConfigWriter } from "./support/wiki-provisioning-stubs.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SESSION_TTL_MS = 60 * 60 * 1000;
const CLIENT_ID = "m11-e2e-client";

/** Pulls the `name=value` pair (dropping every attribute) out of a real
 * response's `set-cookie` header — mirrors m9-sso-login.e2e.test.ts's own
 * `extractCookiePair`. */
function extractCookiePair(response: Response, name: string): string | undefined {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return undefined;
  }
  const pair = raw.split(";")[0]?.trim();
  return pair?.startsWith(`${name}=`) ? pair : undefined;
}

// --- The local mock IdP/JWKS fixture (real HTTP, real jose signing) --------
// From the shared @knowhow/oidc-test-fixtures package (code-review finding:
// this file, oidc-client-http.integration.test.ts,
// jwks-oauth-token-verifier.integration.test.ts, and
// m9-sso-login.e2e.test.ts each hand-copied a near-identical implementation;
// now one shared fixture). `mintToken` stays a thin local wrapper over the
// shared `signToken` — this file's own fixed `azp: CLIENT_ID` convention.

/** Mints a real client-credentials-shaped access token — `azp` is the
 * authoritative per-client identifier (PRD Decision 5's `azp`/`aud`
 * cross-client-confusion fix), `sub` distinguishes the proof token from the
 * second, freshly-minted one used at resolve time (PRD Decision 9: "the
 * proof token itself has no special standing after registration... reusing
 * it isn't required and isn't what's being tested"). */
const mintToken = (keys: ProviderKeys, issuer: string, sub: string): Promise<string> => signToken(keys, { iss: issuer, azp: CLIENT_ID, sub });

describe("M11 OIDC machine credentials — real admin registration, a real knowhow_search call, then real revocation", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let mcpServer: { server: import("node:http").Server; close: () => Promise<void> };
  let accountsBaseURL: URL;
  let mcpBaseURL: URL;
  let mockIdp: { url: string; close: () => Promise<void> };
  let idpKeys: ProviderKeys;

  const licensingClock: LicensingClock = { now: () => new Date() };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await runMigrations(setupClient);

    idpKeys = await generateProviderKeys("m11-key-1");
    mockIdp = await startMockOidcProvider({ jwksKeys: () => [idpKeys.publicJwk] });

    // --- accounts/'s real adapters, all sharing one real pg.Pool. ---
    const tenantProvisioner = new PgTenantProvisioner(pool);
    const userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordHasher = new HashWasmPasswordHasher();
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    const clock = ACCOUNTS_SYSTEM_CLOCK;

    // licensing/'s real managed-mode read side only — same minimal
    // construction m6-connector-health.e2e.test.ts/m9-sso-login.e2e.test.ts
    // both use, licensing isn't this file's concern.
    const tenantEntitlementWriter = { grantTrial: async () => {}, setLapsed: async () => {}, clear: async () => {} };
    const wikiIngressIssuer = stubWikiIngressIssuer();
    const wikiTenantConfigWriter = stubWikiTenantConfigWriter();
    const tenantLicenseStore = new PostgresTenantLicenseStore(pool);
    const licenseStatusProvider = new LicenseStatusProviderImpl({
      licenseSource: new ManagedTenantSource({ tenantLicenseStore, clock: licensingClock, cacheTtlMs: 50, staleOnErrorMs: 50 }),
      clock: licensingClock,
    });

    const registerAccount = new RegisterAccount({ tenantProvisioner, userRepository, passwordHasher, tenantEntitlementWriter, wikiIngressIssuer, wikiTenantConfigWriter, clock });
    const getLicenseStatus = new GetLicenseStatus({ licenseStatusProvider });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS });
    const logout = new Logout({ sessionStore });
    const resolveSession = new ResolveSession({ sessionStore, clock });

    // --- identity/'s OAuth registration + resolve-time surface — real
    // Postgres adapters, real JwksOAuthTokenVerifier against the real mock
    // IdP started above (a PERMISSIVE isAllowedHost, since the mock IdP is
    // bound to 127.0.0.1 — the SAME test-vs-production adapter split
    // jwks-oauth-token-verifier.integration.test.ts's own header comment
    // documents), real PgTenantResolver. ---
    const permissiveJwksVerifier = new JwksOAuthTokenVerifier({ isAllowedHost: () => Promise.resolve(true) });
    const noopCounter = { add: () => undefined };
    const oauthClientStore = new PgOAuthClientStore(pool);
    const oauthClientLister = new PgOAuthClientLister(pool);
    const oauthClientRevoker = new PgOAuthClientRevoker(pool);
    const tenantResolver = new PgTenantResolver(pool);

    const registrar = new RegisterOAuthClient(permissiveJwksVerifier, permissiveJwksVerifier, oauthClientStore, noopCounter);
    const registerAccountOAuthClient = new RegisterAccountOAuthClient({ oauthClientRegistrar: registrar });
    const listAccountOAuthClients = new ListAccountOAuthClients({ oauthClientLister });
    const revokeAccountOAuthClient = new RevokeAccountOAuthClient({ oauthClientRevoker });

    const oauthResolver = new OAuthResolver(oauthClientStore, permissiveJwksVerifier, tenantResolver, noopCounter);
    const dispatchingIdentityResolver: IdentityResolver = new DispatchingIdentityResolver({ oauth: oauthResolver });

    function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
      return {
        execute: async () => {
          throw new Error(`not exercised by this test: ${label}`);
        },
      };
    }

    const deps: AccountsServerDeps = {
      registerAccount,
      login,
      logout,
      resolveSession,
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
      registerAccountOAuthClient,
      listAccountOAuthClients,
      revokeAccountOAuthClient,
      createAccountWebhookContainer: unexercisedUseCase("createAccountWebhookContainer"),
      updateAccountWebhookContainer: unexercisedUseCase("updateAccountWebhookContainer"),
      disableAccountWebhookContainer: unexercisedUseCase("disableAccountWebhookContainer"),
      issueAccountWebhookToken: unexercisedUseCase("issueAccountWebhookToken"),
      listAccountWebhookTokens: unexercisedUseCase("listAccountWebhookTokens"),
      revokeAccountWebhookToken: unexercisedUseCase("revokeAccountWebhookToken"),
      getAccountWebhookContainerHealth: unexercisedUseCase("getAccountWebhookContainerHealth"),
      getLicenseStatus,
      licenseStatusProvider,
      listConflicts: unexercisedUseCase("listConflicts"),
      dismissConflict: unexercisedUseCase("dismissConflict"),
      revertResolution: unexercisedUseCase("revertResolution"),
      getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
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
      sessionTtlMs: SESSION_TTL_MS,
      trustedProxyHops: 0,
    };

    accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
    const accountsAddress = accountsServer.server.address() as AddressInfo;
    accountsBaseURL = new URL(`http://127.0.0.1:${accountsAddress.port}/`);

    // --- mcp-server/'s real HTTP transport — the real
    // DispatchingIdentityResolver above is its ONLY real dependency; `search`/
    // `getRef`/`getRelated` are faked (this file's own header comment: this
    // E2E proves the identity/oauth trust chain, not search/'s business
    // logic — the SAME fake-search convention mcp-http-server.
    // integration.test.ts's own suite already establishes). ---
    mcpServer = createMcpServer(
      {
        search: {
          execute: async (_query, queryContext) => ({
            results: [{ ref: { type: "chunk", id: "c1" }, content: "hello world", score: 0.75, factContext: null, summary: null, matchedExcerpt: null, conflictFlag: null }],
            plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing", widened: false, componentsApplied: false } },
          }),
        },
        getRef: { execute: async () => ({ kind: "NotFound" as const }) },
        getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
        identityResolver: dispatchingIdentityResolver,
        ...TEST_TOON_MCP_DEPS,
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => mcpServer.server.listen(0, "127.0.0.1", resolve));
    const mcpAddress = mcpServer.server.address() as AddressInfo;
    mcpBaseURL = new URL(`http://127.0.0.1:${mcpAddress.port}/mcp`);
  });

  afterAll(async () => {
    await accountsServer.close();
    await mcpServer.close();
    await mockIdp.close();
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  it("registers a company, registers an OAuth client with a real proof token, a real knowhow_search call succeeds with a second token, then revocation rejects that same token on its next use", async () => {
    // --- Step 1: register a company + admin over the real transport. ---
    const companyKey = `m11-e2e-${randomUUID()}`;
    const adminEmail = `admin-${randomUUID()}@m11-e2e.test`;
    const adminPassword = "a-strong-test-password-1";

    const registerResponse = await fetch(new URL("/api/accounts/register", accountsBaseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ companyKey, companyName: "M11 OIDC E2E Co", adminEmail, adminPassword }),
    });
    expect(registerResponse.status).toBe(201);
    const adminSessionCookie = extractCookiePair(registerResponse, "knowhow_session");
    expect(adminSessionCookie).toBeDefined();

    // --- Step 2: mint a real, currently-valid PROOF token and register the
    // OAuth client via the real HTTP API (PRD Decision 9). ---
    const proofToken = await mintToken(idpKeys, mockIdp.url, "proof-subject");
    const registerClientResponse = await fetch(new URL("/api/accounts/oauth-clients", accountsBaseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ issuer: mockIdp.url, clientId: CLIENT_ID, proofToken, accessLevel: "internal" }),
    });
    expect(registerClientResponse.status).toBe(201);
    const registered = (await registerClientResponse.json()) as { oauthClient: { id: string; status: string } };
    expect(registered.oauthClient.status).toBe("active");

    // --- Step 3: a SECOND, freshly-minted token from the same fixture
    // succeeds a real knowhow_search call over mcp-server/'s real HTTP edge —
    // the proof token itself has no special standing after registration
    // (Decision 9). ---
    const secondToken = await mintToken(idpKeys, mockIdp.url, "resolve-subject");
    const mcpClient = new McpClient({ name: "m11-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(mcpBaseURL, { requestInit: { headers: { Authorization: `Bearer ${secondToken}` } } });
    await mcpClient.connect(transport);
    try {
      const result = await mcpClient.callTool({ name: "knowhow_search", arguments: { query: "hello" } });
      expect(result.isError).not.toBe(true);
    } finally {
      await mcpClient.close();
    }

    // --- Step 4: the admin revokes the registration via the real HTTP API. ---
    const revokeResponse = await fetch(new URL(`/api/accounts/oauth-clients/${registered.oauthClient.id}`, accountsBaseURL), {
      method: "DELETE",
      headers: { cookie: adminSessionCookie! },
    });
    expect(revokeResponse.status).toBe(204);

    // --- Step 5: the SAME still-unexpired second token is rejected on its
    // very next use — a real 401 at mcp-server/'s edge, no caching of
    // registration status beyond the single request being resolved (PRD
    // Goals' own success metric). ---
    const rejectedResponse = await fetch(mcpBaseURL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secondToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(rejectedResponse.status).toBe(401);
    expect(await rejectedResponse.json()).toEqual({ error: "unauthenticated" });
  });
});

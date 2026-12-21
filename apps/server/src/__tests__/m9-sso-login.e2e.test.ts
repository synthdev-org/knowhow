// The NINTH system E2E (docs/plans/plan-sso-delivery.md Phase 5's own
// "Tests" subsection — "extend apps/server/src/__tests__/
// m4-management-plane.e2e.test.ts's pattern into a new
// apps/server/src/__tests__/m9-sso-login.e2e.test.ts"). Mirrors
// m4-management-plane.e2e.test.ts's own real-Postgres, ephemeral-port,
// real-`fetch`-driven E2E boot pattern: compose the real adapters inline
// against compose Postgres, drop and re-run migrations in `beforeAll`, stand
// up the real `createAccountsServer` on `listen(0, "127.0.0.1")`, and drive
// the scenario under test ONLY via `fetch` against real HTTP (rule-testing
// rule 8) — never reach into internals.
//
// Scenario (spec-sso.md Acceptance scenario 1 + Phase 5's own "E2E" bullet):
// register a company -> admin configures OIDC against a small locally-run
// mock IdP (same `startServer(handler)`-over-`http.createServer` pattern as
// `packages/licensing/src/adapters/http/
// http-license-check-client.integration.test.ts`, extended with real
// token-endpoint and JWKS-endpoint handlers signed via `jose` — the SAME
// mock-provider shape `oidc-client-http.integration.test.ts` already
// established for Phase 4's own integration test) -> a new employee email
// completes the SSO redirect/callback round trip -> confirms JIT
// provisioning created the user (`role: member`) and the session cookie
// authenticates a subsequent request -> admin flips `ssoEnforced` (now
// succeeds, R11's guard satisfied by the completed login above) -> confirms
// a direct password-login attempt for that tenant now returns `sso_required`
// — observed at the real HTTP boundary as the SAME generic 401
// `POST /login` already returns for every other `LoginResult` failure
// reason (auth-handlers.ts's own "collapses to one response by design, to
// avoid leaking account existence" — `login.test.ts`'s unit suite is what
// actually asserts the `sso_required` REASON itself, per rule-testing rule
// 9's "edge cases live in unit tests").
//
// Real dependencies throughout (no fakes/mocks anywhere in this file except
// `tenantEntitlementWriter`, the SAME minimal no-op stub
// m6-connector-health.e2e.test.ts already uses for the identical reason:
// licensing isn't this file's concern) — REAL Postgres 16, REAL accounts/
// Postgres repositories (including the three new OIDC ones), REAL
// `HttpOidcClient`/`OidcClientSecretCipher`, REAL `createAccountsServer`
// driven over a real TCP socket via `fetch`, and a REAL (locally-run) mock
// OIDC provider — never a mocked library.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { generateProviderKeys, signTokenWithRawClaims, startMockOidcProvider } from "@knowhow/oidc-test-fixtures";

import {
  AcceptInvitation,
  ConfigureOidc,
  CompleteOidcLogin,
  DisableOidc,
  createAccountsServer,
  CryptoSecureTokenGenerator,
  HashWasmPasswordHasher,
  HttpOidcClient,
  InviteMember,
  Login,
  Logout,
  OidcAuthenticationMethod,
  OidcClientSecretCipher,
  PgInvitationRepository,
  PgOidcConfigRepository,
  PgOidcIdentityRepository,
  PgOidcLoginAttemptRepository,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  ResolveLoginMethod,
  ResolveSession,
  StartOidcLogin,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  UpdateOidcConfig,
  type AccountsServerDeps,
} from "@knowhow/accounts";
import { PgTenantProvisioner } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";
import { stubWikiIngressIssuer, stubWikiTenantConfigWriter } from "./support/wiki-provisioning-stubs.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const AUTHORIZE_PATH = "/oauth2/v2/auth";
const SESSION_TTL_MS = 60 * 60 * 1000;
const LOGIN_ATTEMPT_TTL_MS = 10 * 60 * 1000;
/** Must be EXACTLY what StartOidcLogin builds into the authorize URL AND
 *  what the callback handler passes to CompleteOidcLogin — a fixed string
 *  composed once, mirroring `oidc-client-http.integration.test.ts`'s own
 *  `exchangeInput`'s `redirectUri`, never caller-supplied (spec-sso.md NFR
 *  "Security"). */
const OIDC_REDIRECT_URI = "https://knowhow.example.com/api/accounts/sso/callback";

/** Pulls the `name=value` pair (dropping every attribute) out of a real
 * response's `set-cookie` header — mirrors m4-management-plane.e2e.test.ts's
 * own `extractCookiePair`. */
function extractCookiePair(response: Response, name: string): string | undefined {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return undefined;
  }
  const pair = raw.split(";")[0]?.trim();
  return pair?.startsWith(`${name}=`) ? pair : undefined;
}

// --- The local mock OIDC provider (real HTTP, real jose signing) -----------
// From the shared @knowhow/oidc-test-fixtures package (code-review finding:
// this file, oidc-client-http.integration.test.ts,
// jwks-oauth-token-verifier.integration.test.ts, and
// m11-oidc-machine-credentials.e2e.test.ts each hand-copied a near-identical
// implementation; now one shared fixture).

describe("M9 SSO login — configure OIDC, JIT-provision over a real callback round trip, then flip ssoEnforced", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  // Describe scope: the second test seeds its organisation through these ports, since the first test spends the install's one HTTP claim.
  let tenantProvisioner: PgTenantProvisioner;
  let userRepository: PgUserRepository;
  let passwordHasher: HashWasmPasswordHasher;
  let mockIdp: Awaited<ReturnType<typeof startMockOidcProvider>>;
  // A real IdP echoes the authorize request's nonce; the test copies it here.
  let idTokenNonce: string | undefined;


  const CLIENT_ID = "m9-e2e-client";
  const CLIENT_SECRET = "m9-e2e-client-secret";
  const domain = `m9-sso-${randomUUID()}.test`;
  const employeeEmail = `newhire@${domain}`;
  const employeeSubject = `m9-employee-sub-${randomUUID()}`;
  const adminEmail = `admin-${randomUUID()}@${domain}`;
  const inviteTokens = new Map<string, string>();
  // Who the mock IdP says is signing in.
  let idpClaims = { sub: employeeSubject, email: employeeEmail };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset every integration/E2E suite in this repo applies.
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

    const keys = await generateProviderKeys("m9-key-1");
    // Shaped like a real IdP: endpoints on another origin, its own authorize
    // path, and `client_secret_basic` (no auth methods advertised). The token
    // endpoint accepts any code for the same fixed employee claims.
    mockIdp = await startMockOidcProvider({
      separateEndpointOrigin: true,
      authorizePath: AUTHORIZE_PATH,
      jwksKeys: () => [keys.publicJwk],
      tokenResponse: async (issuerUrl, req) => {
        const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
        if (req.headers.authorization !== expected) {
          return { status: 401, body: { error: "invalid_client" } };
        }
        return {
          status: 200,
          body: { id_token: await signTokenWithRawClaims(keys, issuerUrl, { aud: CLIENT_ID, ...idpClaims, email_verified: true, nonce: idTokenNonce }) },
        };
      },
    });

    // --- accounts/'s real adapters, all sharing one real pg.Pool. ---
    tenantProvisioner = new PgTenantProvisioner(pool, pool);
    userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    passwordHasher = new HashWasmPasswordHasher();
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    const clock = ACCOUNTS_SYSTEM_CLOCK;

    // licensing/'s real managed-mode read side only (this suite never
    // exercises GetLicenseStatus itself, but AccountsServerDeps requires a
    // real instance the same way every other field does — mirrors
    // m4-management-plane.e2e.test.ts's own construction, minus the write
    // side m6-connector-health.e2e.test.ts's own no-op tenantEntitlementWriter
    // already establishes as this repo's precedent for "licensing isn't this
    // file's concern").
    const wikiIngressIssuer = stubWikiIngressIssuer();
    const wikiTenantConfigWriter = stubWikiTenantConfigWriter();

    const registerAccount = new RegisterAccount({ tenantProvisioner, userRepository, passwordHasher, wikiIngressIssuer, wikiTenantConfigWriter, clock });
    const logout = new Logout({ sessionStore });
    const resolveSession = new ResolveSession({ sessionStore, clock });

    // --- spec-sso.md's OIDC surface — real Postgres repositories, real
    // HttpOidcClient (a PERMISSIVE isAllowedIssuerHost, since the mock IdP
    // is bound to 127.0.0.1 — the SAME test-vs-production adapter split
    // oidc-client-http.integration.test.ts's own header comment documents),
    // real AES-256-GCM client-secret cipher. ---
    const oidcConfigRepository = new PgOidcConfigRepository(pool, pool);
    const oidcIdentityRepository = new PgOidcIdentityRepository(pool, pool);
    const oidcLoginAttemptRepository = new PgOidcLoginAttemptRepository(pool, pool);
    const clientSecretCipher = new OidcClientSecretCipher({ key: randomBytes(32) });
    const oidcClient = new HttpOidcClient({ isAllowedIssuerHost: () => Promise.resolve(true), timeoutMs: 5_000 });

    const configureOidc = new ConfigureOidc({ oidcConfigRepository, oidcClient, clientSecretCipher });
    const updateOidcConfig = new UpdateOidcConfig({ oidcConfigRepository, oidcClient, clientSecretCipher });

    const oidcAuthenticationMethod = new OidcAuthenticationMethod({
      oidcConfigRepository,
      clientSecretCipher,
      oidcClient,
      oidcIdentityRepository,
      userRepository,
    });
    const startOidcLogin = new StartOidcLogin({
      oidcClient,
      oidcLoginAttemptRepository,
      secureTokenGenerator,
      clock,
      loginAttemptTtlMs: LOGIN_ATTEMPT_TTL_MS,
      redirectUri: OIDC_REDIRECT_URI,
    });
    const resolveLoginMethod = new ResolveLoginMethod({ oidcConfigRepository, startOidcLogin });
    const completeOidcLogin = new CompleteOidcLogin({
      oidcLoginAttemptRepository,
      oidcAuthenticationMethod,
      oidcConfigRepository,
      sessionStore,
      secureTokenGenerator,
      clock,
      sessionTtlMs: SESSION_TTL_MS,
    });

    // R12 — Login's own ssoEnforced check needs the SAME oidcConfigRepository
    // instance the OIDC-config use cases above share (main.ts's own ordering
    // note: constructed AFTER the sub-gate, referencing it directly).
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS, oidcConfigRepository });

    function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
      return {
        execute: async () => {
          throw new Error(`not exercised by this test: ${label}`);
        },
      };
    }

    const invitationRepository = new PgInvitationRepository(pool, pool);
    const inviteMember = new InviteMember({
      invitationRepository,
      secureTokenGenerator,
      clock,
      invitationTtlMs: SESSION_TTL_MS,
      // The only way out for an invitation token is the email.
      emailSender: { send: async (to, _template, data) => void inviteTokens.set(to, data.token!) },
    });

    const deps: AccountsServerDeps = {
      registerAccount,
      login,
      logout,
      resolveSession,
      inviteMember,
      acceptInvitation: new AcceptInvitation({ invitationRepository, sessionStore, passwordHasher, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS, oidcConfigRepository }),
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
      configureOidc,
      updateOidcConfig,
      // `oidcConfigRouteContext` (accounts-http-server.ts) only wires the four
      // oidc-config routes when ALL FOUR use cases are present — mirrors main.ts's own
      // "all four are always present or all four are always absent"
      // composition-root invariant.
      disableOidc: new DisableOidc({ oidcConfigRepository }),
      getOidcConfig: unexercisedUseCase("getOidcConfig"),
      resolveLoginMethod,
      completeOidcLogin,
      oidcRedirectUri: OIDC_REDIRECT_URI,
      publicSignupEnabled: true,
      getInstallStatus: { execute: async () => ({ claimed: false }) },
      sessionTtlMs: SESSION_TTL_MS,
      trustedProxyHops: 1,
    };

    accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
    const address = accountsServer.server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  });

  afterAll(async () => {
    await accountsServer.close();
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

  it("registers a company, configures OIDC, JIT-provisions a new employee over a real callback round trip, then flips ssoEnforced and blocks password login", async () => {
    // --- Step 1: register a company + admin over the real transport. ---
    const companyKey = `m9-e2e-${randomUUID()}`;
    const adminPassword = "a-strong-test-password-1";

    const claimCsrf = await fetch(new URL("/api/accounts/csrf", baseURL));
    const { csrfToken: claimCsrfToken } = (await claimCsrf.json()) as { csrfToken: string };
    const registerResponse = await fetch(new URL("/api/accounts/register", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: extractCookiePair(claimCsrf, "knowhow_csrf")!, "x-csrf-token": claimCsrfToken },
      body: JSON.stringify({ companyKey, companyName: "M9 SSO E2E Co", adminEmail, adminPassword }),
    });
    expect(registerResponse.status).toBe(201);
    const registered = (await registerResponse.json()) as { userId: string; tenantId: string; role: string };
    const adminSessionCookie = extractCookiePair(registerResponse, "knowhow_session");
    expect(adminSessionCookie).toBeDefined();

    // --- Step 2: admin configures OIDC against the mock IdP. ---
    const configureResponse = await fetch(new URL("/api/accounts/oidc-config", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ issuer: mockIdp.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedEmailDomain: domain }),
    });
    expect(configureResponse.status).toBe(201);
    const configured = (await configureResponse.json()) as { oidcConfig: { hasBeenUsedSuccessfully: boolean; ssoEnforced: boolean } };
    expect(configured.oidcConfig.hasBeenUsedSuccessfully).toBe(false);
    expect(configured.oidcConfig.ssoEnforced).toBe(false);

    // --- Step 3: the new employee's email resolves to SSO (R7). ---
    const loginMethodResponse = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent(employeeEmail)}`, baseURL));
    expect(loginMethodResponse.status).toBe(200);
    const loginMethod = (await loginMethodResponse.json()) as { method: string; startUrl?: string };
    expect(loginMethod.method).toBe("sso");
    expect(loginMethod.startUrl).toEqual(expect.any(String));

    // --- Step 4: follow the real authorize URL, as a browser would, and take
    // `state` from the IdP's redirect back. ---
    const authorizeUrl = new URL(loginMethod.startUrl!);
    expect(authorizeUrl.origin).toBe(mockIdp.endpointsUrl);
    expect(authorizeUrl.pathname).toBe(AUTHORIZE_PATH);
    const authorizeResponse = await fetch(authorizeUrl, { redirect: "manual" });
    expect(authorizeResponse.status).toBe(302);
    const idpRedirect = new URL(authorizeResponse.headers.get("location")!);
    const state = idpRedirect.searchParams.get("state");
    expect(state).toEqual(expect.any(String));

    idTokenNonce = authorizeUrl.searchParams.get("nonce") ?? undefined;
    expect(idTokenNonce).toEqual(expect.any(String));
    const bindingCookie = loginMethodResponse.headers.get("set-cookie")?.split(";")[0];
    expect(bindingCookie).toMatch(/^knowhow_sso_[0-9a-f]{16}=./);
    const callbackUrl = new URL(`${idpRedirect.pathname}${idpRedirect.search}`, baseURL);

    // D5: the same callback from a browser without the cookie mints nothing.
    const forged = await fetch(callbackUrl, { redirect: "manual" });
    expect(forged.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    expect(extractCookiePair(forged, "knowhow_session")).toBeUndefined();

    // --- Step 5: complete the real callback round trip — real code
    // exchange, real JWKS signature verification, real JIT provisioning. ---
    const callbackResponse = await fetch(callbackUrl, { redirect: "manual", headers: { cookie: bindingCookie! } });
    expect(callbackResponse.status).toBe(302);
    expect(callbackResponse.headers.get("location")).toBe("/admin");
    const employeeSessionCookie = extractCookiePair(callbackResponse, "knowhow_session");
    expect(employeeSessionCookie).toBeDefined();

    // --- Step 6: JIT provisioning created the user (role: member) — the
    // session cookie the callback minted authenticates a subsequent request,
    // proving both the provisioned role and that the session is real. ---
    const sessionResponse = await fetch(new URL("/api/accounts/session", baseURL), { headers: { cookie: employeeSessionCookie! } });
    expect(sessionResponse.status).toBe(200);
    const session = (await sessionResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(session.role).toBe("member");
    expect(session.tenantId).toBe(registered.tenantId);

    // --- Step 6b: the admin, who registered with a password, signs in by SSO
    // and is the same user with the same role and tenant (D3). ---
    idpClaims = { sub: `m9-admin-sub-${randomUUID()}`, email: adminEmail };
    const adminMethod = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent(adminEmail)}`, baseURL));
    const adminAuthorizeUrl = new URL(((await adminMethod.json()) as { startUrl: string }).startUrl);
    idTokenNonce = adminAuthorizeUrl.searchParams.get("nonce") ?? undefined;
    const adminRedirect = new URL((await fetch(adminAuthorizeUrl, { redirect: "manual" })).headers.get("location")!);
    const adminCallback = await fetch(new URL(`${adminRedirect.pathname}${adminRedirect.search}`, baseURL), {
      redirect: "manual",
      headers: { cookie: adminMethod.headers.get("set-cookie")!.split(";")[0]! },
    });
    expect(adminCallback.headers.get("location")).toBe("/admin");
    const adminSsoSession = await fetch(new URL("/api/accounts/session", baseURL), {
      headers: { cookie: extractCookiePair(adminCallback, "knowhow_session")! },
    });
    expect(await adminSsoSession.json()).toMatchObject({ userId: registered.userId, tenantId: registered.tenantId, role: "admin" });

    // --- Step 6c: an invited address with no account signs in by SSO and
    // gets the invitation's role, not the JIT default. ---
    // A second client address, so these requests do not spend the per-IP auth
    // budget the rest of this scenario runs on.
    const otherIp = { "x-forwarded-for": "203.0.113.7" };
    const invitedEmail = `invited-${randomUUID()}@${domain}`;
    const inviteCsrf = await fetch(new URL("/api/accounts/csrf", baseURL), { headers: otherIp });
    const inviteCsrfToken = ((await inviteCsrf.json()) as { csrfToken: string }).csrfToken;
    const inviteResponse = await fetch(new URL("/api/accounts/members/invite", baseURL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...otherIp,
        cookie: `${adminSessionCookie!}; ${extractCookiePair(inviteCsrf, "knowhow_csrf")!}`,
        "x-csrf-token": inviteCsrfToken,
      },
      body: JSON.stringify({ email: invitedEmail, role: "admin" }),
    });
    expect(inviteResponse.status).toBe(201);
    idpClaims = { sub: `m9-invited-sub-${randomUUID()}`, email: invitedEmail };
    const invitedMethod = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent(invitedEmail)}`, baseURL), { headers: otherIp });
    const invitedAuthorizeUrl = new URL(((await invitedMethod.json()) as { startUrl: string }).startUrl);
    idTokenNonce = invitedAuthorizeUrl.searchParams.get("nonce") ?? undefined;
    const invitedRedirect = new URL((await fetch(invitedAuthorizeUrl, { redirect: "manual" })).headers.get("location")!);
    const invitedCallback = await fetch(new URL(`${invitedRedirect.pathname}${invitedRedirect.search}`, baseURL), {
      redirect: "manual",
      headers: { ...otherIp, cookie: invitedMethod.headers.get("set-cookie")!.split(";")[0]! },
    });
    const invitedSession = await fetch(new URL("/api/accounts/session", baseURL), {
      headers: { cookie: extractCookiePair(invitedCallback, "knowhow_session")! },
    });
    expect(await invitedSession.json()).toMatchObject({ tenantId: registered.tenantId, role: "admin" });

    // --- Step 7: admin flips ssoEnforced — now succeeds, R11's guard is
    // satisfied by Step 5's completed login (CompleteOidcLogin flips
    // has_been_used_successfully on its first success). ---
    const enforceResponse = await fetch(new URL("/api/accounts/oidc-config", baseURL), {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ issuer: mockIdp.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedEmailDomain: domain, ssoEnforced: true }),
    });
    expect(enforceResponse.status).toBe(200);
    const enforced = (await enforceResponse.json()) as { oidcConfig: { ssoEnforced: boolean; hasBeenUsedSuccessfully: boolean } };
    expect(enforced.oidcConfig.hasBeenUsedSuccessfully).toBe(true);
    expect(enforced.oidcConfig.ssoEnforced).toBe(true);

    // --- Step 8: a direct password-login attempt for the ADMIN (same
    // tenant — R12's check is per-tenant, not per-domain) now fails, even
    // with the SAME correct password that worked at registration in Step 1.
    // Observed as the generic 401 every LoginResult failure reason already
    // collapses to at this boundary (auth-handlers.ts's own header comment
    // on handleLogin) — the `sso_required` REASON itself is asserted by
    // login.test.ts's own R12 unit suite, not re-derived from an opaque
    // wire response here (rule-testing rule 9). ---
    const csrfResponse = await fetch(new URL("/api/accounts/csrf", baseURL));
    const csrfBody = (await csrfResponse.json()) as { csrfToken: string };
    const csrfCookie = extractCookiePair(csrfResponse, "knowhow_csrf");

    const blockedLoginResponse = await fetch(new URL("/api/accounts/login", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: csrfCookie!, "x-csrf-token": csrfBody.csrfToken },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    expect(blockedLoginResponse.status).toBe(401);
    expect(await blockedLoginResponse.json()).toEqual({ error: "unauthenticated" });
  });

  it("keeps password accept and login closed while SSO is required, and reopens them when it is lifted or disabled", async () => {
    const companyDomain = `m9-lifecycle-${randomUUID()}.test`;
    const owner = `owner@${companyDomain}`;
    const invitee = `invitee@${companyDomain}`;
    const password = "a-strong-test-password-1";

    // A fresh client address per call, and a fresh email per routing question (routing is by
    // domain), so the auth rate limits are not the subject here.
    let client = 0;
    function call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
      return fetch(new URL(path, baseURL), {
        method: init.method ?? (init.body ? "POST" : "GET"),
        redirect: "manual",
        headers: { "x-forwarded-for": `198.51.100.${++client}`, "content-type": "application/json", ...init.headers },
        body: init.body ? JSON.stringify(init.body) : undefined,
      });
    }
    async function csrfHeaders(cookie = ""): Promise<Record<string, string>> {
      const response = await call("/api/accounts/csrf");
      const { csrfToken } = (await response.json()) as { csrfToken: string };
      return { cookie: `${cookie}; ${extractCookiePair(response, "knowhow_csrf")!}`, "x-csrf-token": csrfToken };
    }
    const loginMethod = async (email: string) => call(`/api/accounts/login-method?email=${encodeURIComponent(email)}`);
    const passwordLogin = async (email: string) => call("/api/accounts/login", { body: { email, password }, headers: await csrfHeaders() });
    const accept = () => call("/api/accounts/invitations/accept", { body: { token: inviteTokens.get(invitee), password } });
    /** Starts an attempt and visits the IdP; returns the callback path and the browser's binding cookie. */
    async function startSso(email: string): Promise<{ path: string; cookie: string }> {
      const started = await loginMethod(email);
      const authorizeUrl = new URL(((await started.json()) as { startUrl: string }).startUrl);
      idTokenNonce = authorizeUrl.searchParams.get("nonce") ?? undefined;
      const back = new URL((await fetch(authorizeUrl, { redirect: "manual" })).headers.get("location")!);
      return { path: `${back.pathname}${back.search}`, cookie: started.headers.get("set-cookie")!.split(";")[0]! };
    }

    // The first test spent the install's one claim; seed this organisation through the ports.
    const { tenant } = await tenantProvisioner.provision({ key: `m9-lifecycle-${randomUUID()}`, name: "M9 Lifecycle Co" });
    await userRepository.insert({ tenantId: tenant.id, email: owner, passwordHash: await passwordHasher.hash(password), role: "admin" });
    const admin = extractCookiePair(await passwordLogin(owner), "knowhow_session")!;
    const config = { issuer: mockIdp.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedEmailDomain: companyDomain };
    expect((await call("/api/accounts/oidc-config", { body: config, headers: { cookie: admin } })).status).toBe(201);
    expect((await call("/api/accounts/members/invite", { body: { email: invitee, role: "member" }, headers: await csrfHeaders(admin) })).status).toBe(201);

    // The IdP refuses: back to the login page, and the attempt cannot be finished afterwards.
    const refused = await startSso(`denied@${companyDomain}`);
    const state = new URL(refused.path, baseURL).searchParams.get("state")!;
    const denied = await call(`/api/accounts/sso/callback?error=access_denied&state=${state}`, { headers: { cookie: refused.cookie } });
    expect(denied.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    const late = await call(refused.path, { headers: { cookie: refused.cookie } });
    expect(late.headers.get("location")).toBe("/admin/login?ssoError=sign_in_failed");
    expect(extractCookiePair(late, "knowhow_session")).toBeUndefined();

    // Enforcement needs one real sign-in first.
    const enforce = (ssoEnforced: boolean) => call("/api/accounts/oidc-config", { method: "PUT", body: { ...config, ssoEnforced }, headers: { cookie: admin } });
    const premature = await enforce(true);
    expect(premature.status).toBe(400);
    expect(await premature.json()).toEqual({ error: "sso_enforcement_not_allowed", field: "ssoEnforced" });
    idpClaims = { sub: `m9-owner-sub-${randomUUID()}`, email: owner };
    const signIn = await startSso(owner);
    expect((await call(signIn.path, { headers: { cookie: signIn.cookie } })).headers.get("location")).toBe("/admin");
    expect((await enforce(true)).status).toBe(200);

    // Required: no password accept, no password login, no "use password instead".
    const blocked = await accept();
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "sso_required" });
    expect((await passwordLogin(owner)).status).toBe(401);
    expect(await (await loginMethod(`probe1@${companyDomain}`)).json()).toMatchObject({ method: "sso", passwordAllowed: false });

    // Lifted: the same invitation is still good and passwords work again.
    expect((await enforce(false)).status).toBe(200);
    expect(await (await loginMethod(`probe2@${companyDomain}`)).json()).toMatchObject({ method: "sso", passwordAllowed: true });
    expect((await accept()).status).toBe(200);
    expect((await passwordLogin(invitee)).status).toBe(200);

    // Disabled (R13): an attempt already at the IdP is refused and the email routes to password.
    // Enforced again first, so that disabling is what reopens password login.
    expect((await enforce(true)).status).toBe(200);
    expect((await passwordLogin(owner)).status).toBe(401);
    const inFlight = await startSso(`late@${companyDomain}`);
    expect((await call("/api/accounts/oidc-config/disable", { method: "POST", headers: { cookie: admin } })).status).toBe(204);
    const afterDisable = await call(inFlight.path, { headers: { cookie: inFlight.cookie } });
    expect(afterDisable.headers.get("location")).toBe("/admin/login?ssoError=idp_unavailable");
    expect(await (await loginMethod(`probe3@${companyDomain}`)).json()).toEqual({ method: "password" });
    expect((await passwordLogin(owner)).status).toBe(200);
  });
});

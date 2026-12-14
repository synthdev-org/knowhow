// The FOURTH system E2E (docs/plans/plan-management-plane.md WP11 — "The
// system E2E, then retirement of the flow test"), named `m4-management-plane`
// following the sequential-count convention m3-wiki-live-view.e2e.test.ts's
// own header comment established ("this being the THIRD E2E test file added
// to the suite ... not a reuse of that milestone name"): the fourth E2E file
// this suite gains.
//
// This test proves accounts/'s real HTTP transport (`createAccountsServer`,
// WP1-WP5) against real Postgres end to end, superseding the old flow test
// (`accounts-management.integration.test.ts`, deleted in this same change per
// WP11's own instruction — "duplicate coverage of one scenario at two levels
// is a rule-testing red flag"). Mirrors m3-wiki-live-view.e2e.test.ts's
// pattern exactly: compose the real adapters inline against compose
// Postgres, drop and re-run migrations in `beforeAll` via
// `support/schema-reset.ts`, build the real use cases, stand up the real
// `createAccountsServer` on `listen(0, "127.0.0.1")`, and drive it ONLY via
// `fetch` against real HTTP (rule-testing rule 8) — never reach into
// internals.
//
// Token capture (plan §2 D15): a `CapturingEmailSender` (implements
// `accounts/domain/email-sender.ts`'s `send(to, template, data)`, appending
// to an in-memory array) stands in for the real `EmailSender` when composing
// `InviteMember`/`RequestPasswordReset` — the invitation token is read back
// from the captured `data`, never from the database or logs. This replaces
// the old flow test's `CapturingSecureTokenGenerator` seam — the `EmailSender`
// boundary is the public-delivery-channel equivalent now that tokens travel
// by email (this file's own header comment on that old test explains why).
//
// Scenario (the Stage-A-buildable subset of spec-accounts' narrative, per
// WP11's brief): register a company -> fetch CSRF -> as admin, invite a
// teammate (role "member") -> accept the invitation via the captured token
// -> log in as the teammate over the real /login route -> confirm a
// member-role mutation attempt (`POST /api/accounts/members/invite`) gets
// `403` -> as admin, issue an API key (assert the raw token is present
// exactly once in the response) -> revoke it -> `GET /api/accounts/api-keys`
// shows it revoked. The webhook-container routes are Stage C (out of scope)
// — not built, not stubbed, not exercised here.
//
// SECOND SCENARIO (plan-deliver-licensing.md §9 scenario 7, Phase 3):
// registration's step-4 trial grant is observable through the real
// `GET /api/accounts/license` route. Everything on BOTH sides of that
// scenario is real against the same Postgres — see the licensing/ bullet
// below; the hand-built `tenantEntitlementWriter`/`licenseStatusProvider`
// fakes this file used to carry (with a comment saying licensing/ was out of
// its scope) are gone.
//
// Real dependencies throughout (no fakes/mocks anywhere in this file, save
// the `CapturingEmailSender` — the D15-sanctioned public-delivery-channel
// seam, exactly analogous to how M1-M3 stub only the external network edge
// — and the licensing-side `Clock`, a domain port deliberately made
// controllable so the trial's 14-day window can be observed without a
// sleep-based wait, per rule-testing rule 6):
//   - REAL Postgres 16 (docker compose `postgres` service).
//   - REAL `accounts/`'s `PgUserRepository`/`PgInvitationRepository`/
//     `PgSessionStore`/`PgPasswordResetRepository`, `HashWasmPasswordHasher`,
//     `CryptoSecureTokenGenerator`, `SYSTEM_CLOCK`.
//   - REAL `tenancy/`'s `PgTenantProvisioner`.
//   - REAL `identity/`'s `PgApiKeyIssuer`/`PgApiKeyLister`/`PgApiKeyRevoker`.
//   - REAL `licensing/`'s `PostgresTenantLicenseStore` +
//     `TenantEntitlementWriterImpl` (the write side registration calls) and
//     `ManagedTenantSource` + `LicenseStatusProviderImpl` (the read side
//     `GetLicenseStatus` calls) — the exact managed-mode composition
//     apps/server/src/main.ts d.2b builds, sharing one real `pg.Pool`.
//   - REAL `accounts/`'s own HTTP transport (`createAccountsServer`) driven
//     over a real TCP socket via `fetch`.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  AcceptInvitation,
  ChangeRole,
  createAccountsServer,
  CreateAccountWebhookContainer,
  CryptoSecureTokenGenerator,
  DisableAccountWebhookContainer,
  GetAccountWebhookContainerHealth,
  GetLicenseStatus,
  HashWasmPasswordHasher,
  InviteMember,
  IssueAccountApiKey,
  IssueWebhookToken,
  ListAccountApiKeys,
  ListMembers,
  ListWebhookTokens,
  Login,
  Logout,
  PgInvitationRepository,
  PgPasswordResetRepository,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  RemoveMember,
  RequestPasswordReset,
  ResetPassword,
  ResolveSession,
  RevokeAccountApiKey,
  RevokeInvitation,
  RevokeWebhookToken,
  SYSTEM_CLOCK,
  UpdateAccountWebhookContainer,
  type AccountsServerDeps,
  type EmailSender,
} from "@knowhow/accounts";
import {
  GetWebhookContainerHealth,
  WebhookContainerAdminService,
  WebhookSigningSecretCipher,
  PgWebhookContainerStore,
} from "@knowhow/connectors-webhook";
import {
  PgApiKeyIssuer,
  PgApiKeyLister,
  PgApiKeyRevoker,
  PgWebhookTokenIssuer,
  PgWebhookTokenLister,
  PgWebhookTokenRevoker,
  PgWikiIngressIssuer,
  PgWikiIngressStore,
  WikiRequestResolver,
} from "@knowhow/identity";
import {
  LicenseStatusProviderImpl,
  ManagedTenantSource,
  PostgresTenantLicenseStore,
  TenantEntitlementWriterImpl,
  type Clock as LicensingClock,
} from "@knowhow/licensing";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";
import { PgStructureStore } from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SESSION_TTL_MS = 60 * 60 * 1000;
const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

/** spec-licensing.md Decision 5's trial window — the same 14 days
 * `RegisterAccount`'s own `TRIAL_DURATION_MS` uses, restated here so this
 * test asserts against the spec'd number rather than importing accounts/'s
 * private constant. */
const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;
/** `deriveLicenseStatus`'s 30-day warning window (Decision 3), likewise
 * restated rather than imported — `WARNING_WINDOW_MS` is exported, but
 * pinning the literal here is what makes this test fail loudly if the spec'd
 * number ever silently changes. */
const WARNING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** A real (non-zero) TTL for `ManagedTenantSource`'s cache, so the cache
 * code path is genuinely exercised rather than disabled — small enough that
 * it never masks the deliberate multi-day clock advance the trial assertion
 * below performs. */
const LICENSE_STATUS_CACHE_TTL_MS = 50;
const LICENSE_STATUS_STALE_ON_ERROR_MS = 50;

/**
 * The D15 seam: a fake `EmailSender` (a real port, faked at the boundary per
 * architecture rule 3 — never a change to any shipped file) that records
 * every send in-memory instead of delivering anything. `InviteMember`'s own
 * return value is deliberately just `{ invitationId }` — the invite email is
 * the only channel the raw token should travel over in a real deployment —
 * so this is the ONLY way this test can observe the token, exactly mirroring
 * how the real transport's own login/register flows never expose it either.
 */
class CapturingEmailSender implements EmailSender {
  readonly sent: Array<{ to: string; template: "invitation" | "password_reset"; data: Record<string, string> }> = [];

  async send(to: string, template: "invitation" | "password_reset", data: Record<string, string>): Promise<void> {
    this.sent.push({ to, template, data });
  }
}

/** Pulls the `name=value` pair (dropping every attribute) out of a real
 * response's `set-cookie` header, so a later real request can hand it back
 * on its own `Cookie` header — exactly what a browser does, done by hand
 * since `fetch()` has no cookie jar of its own (mirrors
 * accounts-http-server.integration.test.ts's own `extractCookiePair`). */
function extractCookiePair(response: Response, name: string): string | undefined {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return undefined;
  }
  const pair = raw.split(";")[0]?.trim();
  return pair?.startsWith(`${name}=`) ? pair : undefined;
}

describe("M4 management plane — register, invite, accept, login, the member-role 403 boundary, and API-key issue/revoke over real HTTP", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  const capturingEmailSender = new CapturingEmailSender();

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  // Hoisted to describe scope (rather than left local to beforeAll) so the
  // new wiki-provisioning test below can reuse the SAME real
  // PgTenantResolver instance to construct its own WikiRequestResolver.
  let wikiTenantResolver: PgTenantResolver;

  // The ONE controllable seam on licensing/'s side: its `Clock` domain port.
  // Everything else (store, writer, source, provider) is the real production
  // class against real Postgres. A trial's defining characteristic is a date
  // 14 days out, and `LicenseStatus`'s `valid` variant is deliberately
  // opaque (`{ state: "valid" }` — no dates), so the only way to observe
  // WHICH date was persisted through the real `GET /api/accounts/license`
  // surface is to move licensing/'s clock past it and read the resulting
  // `warning`. rule-testing rule 6 mandates exactly this (a fake clock, not
  // a sleep); rule 8 is respected because the observation still happens
  // purely over real HTTP — no test ever reads `licensing.tenant_state`.
  let licensingNow = new Date();
  const licensingClock: LicensingClock = { now: () => licensingNow };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset every integration/E2E suite in this repo applies
    // — see support/schema-reset.ts for the full rationale. `runMigrations`
    // walks the FULL module graph (not just accounts/'s own migration), so
    // the public-schema tables other modules own (indexing/llm-usage/
    // connectors-runtime — schema-reset.ts's own "NOT covered here" note)
    // are dropped alongside the schema-scoped modules, mirroring every other
    // suite in this repo that calls the real, tracked `runMigrations`
    // (m3-wiki-live-view.e2e.test.ts, the old accounts-management.integration
    // .test.ts this file supersedes).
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

    // --- Real dependencies constructed inline, mirroring M2/M3's own
    // "new ProvisionTenant(...)"/"new IssueApiKey(...)" style. ---
    const tenantProvisioner = new PgTenantProvisioner(pool);

    // `pool` (a real `pg.Pool`) satisfies BOTH the bootstrapping-resolution
    // `PgClient` shape (a bare `query()`) and the management-path `PgPool`
    // shape (`connect()` returning a releasable, query-capable connection) —
    // structurally, not by any special-casing in this test (same as the old
    // flow test's own comment on this point).
    const userRepository = new PgUserRepository(pool, pool);
    const invitationRepository = new PgInvitationRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordResetRepository = new PgPasswordResetRepository(pool, pool);

    const passwordHasher = new HashWasmPasswordHasher();
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    const clock = SYSTEM_CLOCK;

    const apiKeyIssuer = new PgApiKeyIssuer(pool);
    const apiKeyLister = new PgApiKeyLister(pool);
    const apiKeyRevoker = new PgApiKeyRevoker(pool);

    // licensing/'s REAL managed-mode composition (plan-deliver-licensing.md
    // Phase 3, §9 scenario 7) — the exact four-object shape
    // apps/server/src/main.ts's d.2b `LICENSING_MODE === "managed"` branch
    // builds, all sharing the one `pool` above, so the write side
    // (`RegisterAccount` -> `TenantEntitlementWriterImpl.grantTrial`) and the
    // read side (`GetLicenseStatus` -> `LicenseStatusProviderImpl` ->
    // `ManagedTenantSource` -> `PostgresTenantLicenseStore`) meet in real
    // `licensing.tenant_state` rows, not in a hand-built fake.
    const tenantLicenseStore = new PostgresTenantLicenseStore(pool);
    const tenantEntitlementWriter = new TenantEntitlementWriterImpl(pool, tenantLicenseStore);
    const licenseStatusProvider = new LicenseStatusProviderImpl({
      licenseSource: new ManagedTenantSource({
        tenantLicenseStore,
        clock: licensingClock,
        cacheTtlMs: LICENSE_STATUS_CACHE_TTL_MS,
        staleOnErrorMs: LICENSE_STATUS_STALE_ON_ERROR_MS,
      }),
      clock: licensingClock,
    });

    // plan-fix-wiki-ingress-provision.md Phase 2 — the REAL identity/wiki
    // adapters (not the minimal inline fakes used by the other broken
    // RegisterAccount call sites elsewhere in this app), because this file's
    // own new test below proves the cross-module wiring actually works end
    // to end via a real WikiRequestResolver. Mirrors
    // m3-wiki-live-view.e2e.test.ts's own construction of PgStructureStore
    // and PgTenantResolver exactly.
    wikiTenantResolver = new PgTenantResolver(pool);
    const wikiIngressIssuer = new PgWikiIngressIssuer(pool);
    const wikiTenantConfigWriter = new PgStructureStore({ default: pool }, wikiTenantResolver);

    const registerAccount = new RegisterAccount({
      tenantProvisioner,
      userRepository,
      passwordHasher,
      tenantEntitlementWriter,
      clock,
      wikiIngressIssuer,
      wikiTenantConfigWriter,
    });
    const getLicenseStatus = new GetLicenseStatus({ licenseStatusProvider });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS });
    const logout = new Logout({ sessionStore });
    const resolveSession = new ResolveSession({ sessionStore, clock });
    const inviteMember = new InviteMember({
      invitationRepository,
      secureTokenGenerator,
      clock,
      invitationTtlMs: INVITATION_TTL_MS,
      emailSender: capturingEmailSender,
    });
    const acceptInvitation = new AcceptInvitation({
      invitationRepository,
      userRepository,
      sessionStore,
      passwordHasher,
      secureTokenGenerator,
      clock,
      sessionTtlMs: SESSION_TTL_MS,
    });
    const listMembers = new ListMembers({ userRepository });
    const changeRole = new ChangeRole({ userRepository });
    const removeMember = new RemoveMember({ userRepository, sessionStore });
    const revokeInvitation = new RevokeInvitation({ invitationRepository });
    const requestPasswordReset = new RequestPasswordReset({
      userRepository,
      passwordResetRepository,
      secureTokenGenerator,
      clock,
      passwordResetTtlMs: PASSWORD_RESET_TTL_MS,
      emailSender: capturingEmailSender,
    });
    const resetPassword = new ResetPassword({ passwordResetRepository, userRepository, passwordHasher, sessionStore, clock });
    const issueAccountApiKey = new IssueAccountApiKey({ apiKeyIssuer });
    const listAccountApiKeys = new ListAccountApiKeys({ apiKeyLister });
    const revokeAccountApiKey = new RevokeAccountApiKey({ apiKeyRevoker });

    // spec-webhook-connector.md's six management-plane wrappers — this
    // suite never exercises the webhook routes (that's
    // webhook-connector-composition.integration.test.ts's job), but
    // AccountsServerDeps requires real instances the same way every other
    // field here is real, not faked (this file's own header comment: "the
    // same object apps/server/src/main.ts would wire").
    const webhookContainerAdmin = new WebhookContainerAdminService({
      webhookContainerStore: new PgWebhookContainerStore(pool),
      // plan-webhook-completion.md Phase 2 — this suite never exercises a
      // container's signing-secret fields, but the real production
      // dependency shape still requires a real cipher instance (mirrors this
      // block's own "real instances the same way every other field here is
      // real, not faked" convention).
      signingSecretCipher: new WebhookSigningSecretCipher({ key: Buffer.alloc(32, 4) }),
    });
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool);
    const webhookTokenLister = new PgWebhookTokenLister(pool);
    const webhookTokenRevoker = new PgWebhookTokenRevoker(pool);
    const createAccountWebhookContainer = new CreateAccountWebhookContainer({ webhookContainerAdmin });
    const updateAccountWebhookContainer = new UpdateAccountWebhookContainer({ webhookContainerAdmin });
    const disableAccountWebhookContainer = new DisableAccountWebhookContainer({ webhookContainerAdmin });
    const issueAccountWebhookToken = new IssueWebhookToken({ webhookTokenIssuer });
    const listAccountWebhookTokens = new ListWebhookTokens({ webhookTokenLister });
    const revokeAccountWebhookToken = new RevokeWebhookToken({ webhookTokenRevoker });
    // This suite never exercises the health route — minimal fakes satisfy
    // the ports without needing a real PgPushInboxStore/PgManifestReconciliationStore
    // or their own migrations.
    const getWebhookContainerHealth = new GetWebhookContainerHealth({
      webhookContainerStore: new PgWebhookContainerStore(pool),
      pushInboxStore: { countParked: async () => 0 },
      manifestReconciliationStore: { countQuarantined: async () => 0 },
    });
    const getAccountWebhookContainerHealth = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth });

    // spec-reconciliation.md decision 7's three thin wrappers
    // (ListConflicts/DismissConflict/RevertResolution) — like the webhook
    // health path just above, this suite's scenario (Stage-A account
    // lifecycle + Stage-B licensing trial) never exercises the conflicts
    // routes, so a minimal stub satisfies `AccountsServerDeps` without
    // standing up a real `ConflictAdmin` (which would need indexing/'s own
    // Postgres schema + a `TenantResolver` this file otherwise has no
    // reason to construct) — mirrors accounts-http-server.test.ts's own
    // `unexercisedUseCase` convention.
    function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
      return {
        execute: async () => {
          throw new Error(`not exercised by this test: ${label}`);
        },
      };
    }
    const listConflicts = unexercisedUseCase("listConflicts");
    const dismissConflict = unexercisedUseCase("dismissConflict");
    const revertResolution = unexercisedUseCase("revertResolution");
    // docs/plans/plan-oidc-machine-credentials.md Phase 3 — same "this suite
    // never exercises this route" stub convention as the conflicts trio
    // above.
    const registerAccountOAuthClient = unexercisedUseCase("registerAccountOAuthClient");
    const listAccountOAuthClients = unexercisedUseCase("listAccountOAuthClients");
    const revokeAccountOAuthClient = unexercisedUseCase("revokeAccountOAuthClient");
    // docs/specs/spec-connector-health.md Decision 1/2 — same "this suite
    // never exercises this route" stub convention as the conflicts trio
    // above.
    const getConnectorHealth = unexercisedUseCase("getConnectorHealth");
    const getWebhookHealth = unexercisedUseCase("getWebhookHealth");
    // docs/plans/plan-improve-code-indexing.md Phase 3 — same "this suite
    // never exercises this route" stub convention as the pair immediately
    // above.
    const getEnrichmentLayerConfig = unexercisedUseCase("getEnrichmentLayerConfig");
    const updateEnrichmentLayerConfig = unexercisedUseCase("updateEnrichmentLayerConfig");
    // docs/specs/spec-manage-confluence-index.md Decision 3 (plan-manage-
    // confluence-index.md WP3) — same "this suite never exercises this
    // route" stub convention as the pair immediately above.
    const getConfluencePageReport = unexercisedUseCase("getConfluencePageReport");
    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-
    // connector-health.md WP5) — same "this suite never exercises this
    // route" stub convention as the pair immediately above.
    const retryAccountConnectorSync = unexercisedUseCase("retryAccountConnectorSync");
    const clearAccountConnectorQuarantine = unexercisedUseCase("clearAccountConnectorQuarantine");
    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-
    // connector-health.md WP6) — same "this suite never exercises this
    // route" stub convention as the pair immediately above.
    const redeliverAccountParkedEvents = unexercisedUseCase("redeliverAccountParkedEvents");

    // --- The REAL accounts/ HTTP transport (the same object
    // apps/server/src/main.ts would wire), constructed here directly so this
    // test can drive the real socket — accounts/ has no composition-root
    // wiring of its own yet (Stage A). trustedProxyHops: 0 — local dev, no
    // proxy in front of this test's own socket (accounts.config.ts's own
    // documented local-dev value). ---
    const deps: AccountsServerDeps = {
      registerAccount,
      login,
      logout,
      resolveSession,
      inviteMember,
      acceptInvitation,
      listMembers,
      changeRole,
      removeMember,
      revokeInvitation,
      requestPasswordReset,
      resetPassword,
      issueAccountApiKey,
      listAccountApiKeys,
      revokeAccountApiKey,
      registerAccountOAuthClient,
      listAccountOAuthClients,
      revokeAccountOAuthClient,
      createAccountWebhookContainer,
      updateAccountWebhookContainer,
      disableAccountWebhookContainer,
      issueAccountWebhookToken,
      listAccountWebhookTokens,
      revokeAccountWebhookToken,
      getAccountWebhookContainerHealth,
      getLicenseStatus,
      licenseStatusProvider,
      listConflicts,
      dismissConflict,
      revertResolution,
      getConnectorHealth,
      getWebhookHealth,
      getEnrichmentLayerConfig,
      updateEnrichmentLayerConfig,
      getConfluencePageReport,
      retryAccountConnectorSync,
      clearAccountConnectorQuarantine,
      redeliverAccountParkedEvents,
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
    const address = accountsServer.server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  });

  afterAll(async () => {
    await accountsServer.close();
    // Restores the "database ends empty" invariant every integration/E2E
    // suite in this repo relies on (see support/schema-reset.ts) — symmetric
    // with beforeAll's own extra-table cleanup above.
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

  it("registers a company, invites+accepts a teammate, enforces the member-role 403 boundary, and issues/revokes an API key — all over real HTTP", async () => {
    // --- Step 1: register a company over the real transport. ---
    const companyKey = `m4-e2e-${randomUUID()}`;
    const adminEmail = `admin-${randomUUID()}@m4-e2e.test`;
    const adminPassword = "a-strong-test-password-1";

    const registerResponse = await fetch(new URL("/api/accounts/register", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ companyKey, companyName: "M4 E2E Co", adminEmail, adminPassword }),
    });
    expect(registerResponse.status).toBe(201);
    const registered = (await registerResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(registered.role).toBe("admin");
    const adminSessionCookie = extractCookiePair(registerResponse, "knowhow_session");
    expect(adminSessionCookie).toBeDefined();

    // --- Step 2: fetch CSRF (needed for the explicit /login call below). ---
    const csrfResponse = await fetch(new URL("/api/accounts/csrf", baseURL));
    expect(csrfResponse.status).toBe(200);
    const csrfBody = (await csrfResponse.json()) as { csrfToken: string };
    const csrfCookie = extractCookiePair(csrfResponse, "knowhow_csrf");
    expect(csrfCookie).toBeDefined();

    // --- Step 3: as admin, invite a teammate with role "member". ---
    const teammateEmail = `teammate-${randomUUID()}@m4-e2e.test`;
    const inviteResponse = await fetch(new URL("/api/accounts/members/invite", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ email: teammateEmail, role: "member" }),
    });
    expect(inviteResponse.status).toBe(201);
    const invited = (await inviteResponse.json()) as { invitationId: string };
    expect(invited.invitationId).toEqual(expect.any(String));

    // Read the raw invite token back from the captured EmailSender data —
    // never from the database or logs (D15).
    const capturedInvite = capturingEmailSender.sent.find((entry) => entry.template === "invitation" && entry.to === teammateEmail);
    expect(capturedInvite).toBeDefined();
    const inviteToken = capturedInvite!.data.token;
    expect(inviteToken).toEqual(expect.any(String));

    // --- Step 4: accept the invitation via the captured token. ---
    const teammatePassword = "another-strong-test-password-2";
    const acceptResponse = await fetch(new URL("/api/accounts/invitations/accept", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: inviteToken, password: teammatePassword }),
    });
    expect(acceptResponse.status).toBe(200);
    const accepted = (await acceptResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(accepted.role).toBe("member");
    expect(accepted.tenantId).toBe(registered.tenantId);

    // --- Step 5: log in as the teammate over the real /login route (its own
    // fresh CSRF handshake — a CSRF cookie/token is single-use in intent, so
    // mint a new one rather than reusing Step 2's). ---
    const teammateCsrfResponse = await fetch(new URL("/api/accounts/csrf", baseURL));
    const teammateCsrfBody = (await teammateCsrfResponse.json()) as { csrfToken: string };
    const teammateCsrfCookie = extractCookiePair(teammateCsrfResponse, "knowhow_csrf");
    expect(teammateCsrfCookie).toBeDefined();

    const loginResponse = await fetch(new URL("/api/accounts/login", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: teammateCsrfCookie!, "x-csrf-token": teammateCsrfBody.csrfToken },
      body: JSON.stringify({ email: teammateEmail, password: teammatePassword }),
    });
    expect(loginResponse.status).toBe(200);
    const loggedIn = (await loginResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(loggedIn.role).toBe("member");
    const teammateSessionCookie = extractCookiePair(loginResponse, "knowhow_session");
    expect(teammateSessionCookie).toBeDefined();

    // --- Step 6: a member-role mutation attempt (POST /members/invite) is
    // rejected with 403 — proves the CASL boundary is enforced over real
    // HTTP, not just at the use-case layer. ---
    const forbiddenInviteResponse = await fetch(new URL("/api/accounts/members/invite", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: teammateSessionCookie! },
      body: JSON.stringify({ email: `uninvited-${randomUUID()}@m4-e2e.test`, role: "member" }),
    });
    expect(forbiddenInviteResponse.status).toBe(403);
    expect(await forbiddenInviteResponse.json()).toEqual({ error: "forbidden" });

    // --- Step 7: as admin, issue an API key — assert the raw token is
    // present exactly once in the response. ---
    const issueApiKeyResponse = await fetch(new URL("/api/accounts/api-keys", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ accessLevel: "internal", subject: "m4-e2e-service" }),
    });
    expect(issueApiKeyResponse.status).toBe(201);
    const issuedRaw = await issueApiKeyResponse.text();
    const issued = JSON.parse(issuedRaw) as { id: string; token: string; accessLevel: string; subject: string };
    expect(issued.token).toEqual(expect.any(String));
    expect(issued.token.length).toBeGreaterThan(0);
    // The raw token string appears exactly once in the raw response body —
    // never duplicated into another field.
    expect(issuedRaw.split(issued.token).length - 1).toBe(1);

    // --- Step 8: revoke it. ---
    const revokeResponse = await fetch(new URL(`/api/accounts/api-keys/${encodeURIComponent(issued.id)}`, baseURL), {
      method: "DELETE",
      headers: { cookie: adminSessionCookie! },
    });
    expect(revokeResponse.status).toBe(204);

    // --- Step 9: GET /api-keys shows it revoked — and never re-serves the
    // raw token (ApiKeyDto carries no token/hash field to begin with). ---
    const listApiKeysResponse = await fetch(new URL("/api/accounts/api-keys", baseURL), {
      headers: { cookie: adminSessionCookie! },
    });
    expect(listApiKeysResponse.status).toBe(200);
    const listed = (await listApiKeysResponse.json()) as { apiKeys: Array<{ id: string; status: string }> };
    const revokedKey = listed.apiKeys.find((key) => key.id === issued.id);
    expect(revokedKey).toBeDefined();
    expect(revokedKey!.status).toBe("revoked");
  });

  // plan-deliver-licensing.md §9 scenario 7 / §8.5 Phase 3: "registration ->
  // 14-day trial visible via GetLicenseStatus", real Postgres on BOTH the
  // accounts/tenancy side and the licensing side. Driven exclusively through
  // the real HTTP surface (`POST /api/accounts/register`, then
  // `GET /api/accounts/license`) — this test never reads
  // `licensing.tenant_state` itself, so what it proves is that the whole
  // real chain (RegisterAccount step 4 -> TenantEntitlementWriterImpl ->
  // Postgres -> PostgresTenantLicenseStore -> ManagedTenantSource ->
  // deriveLicenseStatus -> GetLicenseStatus -> the license route's DTO map)
  // agrees end to end.
  it("grants a 14-day trial on registration that GET /api/accounts/license reports as valid, and as trial_expired warning once the trial's own expiry passes", async () => {
    const registeredAt = new Date();
    licensingNow = registeredAt;

    const registerResponse = await fetch(new URL("/api/accounts/register", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyKey: `m4-license-${randomUUID()}`,
        companyName: "M4 Licensing Co",
        adminEmail: `license-admin-${randomUUID()}@m4-e2e.test`,
        adminPassword: "a-strong-test-password-3",
      }),
    });
    expect(registerResponse.status).toBe(201);
    const sessionCookie = extractCookiePair(registerResponse, "knowhow_session");
    expect(sessionCookie).toBeDefined();

    // --- Inside the trial window: the tenant is `valid`. `LicenseStatus`'s
    // `valid` variant is deliberately opaque (no dates — contract.ts's
    // LicenseStatusResponse omits `reason`/`notValidSince`/`disablesAt` for
    // it), so this half proves only that a freshly-registered tenant is not
    // gated. ---
    const duringTrialResponse = await fetch(new URL("/api/accounts/license", baseURL), {
      headers: { cookie: sessionCookie! },
    });
    expect(duringTrialResponse.status).toBe(200);
    expect(await duringTrialResponse.json()).toEqual({ state: "valid" });

    // Still valid one minute BEFORE the 14-day mark — pins the boundary, so
    // a trial accidentally granted for (say) 14 hours or 14 minutes would
    // fail here rather than passing the coarser check below.
    licensingNow = new Date(registeredAt.getTime() + TRIAL_DURATION_MS - 60_000);
    const justBeforeExpiryResponse = await fetch(new URL("/api/accounts/license", baseURL), {
      headers: { cookie: sessionCookie! },
    });
    expect(justBeforeExpiryResponse.status).toBe(200);
    expect(await justBeforeExpiryResponse.json()).toEqual({ state: "valid" });

    // --- Past the trial's own expiry: the persisted row's actual
    // `notValidSince`/`notValidReason` become observable over the SAME real
    // route, which is what makes the trial's characteristics assertable at
    // all (Decision 5's "valid until this date, then the ordinary warning
    // clock starts"). Advancing licensing/'s injected `Clock` is the
    // deterministic alternative to waiting 14 days (rule-testing rule 6). ---
    licensingNow = new Date(registeredAt.getTime() + TRIAL_DURATION_MS + 60_000);
    const afterTrialResponse = await fetch(new URL("/api/accounts/license", baseURL), {
      headers: { cookie: sessionCookie! },
    });
    expect(afterTrialResponse.status).toBe(200);
    const afterTrial = (await afterTrialResponse.json()) as {
      state: string;
      reason?: string;
      notValidSince?: string;
      disablesAt?: string;
    };
    expect(afterTrial.state).toBe("warning");
    expect(afterTrial.reason).toBe("trial_expired");

    // `notValidSince` is the trial's expiry — 14 days after registration.
    // The tolerance covers only the sub-second gap between this test's own
    // `registeredAt` reading and `RegisterAccount`'s internal clock read.
    const notValidSince = new Date(afterTrial.notValidSince!);
    expect(Math.abs(notValidSince.getTime() - (registeredAt.getTime() + TRIAL_DURATION_MS))).toBeLessThan(10_000);

    // ...and the 30-day grace clock starts from it, never from "now".
    expect(new Date(afterTrial.disablesAt!).getTime()).toBe(notValidSince.getTime() + WARNING_WINDOW_MS);
  });

  // plan-fix-wiki-ingress-provision.md Phase 2's own acceptance criterion:
  // a real POST /api/accounts/register call must result in a tenant whose
  // wiki access is actually resolvable — not merely a row existing in the
  // database (rule-testing rule 8: E2E tests only exercise public entry
  // points, never reach into internals to set up or verify state). STEP 5's
  // two wiki-onboarding calls inside RegisterAccount are fire-and-forget and
  // never awaited by the /register route, so the wiki_ingress/tenant_config
  // rows can land a moment after the HTTP response returns 201 — poll with a
  // bounded timeout (rule-testing rule 6: deterministic synchronization or
  // polling-with-timeout, never a fixed sleep) rather than asserting
  // immediately.
  it("provisions wiki ingress and onboards wiki tenant config automatically on registration, resolvable by a real WikiRequestResolver", async () => {
    const companyKey = `m4-wiki-${randomUUID()}`;
    const registerResponse = await fetch(new URL("/api/accounts/register", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        companyKey,
        companyName: "M4 Wiki Co",
        adminEmail: `wiki-admin-${randomUUID()}@m4-e2e.test`,
        adminPassword: "a-strong-test-password-4",
      }),
    });
    expect(registerResponse.status).toBe(201);
    const { tenantId } = (await registerResponse.json()) as { tenantId: string };

    // WikiRequestResolver only ever reads identity.wiki_ingress (by design —
    // its own header comment: "identity/ must never read wiki/'s schema",
    // architecture rule 11) so `resolved.ok` alone proves only the
    // wikiIngressIssuer half of STEP 5 landed. Poll wiki.tenant_config
    // through the same real PgStructureStore instance the rest of this file
    // already constructs (d.11-style direct-store construction, not a
    // reach-into-internals per rule-testing rule 8 — it's the identical
    // pattern this file's WikiRequestResolver already uses) so a silent
    // wikiTenantConfigWriter.upsertTenantConfig failure fails this test
    // instead of being masked by the ingress-only check.
    const wikiRequestResolver = new WikiRequestResolver(new PgWikiIngressStore(pool), wikiTenantResolver);
    const wikiStructureStore = new PgStructureStore({ default: pool }, wikiTenantResolver);
    const deadline = Date.now() + 5_000;
    let resolved: Awaited<ReturnType<typeof wikiRequestResolver.resolve>> = { ok: false, reason: "unauthenticated" };
    let tenantConfig: Awaited<ReturnType<typeof wikiStructureStore.getTenantConfig>> = null;
    while (Date.now() < deadline) {
      resolved = await wikiRequestResolver.resolve({
        kind: "wiki_request",
        ingressKey: companyKey,
        fixedAccessLevel: "internal",
      });
      tenantConfig = await wikiStructureStore.getTenantConfig(tenantId);
      if (resolved.ok && tenantConfig !== null) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(resolved.ok).toBe(true);
    expect(tenantConfig).toMatchObject({ tenantId, accessLevel: "internal", status: "active" });
  });
});

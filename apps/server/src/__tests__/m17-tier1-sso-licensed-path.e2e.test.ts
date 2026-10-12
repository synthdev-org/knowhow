// M17 — plan-knowhow-phase-3.md Phase 5's "E2E: the licensed path": the
// existing spec-sso.md E2E flow ("register -> configure OIDC -> SSO login ->
// enforce -> password blocked") run against a REAL, activated,
// license-verified `SsoProvider` — the concrete proof that Tier 1 SSO
// "behaves exactly as SSO did today" once genuinely licensed and loaded, not
// just when it correctly degrades to no-op (m15/m16's own job).
//
// A real `-enterprise` Docker image build/registry publish is explicitly out
// of scope (plan-knowhow-phase-3.md Phase 3, deferred). This file approximates
// "real build" as faithfully as this repo can, without ever adding
// `@knowhow/enterprise` to any manifest (PL1/PL2 stay intact — grepped below
// in its own assertion):
//
//   - `resolveTier1SsoProvider` (main.ts's real, exported Gate 1/Gate 2
//     composition-root helper) is called for real, exactly like m15/m16.
//   - Its `importEnterpriseModule` seam — the ONE legitimate fake in this
//     whole file — resolves to knowhow-enterprise's ACTUAL
//     `createTier1SsoProvider` factory, imported directly from that sibling
//     repo's real source (never from any package.json/main.ts reference).
//   - That factory is constructed with a REAL, valid TEST license
//     (`@knowhow/license-test-fixtures`'s `VALID_LICENSE_TOKEN` — the SAME
//     published fixture package `knowhow-enterprise`'s own
//     `Ed25519LicenseValidator` unit tests trust, verified for real by that
//     factory's own independent `Ed25519LicenseValidator`, PL6) and a REAL
//     Postgres connection to `knowhow-enterprise`'s own `tier1_sso` schema,
//     migrated for real (knowhow-enterprise's own `runMigrations`, imported
//     the same way) against the shared `knowhow_test` database.
//   - The full spec-sso.md flow then runs for real over real HTTP: register
//     a tenant, configure OIDC, complete a real OIDC login round trip against
//     `@knowhow/oidc-test-fixtures`'s mock OIDC/JWKS signing primitives, flip
//     `ssoEnforced`, confirm password login is now blocked — with NO
//     modification to what that flow asserts (spec-sso.md's own E2E
//     scenario 1 / "Testing / Key Scenarios" E2E bullet).
//
// TWO DELIBERATE, DOCUMENTED TEST-ONLY WORKAROUNDS, both scoped to THIS file
// only, neither touching any production code path in either repo:
//
// 1. `knowhow-enterprise`'s real `createTier1SsoProvider` factory hardcodes
//    `isAllowedIssuerHostInProduction` for its `HttpOidcClient` (no injection
//    point — confirmed by reading create-tier1-sso-provider.ts directly; the
//    OWN unit test for that factory, create-tier1-sso-provider.test.ts,
//    never exercises a real OIDC round trip through it for exactly this
//    reason). That guard requires (a) `https:` and (b) every DNS-resolved
//    address to be public — never loopback. This file's mock OIDC/JWKS
//    server therefore actually speaks TLS (a throwaway, openssl-generated
//    self-signed cert bound to 127.0.0.1 — the SAME `generateSelfSignedCert`
//    technique m10-confluence-export-cli.e2e.test.ts already uses for the
//    structurally identical problem against net-guards' own production-only
//    guard), which satisfies (a) for real. For (b), `knowhow-enterprise`'s
//    issuer-host-guard has no `allowPrivateNetwork` escape hatch the way
//    `net-guards`' does (confirmed by reading it directly) — so this file
//    mocks `node:dns/promises`'s `lookup` (via `vi.mock`, hoisted below) to
//    resolve any hostname to a public-looking address. This does NOT weaken
//    the guard's own logic (which runs unmodified, for real) or the "real
//    TLS handshake, real cert chain presented" property the https-only check
//    exists to prove — it only defeats the one check that would otherwise
//    make testing against any local server impossible. Verified NOT to leak
//    into the real TCP connections `fetch()`/pg make (validated directly: a
//    packet-level Postgres connection uses libuv's own resolver, not this
//    JS-level function; `fetch()` itself is still given the literal
//    `127.0.0.1` address to connect to — only the guard's own explicit
//    `lookup()` call is intercepted).
// 2. The mock server's self-signed cert has no real CA, so this process's
//    own `NODE_TLS_REJECT_UNAUTHORIZED` is set to `"0"` for the duration of
//    this suite only, restored in `afterAll` — mirrors m10's identical
//    reasoning, scoped here to this in-process test run (no subprocess is
//    spawned in this file) rather than a child process's environment.
//
// Layer choice: self-hosted deployment (`isManagedMode: false`). Gate 2's
// own deployment-wide license check (`licenseStatusProvider.getStatus`) is
// faked to `{state:"valid"}` — a simple in-memory fake, same convention
// m15/m16 already establish for that exact collaborator — since Gate 2's own
// state machine is already covered by m5-licensing-enforcement.e2e.test.ts/
// licensing-crash-window.integration.test.ts; this file's OWN job is proving
// the SECOND, independent verification (knowhow-enterprise's own
// `Ed25519LicenseValidator`/`LicenseGatedSsoProvider`, PL6) and the real SSO
// flow behind it, not re-proving Gate 2's state machine a third time.
//
// Real dependencies throughout, beyond the two documented workarounds above:
//   - REAL Postgres (`knowhow_test`) — knowhow's own accounts/tenancy/
//     licensing/wiki schemas (this repo's `runMigrations`) AND
//     knowhow-enterprise's own `tier1_sso` schema (that repo's own
//     `runMigrations`, migrations 0001+0002), same physical database.
//   - REAL `accounts/`'s Postgres adapters, `HashWasmPasswordHasher`,
//     `CryptoSecureTokenGenerator`, `SYSTEM_CLOCK` — the same objects
//     m4-management-plane.e2e.test.ts already proves against this HTTP
//     transport.
//   - REAL `knowhow-enterprise`'s `createTier1SsoProvider` composition:
//     `PgOidcConfigRepository`/`PgOidcIdentityRepository`/
//     `PgOidcLoginAttemptRepository`, `HttpOidcClient`, real RS256 JWT
//     verification via `jose`, `Tier1OidcClientSecretCipher`,
//     `Ed25519LicenseValidator`, `LicenseGatedSsoProvider`, `RealSsoProvider`.
//   - REAL `accounts/`'s own HTTP transport (`createAccountsServer`), driven
//     ONLY via real `fetch` against a real TCP socket (rule-testing rule 8).
//
// Requires the `postgres` compose service to be up, POSTGRES_DB=knowhow_test
// (never the real dogfood database — enforced by tools/assert-safe-test-
// postgres.ts's globalSetup, rule-testing rule 10), and the system `openssl`
// binary (same requirement m10-confluence-export-cli.e2e.test.ts already has).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// --- The ONE process-wide test-only interception this file performs (see
// header comment, workaround 1) — hoisted by vitest above every import
// below, so it is in effect before knowhow-enterprise's `issuer-host-guard`
// (reached only via the computed-path dynamic imports further down) is ever
// loaded. ---
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
  };
});

import {
  AcceptInvitation,
  ChangeRole,
  CompleteOidcLogin,
  ConfigureOidc,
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
  ResolveLoginMethod,
  ResolveSession,
  RevokeAccountApiKey,
  RevokeInvitation,
  RevokeWebhookToken,
  SYSTEM_CLOCK,
  UpdateAccountWebhookContainer,
  UpdateOidcConfig,
  type AccountsServerDeps,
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
} from "@knowhow/identity";
import { PostgresTenantLicenseStore, TenantEntitlementWriterImpl, type LicenseStatus } from "@knowhow/licensing";
import { generateProviderKeys, signTokenWithRawClaims, type ProviderKeys } from "@knowhow/oidc-test-fixtures";
import { TEST_ONLY_LICENSE_SIGNING_KEY_ID, TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM, VALID_LICENSE_TOKEN } from "@knowhow/license-test-fixtures";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";
import type { SsoProvider } from "@knowhow/tier1-ports";
import { PgStructureStore } from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
// Deep-imported from main.ts (a composition root, not a `packages/*` module
// barrel — architecture rule 14 governs packages, not apps/server's own
// file), exactly like m15/m16's own import of the same symbol.
import { resolveTier1SsoProvider } from "../main.js";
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

// Fixed, never-actually-dialed external callback URL — matches real
// deployments (ACCOUNTS_OIDC_REDIRECT_BASE_URL is a fixed public base URL,
// never derived from an ephemeral test-server port; main.ts's own
// composition-root comment). Only needs to be byte-identical everywhere it's
// threaded through (accounts/'s own composition below AND
// `enterpriseModuleDeps.redirectUri`) — the mock IdP never validates it.
const OIDC_REDIRECT_URI = "https://knowhow-m17-e2e-test.example/api/accounts/sso/callback";
const CLIENT_ID = "m17-e2e-client";
const CLIENT_SECRET = "m17-e2e-secret";
const OIDC_SUBJECT = "m17-e2e-subject-1";

/** Same throwaway self-signed cert technique as
 *  m10-confluence-export-cli.e2e.test.ts's own `generateSelfSignedCert` —
 *  see this file's header comment, workaround 1, for why a real TLS
 *  handshake (not a weakened stand-in) is required here. */
function generateSelfSignedCert(): { cert: string; key: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "m17-tier1-sso-tls-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
  ]);
  const cert = readFileSync(certPath, "utf-8");
  const key = readFileSync(keyPath, "utf-8");
  return { cert, key, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface MockHttpsOidcProvider {
  url: string;
  keys: ProviderKeys;
  close: () => Promise<void>;
}

/** A real local HTTPS OIDC/JWKS server — same three endpoints (discovery,
 *  jwks, token) and the SAME `@knowhow/oidc-test-fixtures` signing
 *  primitives (`generateProviderKeys`/`signTokenWithRawClaims`) as that
 *  package's own `startMockOidcProvider`, hand-wrapped in `https.createServer`
 *  since that shared fixture only offers a plain-HTTP transport (this file's
 *  header comment, workaround 1, explains why plain HTTP cannot satisfy the
 *  real, unmodified production guard this test drives). */
async function startHttpsMockOidcProvider(
  tls: { cert: string; key: string },
  idTokenClaims: () => Record<string, unknown>,
): Promise<MockHttpsOidcProvider> {
  const keys = await generateProviderKeys("m17-e2e-kid-1");
  let issuerUrl = "";
  const server = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    void (async () => {
      if (req.url === "/.well-known/openid-configuration" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            authorization_endpoint: `${issuerUrl}/authorize`,
            token_endpoint: `${issuerUrl}/token`,
            jwks_uri: `${issuerUrl}/jwks`,
          }),
        );
        return;
      }
      if (req.url === "/jwks" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [keys.publicJwk] }));
        return;
      }
      if (req.url === "/token" && req.method === "POST") {
        await new Promise<void>((resolve) => {
          req.on("data", () => undefined);
          req.on("end", () => resolve());
        });
        const idToken = await signTokenWithRawClaims(keys, issuerUrl, idTokenClaims());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: idToken }));
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  issuerUrl = `https://127.0.0.1:${port}`;
  return { url: issuerUrl, keys, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Computed-path dynamic imports of knowhow-enterprise's real source — a
 *  STRING VARIABLE, never a string literal, passed to `import()` (main.ts's
 *  own `importRealEnterpriseModule` doc comment explains the identical
 *  reasoning for `@knowhow/enterprise`'s bare specifier): this repo's
 *  `apps/server/tsconfig.json` scopes `rootDir`/`include` to its own `src/`,
 *  so a STATIC import of a file outside that tree would fail `tsc -b` with
 *  TS6059 regardless of any type-only workaround; a non-literal dynamic
 *  `import()` is never resolved/typechecked by `tsc` at all, so neither that
 *  nor a TS2307 (unresolvable specifier) ever applies. This changes nothing
 *  about which file actually runs — `knowhow-enterprise`'s real source,
 *  transformed on the fly by vitest's own module loader exactly like every
 *  other file in this suite. */
const ENTERPRISE_REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "../../../../../../knowhow-enterprise");

interface EnterpriseCreateTier1SsoProviderModule {
  createTier1SsoProvider: (deps: Record<string, unknown>) => SsoProvider;
}

async function importEnterpriseCreateTier1SsoProvider(): Promise<EnterpriseCreateTier1SsoProviderModule> {
  const specifier: string = pathToFileURL(path.join(ENTERPRISE_REPO_ROOT, "src/sso/create-tier1-sso-provider.ts")).href;
  return (await import(specifier)) as EnterpriseCreateTier1SsoProviderModule;
}

async function importEnterpriseRunMigrations(): Promise<(client: PgClient) => Promise<void>> {
  const specifier: string = pathToFileURL(path.join(ENTERPRISE_REPO_ROOT, "tools/run-migrations-cli.ts")).href;
  const mod = (await import(specifier)) as { runMigrations: (client: PgClient) => Promise<void> };
  return mod.runMigrations;
}

/** Pulls the `name=value` pair out of a real response's `set-cookie` header
 *  — mirrors m4-management-plane.e2e.test.ts's own `extractCookiePair`. */
function extractCookiePair(response: Response, name: string): string | undefined {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return undefined;
  }
  const pair = raw.split(";")[0]?.trim();
  return pair?.startsWith(`${name}=`) ? pair : undefined;
}

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

// Declared PREREQUISITE check (NOT rule-testing rule 5's forbidden "silent
// skip of a flaky test"): this suite needs the private sibling checkout
// `knowhow-enterprise`, which a plain local clone legitimately lacks. Detected
// at module load, BEFORE any DB setup, so a missing repo can neither fail
// mid-beforeAll nor leave tables behind on the shared test DB. Locally: skip,
// loudly named. Under `CI`: the prerequisite must exist, so FAIL (never skip).
// (.github/workflows/ci.yml does not check this repo out today, so a CI run of
// the integration gate fails here until it does — that is the intent.)
const ENTERPRISE_MIGRATIONS_CLI = path.join(ENTERPRISE_REPO_ROOT, "tools/run-migrations-cli.ts");
const enterpriseRepoMissing = !existsSync(ENTERPRISE_MIGRATIONS_CLI);
const enterpriseMissingMessage =
  `M17 prerequisite missing: private sibling repo "knowhow-enterprise" not found at ${ENTERPRISE_REPO_ROOT} ` +
  `(expected ${ENTERPRISE_MIGRATIONS_CLI}). Check it out next to this repo to run this suite.`;
if (enterpriseRepoMissing) {
  if (process.env.CI) {
    describe("M17 tier1 SSO — prerequisite", () => {
      it("knowhow-enterprise sibling repo is checked out (required when CI is set)", () => {
        throw new Error(enterpriseMissingMessage);
      });
    });
  } else {
    console.warn(`[m17] SKIPPING whole suite: ${enterpriseMissingMessage}`);
  }
}

describe.skipIf(enterpriseRepoMissing)("M17 tier1 SSO — the licensed path, against the REAL knowhow-enterprise SsoProvider (ADR 0009 PL10, plan-knowhow-phase-3.md Phase 5)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  let tlsCert: { cert: string; key: string; cleanup: () => void };
  let mockOidcProvider: MockHttpsOidcProvider;
  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  let originalNodeTlsRejectUnauthorized: string | undefined;
  let loadTotalCalls: Array<[number, Record<string, string> | undefined]>;

  const domain = `m17-sso-${randomUUID()}.test`;
  const adminEmail = `admin@${domain}`;
  const adminPassword = "m17-e2e-admin-password-1";
  const employeeEmail = `employee@${domain}`;

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below
    // — see acquireSchemaResetLock's doc comment (support/schema-reset.ts).
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset every integration/E2E suite in this repo applies,
    // PLUS knowhow-enterprise's own tier1_sso schema/ledger (not covered by
    // dropModuleSchemas, which only knows knowhow's own module graph — same
    // shape as sso-postgres-adapters.integration.test.ts's own beforeAll in
    // the sibling repo).
    await dropModuleSchemas(setupClient);
    await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS public.tier1_sso_schema_migrations;");
    await setupClient.query(
      "DROP TABLE IF EXISTS communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");

    // 1. knowhow's own migrations FIRST (tenancy.tenant / accounts.user /
    //    accounts.citext must exist before knowhow-enterprise's own
    //    migrations, which reference both by real foreign key).
    await runMigrations(setupClient);
    // 2. knowhow-enterprise's own tier1_sso schema + SECURITY DEFINER
    //    resolvers, via that repo's real migration runner.
    const enterpriseRunMigrations = await importEnterpriseRunMigrations();
    await enterpriseRunMigrations(setupClient);

    // --- The mock OIDC/JWKS provider (real TLS — see header comment). ---
    tlsCert = generateSelfSignedCert();
    mockOidcProvider = await startHttpsMockOidcProvider(tlsCert, () => ({
      aud: CLIENT_ID,
      sub: OIDC_SUBJECT,
      email: employeeEmail,
      email_verified: true,
    }));
    // The self-signed cert has no real CA — see this file's header comment,
    // workaround 2, for exactly what this does and doesn't weaken. Restored
    // in afterAll.
    originalNodeTlsRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

    // --- Gate 1/Gate 2 (ADR 0009), for real — the ONE legitimate fake in
    // this file is `importEnterpriseModule` itself, resolving to
    // knowhow-enterprise's ACTUAL factory. ---
    loadTotalCalls = [];
    const enterpriseModule = await importEnterpriseCreateTier1SsoProvider();
    const ssoProvider = await resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: false,
      licenseStatusProvider: {
        // Self-hosted Gate 2's own deployment-wide boot check — faked here;
        // see this file's header comment, "Layer choice", for why.
        getStatus: async () => ({ state: "valid" }) as LicenseStatus,
      },
      loadTotalCounter: { add: (value, attributes) => loadTotalCalls.push([value, attributes as Record<string, string> | undefined]) },
      importEnterpriseModule: async () => ({
        createTier1SsoProvider: (deps: unknown) => enterpriseModule.createTier1SsoProvider(deps as Record<string, unknown>),
      }),
      // The REAL `CreateTier1SsoProviderDeps` shape (knowhow-enterprise's
      // own `create-tier1-sso-provider.ts`) — deliberately NOT main.ts's own
      // `{pool, oidcEncryptionKey}` provisional stub shape (main.ts's own
      // header comment on `EnterpriseModuleShape` calls that shape
      // "provisional... until a real published @knowhow/enterprise package
      // fixes the exact export name/shape", since this repo never has a real
      // build to align it against). This file constructs the shape the real
      // factory actually declares, verified directly against that file.
      enterpriseModuleDeps: {
        connectionDetails: PG_CONNECTION,
        // `pg.Client` structurally satisfies knowhow-enterprise's own narrow
        // `PgConnection` shape (`query<T>(sql, params) => Promise<{rows:
        // T[]}>`) — same precedent as that repo's own
        // sso-postgres-adapters.integration.test.ts using its `setupClient`
        // this exact way.
        resolutionClient: setupClient,
        oidcEncryptionKey: Buffer.alloc(32, 7),
        licenseToken: VALID_LICENSE_TOKEN,
        licenseValidatorKeys: {
          [TEST_ONLY_LICENSE_SIGNING_KEY_ID]: { publicKeyPem: TEST_ONLY_LICENSE_SIGNING_KEY_PUBLIC_PEM, revoked: false },
        },
        quarantineStatusChecker: async () => false,
        oidcTimeoutMs: 5_000,
        loginAttemptTtlMs: 600_000,
        redirectUri: OIDC_REDIRECT_URI,
      },
    });

    // Concrete proof this is the REAL, activated provider, not a silent
    // fallback to NoOpSsoProvider — asserted here (construction time) AND
    // exercised behaviorally by the whole flow below.
    expect(loadTotalCalls).toEqual([[1, { outcome: "loaded" }]]);

    // --- The REAL accounts/ HTTP transport (the same object
    // apps/server/src/main.ts's wireAccountsHttpTransport would wire),
    // self-hosted mode (empty SsoLicenseGateDeps — main.ts's own
    // `isManagedMode ? {...} : {}` branch). ---
    const tenantProvisioner = new PgTenantProvisioner(pool);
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

    const tenantLicenseStore = new PostgresTenantLicenseStore(pool);
    const tenantEntitlementWriter = new TenantEntitlementWriterImpl(pool, tenantLicenseStore);
    // This suite never exercises the GET /api/accounts/license route — a
    // simple fake satisfies AccountsServerDeps's own `licenseStatusProvider`
    // field the same way m4-management-plane.e2e.test.ts's own
    // `unexercisedUseCase` convention satisfies routes outside a suite's
    // scope; `tenantEntitlementWriter` above (real, Postgres-backed) is
    // still required because `RegisterAccount` depends on it directly.
    const licenseStatusProvider = { getStatus: async () => ({ state: "valid" }) as LicenseStatus };

    const wikiTenantResolver = new PgTenantResolver(pool);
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
    const login = new Login({
      userRepository,
      passwordHasher,
      sessionStore,
      secureTokenGenerator,
      clock,
      sessionTtlMs: SESSION_TTL_MS,
      // R12's own enforcement check — the SAME real `ssoProvider` every
      // other SSO-backed use case below shares.
      ssoProvider,
    });
    const logout = new Logout({ sessionStore });
    const resolveSession = new ResolveSession({ sessionStore, clock });
    const inviteMember = new InviteMember({
      invitationRepository,
      secureTokenGenerator,
      clock,
      invitationTtlMs: INVITATION_TTL_MS,
      emailSender: { send: async () => undefined },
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
      emailSender: { send: async () => undefined },
    });
    const resetPassword = new ResetPassword({ passwordResetRepository, userRepository, passwordHasher, sessionStore, clock });
    const issueAccountApiKey = new IssueAccountApiKey({ apiKeyIssuer });
    const listAccountApiKeys = new ListAccountApiKeys({ apiKeyLister });
    const revokeAccountApiKey = new RevokeAccountApiKey({ apiKeyRevoker });

    const webhookContainerAdmin = new WebhookContainerAdminService({
      webhookContainerStore: new PgWebhookContainerStore(pool),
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
    const getWebhookContainerHealth = new GetWebhookContainerHealth({
      webhookContainerStore: new PgWebhookContainerStore(pool),
      pushInboxStore: { countParked: async () => 0 },
      manifestReconciliationStore: { countQuarantined: async () => 0 },
    });
    const getAccountWebhookContainerHealth = new GetAccountWebhookContainerHealth({ getWebhookContainerHealth });

    // --- spec-sso.md's four OIDC-config/login-flow use cases, wired to the
    // SAME real `ssoProvider` (self-hosted — no SsoLicenseGateDeps). ---
    const configureOidc = new ConfigureOidc({ ssoProvider });
    const updateOidcConfig = new UpdateOidcConfig({ ssoProvider });
    const resolveLoginMethod = new ResolveLoginMethod({ ssoProvider });
    const completeOidcLogin = new CompleteOidcLogin({
      ssoProvider,
      userRepository,
      sessionStore,
      secureTokenGenerator,
      clock,
      sessionTtlMs: SESSION_TTL_MS,
    });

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
      registerAccountOAuthClient: unexercisedUseCase("registerAccountOAuthClient"),
      listAccountOAuthClients: unexercisedUseCase("listAccountOAuthClients"),
      revokeAccountOAuthClient: unexercisedUseCase("revokeAccountOAuthClient"),
      createAccountWebhookContainer,
      updateAccountWebhookContainer,
      disableAccountWebhookContainer,
      issueAccountWebhookToken,
      listAccountWebhookTokens,
      revokeAccountWebhookToken,
      getAccountWebhookContainerHealth,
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
      configureOidc,
      updateOidcConfig,
      disableOidc: unexercisedUseCase("disableOidc"),
      getOidcConfig: unexercisedUseCase("getOidcConfig"),
      resolveLoginMethod,
      completeOidcLogin,
      oidcRedirectUri: OIDC_REDIRECT_URI,
      publicSignupEnabled: true,
      sessionTtlMs: SESSION_TTL_MS,
      trustedProxyHops: 0,
    };

    accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
    const address = accountsServer.server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/`);
  }, 120_000);

  afterAll(async () => {
    await teardownStep("accountsServer.close", () => accountsServer?.close());
    await teardownStep("mockOidcProvider.close", () => mockOidcProvider?.close());
    tlsCert?.cleanup();
    if (originalNodeTlsRejectUnauthorized === undefined) {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    } else {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalNodeTlsRejectUnauthorized;
    }
    // Each drop is its own teardownStep so one failure never strands the rest
    // (or the lock release/client.end below) — safe if beforeAll never ran far.
    await teardownStep("drop tier1_sso", async () => {
      await setupClient.query("DROP SCHEMA IF EXISTS tier1_sso CASCADE;");
      await setupClient.query("DROP TABLE IF EXISTS public.tier1_sso_schema_migrations;");
    });
    await teardownStep("dropModuleSchemas", () => dropModuleSchemas(setupClient));
    await teardownStep("drop tables", () =>
      setupClient.query(
        "DROP TABLE IF EXISTS communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
      ),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;"),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;"),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;"),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;"),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;"),
    );
    await teardownStep("drop tables", () =>
      setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;"),
    );
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await teardownStep("setupClient.end", () => setupClient.end());
    await teardownStep("pool.end", () => pool.end());
  });

  it("register -> configure OIDC -> SSO login -> enforce -> password blocked, all over real HTTP against the real, licensed SsoProvider", async () => {
    // --- Step 1: register a company (spec-sso.md's own E2E scenario 1's
    // precondition — "given a tenant"). ---
    const registerResponse = await fetch(new URL("/api/accounts/register", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ companyKey: `m17-e2e-${randomUUID()}`, companyName: "M17 E2E Co", adminEmail, adminPassword }),
    });
    expect(registerResponse.status).toBe(201);
    const registered = (await registerResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(registered.role).toBe("admin");
    const adminSessionCookie = extractCookiePair(registerResponse, "knowhow_session");
    expect(adminSessionCookie).toBeDefined();

    // --- Step 2: before any OIDC config exists, /login-method must still
    // answer {method:'password'} for this tenant's own domain (spec-sso.md
    // UX "Empty/first-use") — proves the real provider's own "no config yet"
    // answer, not a NoOpSsoProvider accident. ---
    const beforeConfigResponse = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent(employeeEmail)}`, baseURL));
    expect(beforeConfigResponse.status).toBe(200);
    await expect(beforeConfigResponse.json()).resolves.toEqual({ method: "password" });

    // --- Step 3: admin configures OIDC against the real mock IdP (R3/R4). ---
    const configureResponse = await fetch(new URL("/api/accounts/oidc-config", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ issuer: mockOidcProvider.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedEmailDomain: domain }),
    });
    expect(configureResponse.status).toBe(201);
    const configured = (await configureResponse.json()) as { oidcConfig: { status: string; ssoEnforced: boolean; hasBeenUsedSuccessfully: boolean } };
    expect(configured.oidcConfig.status).toBe("active");
    expect(configured.oidcConfig.ssoEnforced).toBe(false);
    expect(configured.oidcConfig.hasBeenUsedSuccessfully).toBe(false);

    // --- Step 4: the login page's email-first lookup now routes the
    // employee's domain to SSO, real startUrl composed by the real provider. ---
    const loginMethodResponse = await fetch(new URL(`/api/accounts/login-method?email=${encodeURIComponent(employeeEmail)}`, baseURL));
    expect(loginMethodResponse.status).toBe(200);
    const loginMethod = (await loginMethodResponse.json()) as { method: string; startUrl?: string };
    expect(loginMethod.method).toBe("sso");
    expect(loginMethod.startUrl).toBeDefined();
    const startUrl = new URL(loginMethod.startUrl!);
    expect(startUrl.origin).toBe(mockOidcProvider.url);
    const state = startUrl.searchParams.get("state");
    expect(state).toEqual(expect.any(String));

    // --- Step 5: complete a REAL OIDC login round trip — the mock IdP's
    // real /token endpoint, real RS256 signature verification against its
    // real JWKS. A new employee, JIT-provisioned (R7-R10). ---
    const callbackResponse = await fetch(
      new URL(`/api/accounts/sso/callback?code=${encodeURIComponent("m17-e2e-auth-code")}&state=${encodeURIComponent(state!)}`, baseURL),
      { redirect: "manual" },
    );
    expect(callbackResponse.status).toBe(302);
    expect(callbackResponse.headers.get("location")).toBe("/admin");
    const employeeSessionCookie = extractCookiePair(callbackResponse, "knowhow_session");
    expect(employeeSessionCookie).toBeDefined();

    // Confirm the JIT-provisioned session really authenticates a subsequent
    // request (spec-sso.md's own E2E scenario 1 acceptance criterion).
    const meResponse = await fetch(new URL("/api/accounts/session", baseURL), { headers: { cookie: employeeSessionCookie! } });
    expect(meResponse.status).toBe(200);
    const me = (await meResponse.json()) as { userId: string; tenantId: string; role: string };
    expect(me.tenantId).toBe(registered.tenantId);
    expect(me.role).toBe("member");

    // --- Step 6: flip ssoEnforced — now legal, since a real login just
    // succeeded (R11's own guard). ---
    const enforceResponse = await fetch(new URL("/api/accounts/oidc-config", baseURL), {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: adminSessionCookie! },
      body: JSON.stringify({ issuer: mockOidcProvider.url, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, allowedEmailDomain: domain, ssoEnforced: true }),
    });
    expect(enforceResponse.status).toBe(200);
    const enforced = (await enforceResponse.json()) as { oidcConfig: { ssoEnforced: boolean; hasBeenUsedSuccessfully: boolean } };
    expect(enforced.oidcConfig.ssoEnforced).toBe(true);
    expect(enforced.oidcConfig.hasBeenUsedSuccessfully).toBe(true);

    // --- Step 7: a direct password-login attempt for this tenant (the
    // admin, who DOES have a real password) is now blocked (R12) — the same
    // 401 {error:"unauthenticated"} shape as any other login failure,
    // deliberately never distinguished from a wrong password. ---
    const csrfResponse = await fetch(new URL("/api/accounts/csrf", baseURL));
    const csrfBody = (await csrfResponse.json()) as { csrfToken: string };
    const csrfCookie = extractCookiePair(csrfResponse, "knowhow_csrf");
    expect(csrfCookie).toBeDefined();

    const blockedLoginResponse = await fetch(new URL("/api/accounts/login", baseURL), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: csrfCookie!, "x-csrf-token": csrfBody.csrfToken },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    expect(blockedLoginResponse.status).toBe(401);
    await expect(blockedLoginResponse.json()).resolves.toEqual({ error: "unauthenticated" });
  });

  it("PL1/PL2 remain intact — @knowhow/enterprise appears in no manifest anywhere in this repo", () => {
    const rootPkg = readFileSync(path.resolve(fileURLToPath(import.meta.url), "../../../../../package.json"), "utf-8");
    const workspaceYaml = readFileSync(path.resolve(fileURLToPath(import.meta.url), "../../../../../pnpm-workspace.yaml"), "utf-8");
    const serverPkg = readFileSync(path.resolve(fileURLToPath(import.meta.url), "../../../package.json"), "utf-8");
    expect(rootPkg).not.toContain("@knowhow/enterprise");
    expect(workspaceYaml).not.toContain("@knowhow/enterprise");
    expect(serverPkg).not.toContain("@knowhow/enterprise");
  });
});

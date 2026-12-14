// The THIRTEENTH system E2E (docs/plans/plan-manage-confluence-index.md
// WP4's own Tests subsection — "m13 confirmed the next free slot"). Mirrors
// m6-connector-health.e2e.test.ts's own real-Postgres, ephemeral-port,
// real-`fetch`-driven E2E boot pattern and its ONE deliberate fake at the
// Connector SPI boundary (architecture rule 3 — "fakes/mocks only at
// ports"): a `FakeConnector` (connectors/runtime's own exported test
// double, `domain/fake-connector.ts`) standing in for a real Confluence API
// client, driven through the real `TriggerFullSync`/`SyncContainer`/
// `runWholeSourceSweep` machinery against a REAL Postgres
// `connector_document_status` table (WP2) and the real `ListDocumentStatus`
// read (WP2/WP3).
//
// A SECOND deliberate fake sits at `indexing/`'s `DocumentSummaryReader`
// port boundary — this suite proves the connectors/runtime -> accounts/app
// -> HTTP -> (eventually) packages/admin report pipeline, not indexing's own
// chunk/embed/enrich pipeline (already covered by m1's own E2E and
// indexing/'s own unit+integration suites); faking the ONE narrow read
// `GetConfluencePageReport` needs from indexing/ — `getSummariesByIds` — is
// the same "prove bookkeeping, not indexing" scope discipline m6's own
// header comment states for its `documentIngest` fake, applied to the OTHER
// module this feature reads from.
//
// Real dependencies throughout everything else: `PgSyncStateStore`,
// `PgDocumentStatusStore`, `SyncContainer`'s real paging/per-document-status
// write path (WP2), `ListDocumentStatus`'s real sanitization + filtering
// (WP2/WP3), `GetConfluencePageReport`'s real two-port merge (WP3),
// accounts/'s real CASL gate and HTTP transport (WP3) — all real production
// classes against real Postgres.
//
// Scenarios (docs/plans/plan-manage-confluence-index.md WP4's own Tests
// subsection, Integration/E2E):
//   1. A page added under a page-subtree container's root, then the
//      container syncs -> the report shows that new page with a successful
//      status after reload, and no page outside what the container actually
//      delivered ever appears.
//   2. A page whose most recent sync attempt failed -> the report shows
//      "Failed" with a SANITIZED error message (the raw secret-shaped
//      substring never crosses the read boundary), and toggling "needs
//      attention only" isolates exactly that page.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAccountsServer,
  CryptoSecureTokenGenerator,
  GetConfluencePageReport,
  GetLicenseStatus,
  HashWasmPasswordHasher,
  Login,
  Logout,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  ResolveSession,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  type AccountsServerDeps,
} from "@knowhow/accounts";
import {
  FakeConnector,
  ListDocumentStatus,
  PgDocumentStatusStore,
  PgSyncStateStore,
  qualifySourceId,
  TriggerFullSync,
  type Connector,
  type ConnectorDescriptor,
  type ConnectorInstanceConfig,
  type DocumentStatusStore,
  type SourceDocument,
  type SyncStateStore,
} from "@knowhow/connectors-runtime";
import { PgTenantProvisioner } from "@knowhow/tenancy";
import type { LicenseStatusProvider } from "@knowhow/licensing";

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

const SESSION_TTL_MS = 60 * 60 * 1000;
const SOURCE = "confluence";
const CONNECTOR_INSTANCE = "m13-e2e-confluence";
// A page_subtree container's `containerKey` is a root page id (Decision 1)
// — opaque to connectors/runtime either way (Assumption A3: the mode/
// rootPageId distinction lives entirely inside connectors/confluence, never
// crossing the Connector SPI). This suite fakes the Connector directly, so
// the container's own root-page semantics are already proven at WP1's own
// unit/integration level; what this key needs to be here is simply "some
// opaque container identifier", exactly as it is for a `space` container.
const CONTAINER_KEY = "200";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "page subtree",
};

/** The secret-shaped substring the "flaky page"'s simulated failure embeds
 *  — proves sanitization actually redacts it before it crosses the read
 *  boundary (Decision 3), not merely that SOME error string is shown. */
const RAW_SECRET_TOKEN = "sk-m13-e2e-super-secret-token";
const FAILING_BARE_SOURCE_ID = "204";

function sourceDoc(sourceId: string, title: string): SourceDocument {
  return {
    sourceId,
    sourceUrl: `https://confluence.example.com/spaces/ARCH/pages/${sourceId}`,
    title,
    content: `<p>${title} body</p>`,
    format: "html",
    assertedAt: "2026-08-20T00:00:00.000Z",
    metadata: { spaceKey: "ARCH" },
  };
}

const PAGE_202 = sourceDoc("202", "Subtree Child");
const PAGE_203 = sourceDoc("203", "New Subtree Child");
const PAGE_204 = sourceDoc(FAILING_BARE_SOURCE_ID, "Flaky Subtree Child");

/** Scenario 1's "before the page is added" sync: the subtree currently
 *  contains 202 (healthy) and 204 (the page that succeeds on its first
 *  sync attempt, then fails on every subsequent one — see `documentIngest`
 *  below. This models scenario 2's own Given/When/Then precisely: "a page
 *  whose MOST RECENT sync attempt failed", not a page that has never once
 *  succeeded — those are different statuses per `deriveConfluencePageStatus`,
 *  `failed` vs `never_indexed`). */
const connectorBeforeAdd = new FakeConnector({
  descriptor: DESCRIPTOR,
  fetchAll: [
    {
      events: [
        { type: "upsert", document: PAGE_202 },
        { type: "upsert", document: PAGE_204 },
      ],
      cursor: "full-1",
      hasMore: false,
    },
  ],
});

/** Scenario 1's "after the page is added" sync — same subtree, plus 203
 *  (newly created under the root; no config change, per R3). */
const connectorAfterAdd = new FakeConnector({
  descriptor: DESCRIPTOR,
  fetchAll: [
    {
      events: [
        { type: "upsert", document: PAGE_202 },
        { type: "upsert", document: PAGE_203 },
        { type: "upsert", document: PAGE_204 },
      ],
      cursor: "full-1",
      hasMore: false,
    },
  ],
});

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

interface ConfluencePageReportRowDto {
  sourceId: string;
  containerKey: string;
  spaceKey: string | null;
  title: string | null;
  sourceUrl: string | null;
  lastAttemptedAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
}

describe("M13 Confluence page-subtree report — connector sync -> report over real HTTP + real Postgres", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  let tenantId: string;
  let adminSessionCookie: string;
  // Mutated between scenario steps to simulate "the container syncs again,
  // now with a new page" (Scenario 1) — the SAME `Map` instance backs
  // `triggerFullSync`'s own dependency bag (`ConnectorRegistry` is a
  // `ReadonlyMap` view over it — declared as the concrete `Map` here so
  // `.set(...)` below stays available), so re-pointing this entry is
  // visible to the NEXT `triggerFullSync.execute(...)` call with no other
  // rewiring.
  let connectorRegistry: Map<string, Connector>;
  let triggerFullSync: TriggerFullSync;

  beforeAll(async () => {
    await setupClient.connect();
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

    // --- Fixture: provision one tenant/admin directly in-process (rule 8 —
    // registration itself is not under test here; m4 already covers it). ---
    const tenantProvisioner = new PgTenantProvisioner(pool);
    const userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordHasher = new HashWasmPasswordHasher();
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    const clock = ACCOUNTS_SYSTEM_CLOCK;

    const tenantEntitlementWriter = { grantTrial: async () => {}, setLapsed: async () => {}, clear: async () => {} };
    const wikiIngressIssuer = stubWikiIngressIssuer();
    const wikiTenantConfigWriter = stubWikiTenantConfigWriter();
    const registerAccount = new RegisterAccount({ tenantProvisioner, userRepository, passwordHasher, tenantEntitlementWriter, wikiIngressIssuer, wikiTenantConfigWriter, clock });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS });

    const adminEmail = `admin-${randomUUID()}@m13-e2e.test`;
    const adminPassword = "a-strong-test-password-1";
    const registered = await registerAccount.execute({
      companyKey: `m13-e2e-${randomUUID()}`,
      companyName: "M13 E2E Co",
      adminEmail,
      adminPassword,
    });
    tenantId = registered.tenantId;

    const adminLogin = await login.execute({ email: adminEmail, password: adminPassword });
    if (!adminLogin.ok) {
      throw new Error("m13-e2e fixture: in-process admin login failed unexpectedly");
    }
    adminSessionCookie = `knowhow_session=${adminLogin.token}`;

    // --- The real connectors/runtime pieces, now that tenantId is known. ---
    const runtimeInstances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: CONNECTOR_INSTANCE,
        tenantId,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          { containerKey: CONTAINER_KEY, syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ],
      },
    ];
    connectorRegistry = new Map<string, Connector>([[SOURCE, connectorBeforeAdd]]);

    const fakeTenantResolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) };
    const syncStateStore: SyncStateStore = new PgSyncStateStore({ default: pool }, fakeTenantResolver);
    const documentStatusStore: DocumentStatusStore = new PgDocumentStatusStore({ default: pool }, fakeTenantResolver);

    // The ONE fake at the DocumentIngest port boundary (see header comment):
    // `indexDocument` succeeds the FIRST time it is called for the "flaky"
    // page, then throws on every subsequent call, embedding a secret-shaped
    // substring in its message — the exact regression Decision 3's
    // `sanitizeLastError` read-boundary redaction exists to catch. This
    // succeed-then-fail shape is deliberate: scenario 2 below asserts the
    // page shows "Failed" (a page whose most recent attempt failed after a
    // PRIOR success), which is a different, distinct status from
    // `never_indexed` (a page that has never once succeeded) per
    // `deriveConfluencePageStatus` — a page that only ever fails would
    // render "Never indexed", not "Failed", making that assertion vacuous.
    // Every other page succeeds every time. `listDocumentRefs` returns `[]`
    // unconditionally — this suite proves connector_document_status/report
    // bookkeeping, not indexing's own document persistence or the
    // whole-source sweep's delete-diffing (both already covered elsewhere);
    // `deleteDocument` is a harmless no-op either way.
    const flakyPageAttemptCounts = new Map<string, number>();
    const documentIngest = {
      indexDocument: async (input: { sourceID: string }) => {
        if (input.sourceID === qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID)) {
          const attempt = (flakyPageAttemptCounts.get(input.sourceID) ?? 0) + 1;
          flakyPageAttemptCounts.set(input.sourceID, attempt);
          if (attempt > 1) {
            throw new Error(`Confluence API error: Authorization: Bearer ${RAW_SECRET_TOKEN} rejected by upstream`);
          }
        }
        return { documentId: input.sourceID, chunksIndexed: 0 };
      },
      deleteDocument: async () => {},
      listDocumentRefs: async () => [],
    };

    triggerFullSync = new TriggerFullSync({
      connectorRegistry,
      syncStateStore,
      documentIngest,
      documentStatusStore,
      tenantResolver: fakeTenantResolver,
      instances: runtimeInstances,
      clock: { now: () => new Date() },
      randomSource: { next: () => 0.5 },
    });

    const listDocumentStatus = new ListDocumentStatus({ documentStatusStore });
    // The second deliberate fake (see header comment) — indexing/'s
    // DocumentSummaryReader port. Returns a URL for ANY requested id
    // unconditionally, so this suite can observe a FAILED (never
    // successfully indexed) page in the report exactly as a real admin
    // would need to (R7/R8) without also standing up indexing/'s real
    // chunk/embed/enrich pipeline, which is not this suite's concern.
    const getDocumentSummaries = {
      getSummariesByIds: async (_tenantId: string, _source: string, sourceIds: readonly string[]) =>
        sourceIds.map((sourceId) => ({ sourceId, sourceUrl: `https://confluence.example.com/pages/${sourceId}` })),
    };
    const getConfluencePageReport = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    // A minimal always-valid LicenseStatusProvider — this suite has no
    // opinion on licensing gating (same as m6/m12).
    const licenseStatusProvider: LicenseStatusProvider = { getStatus: async () => ({ state: "valid" }) };
    const getLicenseStatus = new GetLicenseStatus({ licenseStatusProvider });

    const resolveSession = new ResolveSession({ sessionStore, clock });
    const logout = new Logout({ sessionStore });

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
      getLicenseStatus,
      licenseStatusProvider,
      listConflicts: unexercisedUseCase("listConflicts"),
      dismissConflict: unexercisedUseCase("dismissConflict"),
      revertResolution: unexercisedUseCase("revertResolution"),
      getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
      getWebhookHealth: unexercisedUseCase("getWebhookHealth"),
      getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
      updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
      getConfluencePageReport,
      retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
      clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
      redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
      getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
      getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
      listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
      // `ExportLlmUsageCsv.execute` is an async GENERATOR (streams CSV
      // chunks), not a Promise-returning method — `unexercisedUseCase`'s
      // shape doesn't fit it structurally, so this field gets its own
      // never-called stub matching the real shape instead.
      exportLlmUsageCsv: {
        // eslint-disable-next-line require-yield
        execute: async function* (): AsyncGenerator<string, void, void> {
          throw new Error("not exercised by this test: exportLlmUsageCsv");
        },
      },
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

  async function fetchReport(params: Record<string, string> = {}): Promise<{ status: number; body: { pages: ConfluencePageReportRowDto[]; nextCursor: string | null } }> {
    const url = new URL("/api/accounts/confluence-pages", baseURL);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const response = await fetch(url, { headers: { cookie: adminSessionCookie } });
    const body = (await response.json()) as { pages: ConfluencePageReportRowDto[]; nextCursor: string | null };
    return { status: response.status, body };
  }

  // PRD Testing / Key Scenarios → E2E, scenario 1: "Given a tenant with one
  // page_subtree container configured, when a page is added under its root
  // and the container syncs, then the admin report shows that new page with
  // a successful status after reload, and pages outside the subtree never
  // appear."
  it("shows a newly-added subtree page as successful after the container re-syncs, and never surfaces a page the container never delivered", async () => {
    await triggerFullSync.execute(tenantId, SOURCE, CONTAINER_KEY);

    const beforeAdd = await fetchReport();
    expect(beforeAdd.status).toBe(200);
    expect(beforeAdd.body.pages.map((row) => row.sourceId).sort()).toEqual(
      [qualifySourceId(CONNECTOR_INSTANCE, "202"), qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID)].sort(),
    );
    const page202Before = beforeAdd.body.pages.find((row) => row.sourceId === qualifySourceId(CONNECTOR_INSTANCE, "202"));
    expect(page202Before?.lastSuccessAt).not.toBeNull();
    expect(page202Before?.title).toBe("Subtree Child");
    expect(page202Before?.spaceKey).toBe("ARCH");

    // "A page is added under its root, and the container syncs" — no config
    // change (R3): the SAME container key, a fresh full sync that now
    // enumerates the new page too (see connectorAfterAdd's own script).
    connectorRegistry.set(SOURCE, connectorAfterAdd);
    await triggerFullSync.execute(tenantId, SOURCE, CONTAINER_KEY);

    const afterAdd = await fetchReport();
    expect(afterAdd.status).toBe(200);
    expect(afterAdd.body.pages.map((row) => row.sourceId).sort()).toEqual(
      [
        qualifySourceId(CONNECTOR_INSTANCE, "202"),
        qualifySourceId(CONNECTOR_INSTANCE, "203"),
        qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID),
      ].sort(),
    );
    const page203 = afterAdd.body.pages.find((row) => row.sourceId === qualifySourceId(CONNECTOR_INSTANCE, "203"));
    expect(page203).toBeDefined();
    expect(page203?.title).toBe("New Subtree Child");
    expect(page203?.lastSuccessAt).not.toBeNull();
    // Same underlying instant (Decision 2: "last_attempted_at and
    // last_success_at are set to the same timestamp" on success) — compared
    // by parsed value, not exact string equality, since
    // PgDocumentStatusStore's own pre-existing (WP2) column mapping formats
    // `last_attempted_at` via a `to_char(...)` microsecond-precision SQL
    // expression while `last_success_at` round-trips through the pg
    // driver's `Date`/`toISOString()` (millisecond precision) — a real
    // formatting difference between the two columns' read paths, not a
    // semantic one, and out of this WP's scope to change.
    expect(new Date(page203!.lastAttemptedAt).getTime()).toBe(new Date(page203!.lastSuccessAt!).getTime());
  });

  // PRD Testing / Key Scenarios → E2E, scenario 2: "Given a tenant with a
  // page whose most recent sync attempt failed, when an admin visits the
  // report, then that page shows 'Failed' with a sanitized error message,
  // and toggling 'needs attention only' isolates it."
  it("shows a failed page's sanitized error (never the raw secret) and isolates it under 'needs attention only'", async () => {
    // The raw, unsanitized error is retrievable directly in the table
    // (WP2's own acceptance criterion) — proves the SECRET really was
    // written, so the assertion below on the HTTP response is a genuine
    // redaction proof, not a tautology over data that was never secret.
    const raw = await setupClient.query<{ last_error: string | null }>(
      "SELECT last_error FROM connector_document_status WHERE tenant_id = $1 AND source = $2 AND source_id = $3;",
      [tenantId, SOURCE, qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID)],
    );
    expect(raw.rows[0]?.last_error).toContain(RAW_SECRET_TOKEN);

    const full = await fetchReport();
    const failingRow = full.body.pages.find((row) => row.sourceId === qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID));
    expect(failingRow).toBeDefined();
    // Succeeded on its first sync (scenario 1's "before add" full sync), then
    // failed on every attempt since — `lastSuccessAt` stays set to that
    // earlier success while `lastAttemptedAt` moves past it, which is
    // exactly the "most recent attempt failed" status this scenario claims
    // to prove (`failed`, not `never_indexed` — see `documentIngest` above).
    expect(failingRow?.lastSuccessAt).not.toBeNull();
    expect(new Date(failingRow!.lastSuccessAt!).getTime()).toBeLessThan(new Date(failingRow!.lastAttemptedAt).getTime());
    expect(failingRow?.lastError).not.toBeNull();
    expect(failingRow?.lastError).not.toContain(RAW_SECRET_TOKEN);
    expect(failingRow?.lastError).toContain("[REDACTED]");

    const filtered = await fetchReport({ needsAttentionOnly: "true" });
    expect(filtered.status).toBe(200);
    expect(filtered.body.pages).toHaveLength(1);
    expect(filtered.body.pages[0]!.sourceId).toBe(qualifySourceId(CONNECTOR_INSTANCE, FAILING_BARE_SOURCE_ID));
  });
});

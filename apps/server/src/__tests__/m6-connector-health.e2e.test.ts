// The SIXTH system E2E (docs/plans/plan-deliver-connector-health.md WP5's
// own Tests subsection — "extend m4-management-plane.e2e.test.ts or add
// m6-connector-health.e2e.test.ts"; this file takes the latter option, named
// after PRD Build Unit 6's own numbering since WP6 extends this same file
// with its own dedicated happy-path scenario, per that unit's Tests
// subsection). Mirrors m4-management-plane.e2e.test.ts's own real-Postgres,
// ephemeral-port, real-`fetch`-driven E2E boot pattern (plan-deliver-
// connector-health.md §0's own reference-file instruction) — compose the
// real adapters inline against compose Postgres, drop and re-run migrations
// in `beforeAll`, stand up the real `createAccountsServer` on
// `listen(0, "127.0.0.1")`, and drive the SCENARIOS under test ONLY via
// `fetch` against real HTTP (rule-testing rule 8). Fixture setup (tenant/
// admin provisioning) calls `RegisterAccount`/`Login` directly in-process —
// account registration is not itself under test here (m4 already covers
// it); this file's own scenarios begin at the first real HTTP call to a
// connector-health route.
//
// Real dependencies throughout, save ONE deliberate seam at the Connector
// SPI boundary (architecture rule 3 — "fakes/mocks only at ports"): a
// `FakeConnector` double controlled by this file's own mutable
// `connectorBehavior` object, standing in for a real third-party connector
// API client (Confluence/Slack/GitHub) the same way M1-M3's own E2E suites
// stub only the external network edge. Everything else —
// `PgSyncStateStore`, `SyncContainer`'s real paging/retry-policy dispatch,
// `RetryConnectorSync`'s real in-memory guard, `ClearConnectorQuarantine`'s
// real 3-field reset, accounts/'s real CASL gate and HTTP transport — is the
// real production class against real Postgres.
//
// Scenarios (PRD Testing / Key Scenarios, Unit 5 — plan-deliver-connector-
// health.md WP5's own E2E list):
//   1. Quarantined container -> "Clear quarantine" -> row reflects the
//      cleared state synchronously, over real HTTP.
//   2. "Retry sync now" -> immediate {status: "requested"} ack -> polling
//      the real store (never a fixed sleep, per Assumption A8's own test-
//      synchronization note) until the real background sync's actual
//      outcome is observable via GET /connectors/health.
//   3. Double-click idempotency: two concurrent real HTTP POST .../retry
//      calls for the SAME container produce exactly ONE real execution
//      (observed via the FakeConnector's own call count — accessible
//      directly in this same process, not over the wire).
//   4. The "enqueue call itself fails" flow (Decision 3's UX split — the
//      backend-observable precondition for the UI's "button re-enables,
//      inline row-level error appears" behavior, which itself is proven at
//      the React level by ConnectorsPanel.test.tsx; this backend-only E2E
//      harness never drives a real browser, so what this proves is that a
//      failing enqueue call returns promptly with a real error status
//      instead of hanging): retrying a container that is not configured for
//      the calling tenant returns 404 immediately.
//
// WP6 (this revision) adds its own dedicated scenario, per that unit's
// Tests subsection ("this unit's own dedicated happy-path scenario"):
//   5. A webhook container with parked events -> "Redeliver parked events"
//      -> immediate {status: "requested"} ack -> polling the real store
//      until the real (unmodified) DeliverPushEvents drain's actual outcome
//      is observable via GET /connectors/webhook-health (parkedCount back to
//      0). Real PgPushInboxStore/PgWebhookContainerStore throughout — the
//      only fake at this scenario's own boundary is a minimal DocumentIngest
//      (this suite proves inbox/health bookkeeping, not indexing itself).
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
  GetConnectorHealth,
  GetLicenseStatus,
  GetWebhookHealth,
  HashWasmPasswordHasher,
  ClearAccountConnectorQuarantine,
  Login,
  Logout,
  PgSessionStore,
  PgUserRepository,
  RedeliverAccountParkedEvents,
  RegisterAccount,
  ResolveSession,
  RetryAccountConnectorSync,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  type AccountsServerDeps,
} from "@knowhow/accounts";
import {
  ClearConnectorQuarantine,
  ConnectorError,
  DeliverPushEvents,
  ListConnectorHealth,
  PARKED_NEXT_ATTEMPT_AT,
  PgPushInboxStore,
  PgSyncStateStore,
  RetryConnectorSync,
  type Connector,
  type ConnectorDescriptor,
  type ConnectorInstanceConfig,
  type ConnectorRegistry,
  type FetchRequest,
  type FetchResponse,
} from "@knowhow/connectors-runtime";
import {
  ListWebhookContainerHealth,
  PgWebhookContainerStore,
  RedeliverParkedEvents,
} from "@knowhow/connectors-webhook";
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
const CONNECTOR_INSTANCE = "e2e-confluence";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

/** The one deliberate fake at this suite's Connector SPI boundary — see this
 *  file's own header comment. Mutable per-test via `connectorBehavior`, so
 *  different scenarios can reconfigure it without rebuilding the server.
 *  `calls` proves scenario 3's "exactly one execution" claim. */
type ConnectorBehavior = { mode: "succeed" | "fail-transient" };

function makeFakeConnector(behavior: ConnectorBehavior): Connector & { calls: number } {
  const connector = {
    calls: 0,
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest): Promise<FetchResponse> => {
      connector.calls += 1;
      if (behavior.mode === "fail-transient") {
        throw new ConnectorError("transient", "m6-e2e: simulated transient failure");
      }
      return { events: [], cursor: `e2e-cursor-${connector.calls}`, hasMore: false };
    },
    fetchAll: async (): Promise<FetchResponse> => {
      throw new Error("makeFakeConnector: fetchAll must not be called by an incremental retry");
    },
  };
  return connector;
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

/** Polling-with-timeout (rule-testing rule 6's sanctioned technique for E2E
 *  — the async remediation actions are fire-and-forget by design, so the
 *  real outcome is only observable by re-fetching the real store, never by
 *  awaiting a promise this test doesn't hold). */
async function pollConnectorHealth(
  baseURL: URL,
  sessionCookie: string,
  predicate: (row: { status: string; consecutiveFailures: number; lastIncrementalAt: string | null } | undefined) => boolean,
  timeoutMs = 10_000,
): Promise<{ status: string; consecutiveFailures: number; lastIncrementalAt: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(new URL("/api/accounts/connectors/health", baseURL), { headers: { cookie: sessionCookie } });
    const body = (await response.json()) as { connectorHealth: Array<{ connectorInstance: string; containerKey: string; status: string; consecutiveFailures: number; lastIncrementalAt: string | null }> };
    const row = body.connectorHealth.find((r) => r.connectorInstance === CONNECTOR_INSTANCE && r.containerKey === "ARCH");
    if (predicate(row)) {
      return row!;
    }
    if (Date.now() > deadline) {
      throw new Error(`pollConnectorHealth: timed out waiting for predicate (last seen: ${JSON.stringify(row)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** WP6's own polling helper — same technique as `pollConnectorHealth` above,
 *  scoped to a single webhook container by `containerId` instead of
 *  `(connectorInstance, containerKey)`. */
async function pollWebhookHealth(
  baseURL: URL,
  sessionCookie: string,
  containerId: string,
  predicate: (row: { parkedCount: number; lastDeliveredAt: string | null } | undefined) => boolean,
  timeoutMs = 10_000,
): Promise<{ parkedCount: number; lastDeliveredAt: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(new URL("/api/accounts/connectors/webhook-health", baseURL), { headers: { cookie: sessionCookie } });
    const body = (await response.json()) as { webhookHealth: Array<{ containerId: string; parkedCount: number; lastDeliveredAt: string | null }> };
    const row = body.webhookHealth.find((r) => r.containerId === containerId);
    if (predicate(row)) {
      return row!;
    }
    if (Date.now() > deadline) {
      throw new Error(`pollWebhookHealth: timed out waiting for predicate (last seen: ${JSON.stringify(row)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

describe("M6 connector health — pull-connector remediation actions over real HTTP + real Postgres", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  let adminSessionCookie: string;
  let tenantId: string;
  let webhookContainerId: string;
  const connectorBehavior: ConnectorBehavior = { mode: "succeed" };
  let fakeConnector: Connector & { calls: number };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    // Public-schema module tables `dropModuleSchemas` deliberately doesn't
    // cover (see its own header comment) — same defensive list m4/m5's own
    // beforeAll/afterAll already carry, needed here too since this suite
    // calls the real, TRACKED `runMigrations` against the SAME shared
    // compose/CI Postgres instance those files do (vitest.integration.
    // config.ts's own header comment: without this, a stale table left by
    // an earlier suite run collides with `runMigrations`' unconditional
    // CREATE TABLE once `dropModuleSchemas` has already wiped
    // `schema_migrations`'s bookkeeping of what's "already applied").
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
    // registration itself is not under test here; m4 already covers it) so
    // this test knows `tenantId` BEFORE the runtime `instances` config
    // (below) is built, which RetryConnectorSync needs to validate a
    // container is actually configured for the calling tenant. ---
    const tenantProvisioner = new PgTenantProvisioner(pool);
    const userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordHasher = new HashWasmPasswordHasher();
    const secureTokenGenerator = new CryptoSecureTokenGenerator();
    const clock = ACCOUNTS_SYSTEM_CLOCK;

    // A permissive no-op TenantEntitlementWriter — this suite has no
    // opinion on licensing/trials (m4's own scenario covers that); the
    // real RegisterAccount step still calls it unconditionally, so it must
    // be satisfied, not omitted.
    const tenantEntitlementWriter = { grantTrial: async () => {}, setLapsed: async () => {}, clear: async () => {} };
    const wikiIngressIssuer = stubWikiIngressIssuer();
    const wikiTenantConfigWriter = stubWikiTenantConfigWriter();
    const registerAccount = new RegisterAccount({ tenantProvisioner, userRepository, passwordHasher, tenantEntitlementWriter, wikiIngressIssuer, wikiTenantConfigWriter, clock });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS });

    const adminEmail = `admin-${randomUUID()}@m6-e2e.test`;
    const adminPassword = "a-strong-test-password-1";
    const registered = await registerAccount.execute({
      companyKey: `m6-e2e-${randomUUID()}`,
      companyName: "M6 E2E Co",
      adminEmail,
      adminPassword,
    });
    tenantId = registered.tenantId;

    const loggedIn = await login.execute({ email: adminEmail, password: adminPassword });
    if (!loggedIn.ok) {
      throw new Error("m6-e2e fixture: in-process login failed unexpectedly");
    }
    adminSessionCookie = `knowhow_session=${loggedIn.token}`;

    // --- The real connectors/runtime pieces, now that tenantId is known. ---
    const runtimeInstances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: CONNECTOR_INSTANCE,
        tenantId,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [
          { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
        ],
      },
    ];
    fakeConnector = makeFakeConnector(connectorBehavior);
    const connectorRegistry: ConnectorRegistry = new Map([[SOURCE, fakeConnector]]);

    const syncStateStore = new PgSyncStateStore({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) });
    // Minimal fake DocumentIngest — this suite proves sync-state bookkeeping,
    // not indexing; `FakeConnector`'s `fetchChanges` never returns events
    // to index, so these are never actually invoked.
    const documentIngest = {
      indexDocument: async () => ({ documentId: "unused", chunksIndexed: 0 }),
      deleteDocument: async () => {},
    };

    const listConnectorHealth = new ListConnectorHealth({ syncStateStore });
    const getConnectorHealth = new GetConnectorHealth({ listConnectorHealth });
    const retryConnectorSync = new RetryConnectorSync({
      connectorRegistry,
      syncStateStore,
      documentIngest,
      tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) },
      instances: runtimeInstances,
      clock: { now: () => new Date() },
      randomSource: { next: () => 0.5 },
    });
    const retryAccountConnectorSync = new RetryAccountConnectorSync({ retryConnectorSync });
    const clearConnectorQuarantine = new ClearConnectorQuarantine({ syncStateStore });
    const clearAccountConnectorQuarantine = new ClearAccountConnectorQuarantine({ clearConnectorQuarantine });

    // --- WP6's own fixture: a real webhook container, inserted directly
    // (fixture setup, not the scenario under test — mirrors this file's own
    // convention of seeding fixture rows via direct SQL, e.g. the
    // quarantined-row insert in the first `it()` below) — then the real
    // connectors/webhook + connectors/runtime pieces `RedeliverParkedEvents`
    // needs, wired the SAME way apps/server/src/main.ts wires them. ---
    const webhookContainerInsert = await setupClient.query<{ id: string }>(
      `INSERT INTO webhook_container (tenant_id, name, field_mapping, format, scopes, trust_tier, sensitivity)
       VALUES ($1, 'M6 E2E webhook feed', $2::jsonb, 'markdown', ARRAY['global'], 2, 'internal')
       RETURNING id;`,
      [tenantId, JSON.stringify({ sourceId: "data.id", content: "data.body" })],
    );
    webhookContainerId = webhookContainerInsert.rows[0]!.id;

    const webhookContainerStore = new PgWebhookContainerStore(pool);
    const pushInboxStore = new PgPushInboxStore({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) });
    const listWebhookContainerHealth = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });
    const getWebhookHealth = new GetWebhookHealth({ listWebhookContainerHealth });

    // Real DeliverPushEvents (unmodified) — the SAME
    // "one real internal indexing pass, no outbound third-party call" shape
    // apps/server/src/main.ts's own wiring uses; reuses the pull-connector
    // section's own minimal DocumentIngest fake above (this suite proves
    // inbox/health bookkeeping, not real indexing).
    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest,
      resolveContextDefaults: async () => ({ scopes: ["global"], trustTier: 2, sensitivity: "internal" }),
      clock: { now: () => new Date() },
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => {},
      onRowParked: () => {},
      // Awaited by DeliverPushEvents — return the promise (don't
      // fire-and-forget) so this suite's own parkedCount/lastDeliveredAt
      // polling assertions below can't race the bookkeeping write. See
      // deliver-push-events.ts's onDeliverySucceeded doc comment.
      onDeliverySucceeded: (rowTenantId, containerRef, at) => {
        return webhookContainerStore.recordDelivered(rowTenantId, containerRef, at).catch(() => {});
      },
      onDeliveryError: (rowTenantId, containerRef, error, at) => {
        return webhookContainerStore.recordDeliveryError(rowTenantId, containerRef, error, at).catch(() => {});
      },
    });
    const redeliverParkedEvents = new RedeliverParkedEvents({ pushInboxStore, deliverPushEvents, webhookContainerStore, clock: { now: () => new Date() } });
    const redeliverAccountParkedEvents = new RedeliverAccountParkedEvents({ redeliverParkedEvents });

    // A minimal always-valid LicenseStatusProvider — this suite has no
    // opinion on licensing gating either.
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
      getConnectorHealth,
      getWebhookHealth,
      getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
      updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
      getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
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

  it("clears a quarantined container's state synchronously, observable immediately over GET /connectors/health", async () => {
    // Seed a quarantined row directly (fixture setup, not the scenario
    // under test — mirrors sync-state.integration.test.ts's own fixture
    // convention).
    await setupClient.query(
      `INSERT INTO connector_sync_state (tenant_id, connector_instance, container_key, cursor, consecutive_failures, consecutive_error_runs, quarantined, last_error)
       VALUES ($1, $2, 'ARCH', 'pre-quarantine-cursor', 10, 12, true, 'auth failed')`,
      [tenantId, CONNECTOR_INSTANCE],
    );

    const before = await pollConnectorHealth(baseURL, adminSessionCookie, (row) => row?.status === "quarantined");
    expect(before.status).toBe("quarantined");

    const clearResponse = await fetch(new URL(`/api/accounts/connectors/${CONNECTOR_INSTANCE}/ARCH/clear-quarantine`, baseURL), {
      method: "POST",
      headers: { cookie: adminSessionCookie },
    });
    expect(clearResponse.status).toBe(204);

    const after = await pollConnectorHealth(baseURL, adminSessionCookie, (row) => row?.status !== "quarantined");
    expect(after.status).not.toBe("quarantined");
    expect(after.consecutiveFailures).toBe(0);
  });

  it("acknowledges 'Retry sync now' immediately, and a later reload reflects the real sync outcome", async () => {
    connectorBehavior.mode = "succeed";
    const callsBefore = fakeConnector.calls;

    const retryResponse = await fetch(new URL(`/api/accounts/connectors/${CONNECTOR_INSTANCE}/ARCH/retry`, baseURL), {
      method: "POST",
      headers: { cookie: adminSessionCookie },
    });
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toEqual({ status: "requested" });

    // The real background sync's outcome, observed only via a later reload
    // (polling-with-timeout, never a fixed sleep) — proves the async-by-
    // design contract end to end, not just that the ack came back fast.
    const after = await pollConnectorHealth(baseURL, adminSessionCookie, (row) => (row?.lastIncrementalAt ?? null) !== null);
    expect(after.status).toBe("healthy");
    expect(fakeConnector.calls).toBeGreaterThan(callsBefore);
  });

  it("double-click idempotency: two concurrent retry requests for the same container produce exactly one real execution", async () => {
    connectorBehavior.mode = "succeed";
    const callsBefore = fakeConnector.calls;

    const [first, second] = await Promise.all([
      fetch(new URL(`/api/accounts/connectors/${CONNECTOR_INSTANCE}/ARCH/retry`, baseURL), { method: "POST", headers: { cookie: adminSessionCookie } }),
      fetch(new URL(`/api/accounts/connectors/${CONNECTOR_INSTANCE}/ARCH/retry`, baseURL), { method: "POST", headers: { cookie: adminSessionCookie } }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toEqual({ status: "requested" });
    expect(await second.json()).toEqual({ status: "requested" });

    // Wait for whichever single execution the guard let through to settle,
    // then assert only ONE real connector call happened — the row's own
    // state alone can't distinguish "one run" from "two runs with the same
    // outcome," so this reads the fake connector's own call count directly
    // (same-process, not over the wire).
    await pollConnectorHealth(baseURL, adminSessionCookie, () => fakeConnector.calls > callsBefore);
    expect(fakeConnector.calls).toBe(callsBefore + 1);
  });

  it("returns 404 immediately (never hangs) when retrying a container not configured for the calling tenant — the backend precondition for the UI's button-re-enables/inline-error behavior", async () => {
    const start = Date.now();
    const response = await fetch(new URL(`/api/accounts/connectors/${CONNECTOR_INSTANCE}/NO-SUCH-CONTAINER/retry`, baseURL), {
      method: "POST",
      headers: { cookie: adminSessionCookie },
    });
    const elapsedMs = Date.now() - start;

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    // Well under the 500ms p95 NFR — proves this is a prompt error, not a
    // hang, which is what allows the UI to safely re-enable the button and
    // show an inline error immediately.
    expect(elapsedMs).toBeLessThan(5_000);
  });

  // WP6's own dedicated happy-path scenario (PRD Testing / Key Scenarios,
  // Unit 6) — parked events -> "Redeliver parked events" -> reload reflects
  // the real delivery outcome, via polling-with-timeout, never a fixed
  // sleep.
  it("acknowledges 'Redeliver parked events' immediately, and a later reload reflects the real delivery outcome (parkedCount back to 0)", async () => {
    // Seed one genuinely PARKED row directly (fixture setup, not the
    // scenario under test — mirrors the quarantined-row seed above).
    const upsertEvent = {
      type: "upsert",
      document: {
        sourceId: "m6-e2e-doc-1",
        sourceUrl: null,
        title: null,
        content: "hello from m6 e2e",
        format: "plaintext",
        assertedAt: "2026-08-08T00:00:00.000Z",
        metadata: {},
      },
    };
    await setupClient.query(
      `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
       VALUES ($1, 'webhook', $2, $3::jsonb, 5, $4);`,
      [tenantId, webhookContainerId, JSON.stringify(upsertEvent), PARKED_NEXT_ATTEMPT_AT],
    );

    const before = await pollWebhookHealth(baseURL, adminSessionCookie, webhookContainerId, (row) => (row?.parkedCount ?? 0) > 0);
    expect(before.parkedCount).toBe(1);

    const redeliverResponse = await fetch(new URL(`/api/accounts/webhook-containers/${webhookContainerId}/redeliver`, baseURL), {
      method: "POST",
      headers: { cookie: adminSessionCookie },
    });
    expect(redeliverResponse.status).toBe(200);
    expect(await redeliverResponse.json()).toEqual({ status: "requested" });

    // The real (unmodified) DeliverPushEvents drain's actual outcome,
    // observed only via a later reload (polling-with-timeout, never a fixed
    // sleep) — proves the async-by-design contract end to end for the
    // webhook family too, mirroring the pull-connector "Retry sync now"
    // scenario above.
    //
    // Regression note: `parkedCount === 0` alone is NOT a reliable "delivery
    // finished" signal here. `RedeliverParkedEvents.execute` un-parks the
    // row (clearing the PARKED sentinel `next_attempt_at`, which is all
    // `countParked` checks) as the FIRST step of its fire-and-forget chain
    // (redeliver-parked-events.ts's own "Assumption A8" — deliberately not
    // awaited by the HTTP response), strictly before `DeliverPushEvents`'s
    // own claim/deliver/bookkeeping sequence even starts — so `parkedCount`
    // can and reliably does hit 0 well before the row is actually delivered
    // and `lastDeliveredAt` is written. Waiting on `lastDeliveredAt` too (the
    // field this test actually asserts on below) is what makes the poll wait
    // for the real signal instead of racing it.
    const after = await pollWebhookHealth(
      baseURL,
      adminSessionCookie,
      webhookContainerId,
      (row) => (row?.parkedCount ?? 1) === 0 && row?.lastDeliveredAt != null,
    );
    expect(after.parkedCount).toBe(0);
    expect(after.lastDeliveredAt).not.toBeNull();
  });

  // Mirrors the pull-connector "returns 404 immediately ... not configured
  // for the calling tenant" scenario above, but for the webhook family's own
  // redeliver route — this is the real-Postgres regression proof for the bug
  // this file's own WP6 revision previously had no coverage for:
  // `RedeliverParkedEvents.execute` used to never check the container
  // existed/belonged to the tenant before calling `unparkContainer` (a raw
  // UPDATE that silently affects zero rows on a miss and never throws), so
  // this route always acked `{status: 'requested'}` (200) even for a
  // nonexistent or cross-tenant container id. Against the SAME real
  // `PgWebhookContainerStore` this suite already wires for the happy-path
  // scenario above.
  it("returns 404 immediately (never hangs) when redelivering a webhook container id that does not exist for the calling tenant", async () => {
    const start = Date.now();
    const response = await fetch(new URL(`/api/accounts/webhook-containers/${randomUUID()}/redeliver`, baseURL), {
      method: "POST",
      headers: { cookie: adminSessionCookie },
    });
    const elapsedMs = Date.now() - start;

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    // Well under the 500ms p95 NFR — same "prompt error, not a hang" proof
    // the retry-route test above makes.
    expect(elapsedMs).toBeLessThan(5_000);
  });
});

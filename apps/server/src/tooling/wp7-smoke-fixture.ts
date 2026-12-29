// WP7 (docs/plans/plan-deliver-connector-health.md) — one-off script to
// actually exercise tools/smoke-connector-health.mjs against a REAL,
// running accounts HTTP server backed by REAL Postgres, with a REAL fixture
// tenant/admin/connector-instance/webhook-container, so WP7's own report can
// state a genuine outcome instead of a hoped-for one.
//
// Mirrors apps/server/src/__tests__/m6-connector-health.e2e.test.ts's own
// boot pattern exactly (real Postgres, ephemeral-port real HTTP server,
// real accounts/connectors-runtime/connectors-webhook production classes),
// with the SAME one deliberate seam that file documents at its own header:
// a FakeConnector standing in for a real third-party connector API client at
// the Connector SPI boundary (architecture rule 3 — "fakes/mocks only at
// ports"), since this sandboxed dev environment has no real Confluence/
// Slack credentials or outbound network egress to a genuine third-party
// source. Everything else — PgSyncStateStore, PgWebhookContainerStore,
// PgPushInboxStore, DeliverPushEvents, the real accounts HTTP transport,
// CASL, the real rate limiter — is the real production class against real
// compose Postgres. This is NOT tools/smoke-connector-health.mjs itself
// being modified; it is run completely unmodified, as a genuine child
// process, against this real fixture server.
//
// Usage (from the repo root): doppler run --project knowhow --config dev -- \
//   pnpm exec tsx apps/server/src/tooling/wp7-smoke-fixture.ts
//
// Spawns tools/smoke-connector-health.mjs with its cwd set to REPO_ROOT
// (below), resolved from THIS FILE's own on-disk location via
// `import.meta.url` rather than a hardcoded absolute path — a hardcoded path
// only works on the one machine/checkout it was written on, breaking this
// post-deploy verification gate in CI, another engineer's checkout, or a git
// worktree.

import { StaticConnectorInstanceSource } from "@knowhow/connectors-runtime";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client as PgClient, Pool } from "pg";

import {
  createAccountsServer,
  CryptoSecureTokenGenerator,
  GetConnectorHealth,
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
  DeliverPushEvents,
  ListConnectorHealth,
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

import { runMigrations } from "../bootstrap/migrate.js";
import { stubWikiIngressIssuer, stubWikiTenantConfigWriter } from "../__tests__/support/wiki-provisioning-stubs.js";

// This file's own on-disk location is apps/server/src/tooling/ — four levels
// below the repo root — so REPO_ROOT is resolved from `import.meta.url`
// rather than assumed. See this file's header comment.
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(CURRENT_DIR, "../../../..");

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SESSION_TTL_MS = 60 * 60 * 1000;
const SOURCE = "confluence";
const CONNECTOR_INSTANCE = "wp7-smoke-confluence";
const CONTAINER_KEY = "ARCH";
const DESCRIPTOR: ConnectorDescriptor = {
  source: SOURCE,
  supportsIncremental: true,
  supportsDeletionEvents: false,
  containerNoun: "space",
};

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised: ${label}`);
    },
  };
}

async function main(): Promise<void> {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  await setupClient.connect();
  await runMigrations(setupClient);

  const tenantProvisioner = new PgTenantProvisioner(pool, pool);
  const userRepository = new PgUserRepository(pool, pool);
  const sessionStore = new PgSessionStore(pool, pool);
  const passwordHasher = new HashWasmPasswordHasher();
  const secureTokenGenerator = new CryptoSecureTokenGenerator();
  const clock = ACCOUNTS_SYSTEM_CLOCK;

  const wikiIngressIssuer = stubWikiIngressIssuer();
  const wikiTenantConfigWriter = stubWikiTenantConfigWriter();
  const registerAccount = new RegisterAccount({ tenantProvisioner, userRepository, passwordHasher, wikiIngressIssuer, wikiTenantConfigWriter, clock });
  const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs: SESSION_TTL_MS });

  const adminEmail = `admin-${randomUUID()}@wp7-smoke.test`;
  const adminPassword = "a-strong-test-password-1";
  // Seeded through the tenancy/accounts ports, never RegisterAccount: that is the install's
  // one-time claim, and this fixture must neither claim nor adopt a tenant of a real database.
  const { tenant } = await tenantProvisioner.provision({ key: `wp7-smoke-${randomUUID()}`, name: "WP7 Smoke Fixture Co" });
  await userRepository.insert({ tenantId: tenant.id, email: adminEmail, passwordHash: await passwordHasher.hash(adminPassword), role: "admin" });
  const tenantId = tenant.id;

  const loggedIn = await login.execute({ email: adminEmail, password: adminPassword });
  if (!loggedIn.ok) {
    throw new Error("wp7-smoke fixture: in-process login failed unexpectedly");
  }
  const adminSessionCookie = `knowhow_session=${loggedIn.token}`;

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

  // Deliberate fake at the Connector SPI boundary only (see header comment)
  // — a real fixture tenant/container/HTTP/Postgres stack everywhere else.
  const fakeConnector: Connector = {
    descriptor: DESCRIPTOR,
    fetchChanges: async (_req: FetchRequest): Promise<FetchResponse> => ({ events: [], cursor: `wp7-smoke-cursor-${Date.now()}`, hasMore: false }),
    fetchAll: async (): Promise<FetchResponse> => {
      throw new Error("wp7-smoke fakeConnector: fetchAll not expected");
    },
  };
  const connectorRegistry: ConnectorRegistry = new Map([[SOURCE, fakeConnector]]);

  const syncStateStore = new PgSyncStateStore({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) });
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
    instanceSource: new StaticConnectorInstanceSource(runtimeInstances),
    clock: { now: () => new Date() },
    randomSource: { next: () => 0.5 },
  });
  const retryAccountConnectorSync = new RetryAccountConnectorSync({ retryConnectorSync });
  const clearConnectorQuarantine = new ClearConnectorQuarantine({ syncStateStore });
  const clearAccountConnectorQuarantine = new ClearAccountConnectorQuarantine({ clearConnectorQuarantine });

  // Real fixture webhook container with one real PARKED event, inserted
  // directly (fixture setup — mirrors m6-connector-health.e2e.test.ts's own
  // convention).
  const webhookContainerInsert = await setupClient.query<{ id: string }>(
    `INSERT INTO webhook_container (tenant_id, name, field_mapping, format, scopes, trust_tier, sensitivity)
     VALUES ($1, 'WP7 smoke webhook feed', $2::jsonb, 'markdown', ARRAY['global'], 2, 'internal')
     RETURNING id;`,
    [tenantId, JSON.stringify({ sourceId: "data.id", content: "data.body" })],
  );
  const webhookContainerId = webhookContainerInsert.rows[0]!.id;

  const upsertEvent = {
    type: "upsert",
    document: {
      sourceId: "wp7-smoke-doc-1",
      sourceUrl: null,
      title: null,
      content: "hello from wp7 smoke fixture",
      format: "plaintext",
      assertedAt: new Date().toISOString(),
      metadata: {},
    },
  };
  const PARKED_NEXT_ATTEMPT_AT = "9999-12-31T23:59:59.999Z";
  await setupClient.query(
    `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
     VALUES ($1, 'webhook', $2, $3::jsonb, 5, $4);`,
    [tenantId, webhookContainerId, JSON.stringify(upsertEvent), PARKED_NEXT_ATTEMPT_AT],
  );

  const webhookContainerStore = new PgWebhookContainerStore(pool);
  const pushInboxStore = new PgPushInboxStore({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) });
  const listWebhookContainerHealth = new ListWebhookContainerHealth({ webhookContainerStore, pushInboxStore });
  const getWebhookHealth = new GetWebhookHealth({ listWebhookContainerHealth });

  const deliverPushEvents = new DeliverPushEvents({
    pushInboxStore,
    documentIngest,
    resolveContextDefaults: async () => ({ scopes: ["global"], trustTier: 2, sensitivity: "internal" }),
    clock: { now: () => new Date() },
    randomSource: { next: () => 0.5 },
    onInboxDrainTick: () => { /* noop */ },
    onRowParked: () => {},
    // Awaited by DeliverPushEvents — return the promise (don't fire-and-
    // forget) so a caller polling parkedCount/lastError can't observe the
    // inbox row gone before this bookkeeping write commits. See
    // deliver-push-events.ts's onDeliverySucceeded/onDeliveryError doc
    // comments and main.ts's identical wiring.
    onDeliverySucceeded: (rowTenantId, containerRef, at) => {
      return webhookContainerStore.recordDelivered(rowTenantId, containerRef, at).catch(() => {});
    },
    onDeliveryError: (rowTenantId, containerRef, error, at) => {
      return webhookContainerStore.recordDeliveryError(rowTenantId, containerRef, error, at).catch(() => {});
    },
  });
  const redeliverParkedEvents = new RedeliverParkedEvents({ pushInboxStore, deliverPushEvents, webhookContainerStore, clock: { now: () => new Date() } });
  const redeliverAccountParkedEvents = new RedeliverAccountParkedEvents({ redeliverParkedEvents });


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
    listConflicts: unexercisedUseCase("listConflicts"),
    dismissConflict: unexercisedUseCase("dismissConflict"),
    revertResolution: unexercisedUseCase("revertResolution"),
    getConnectorHealth,
    getConnectorFailingDocuments: { execute: () => Promise.resolve({ documents: [], total: 0 }) },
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
    exportLlmUsageCsv: {
      // Never actually invoked by this fixture (only the connector/webhook
      // health paths above are exercised — see this file's header comment).
      // The throw fires on the very first `.next()` call if that assumption
      // is ever wrong; the trailing `yield` exists only so this is a real
      // generator satisfying AsyncGenerator<string, void, void> and is never
      // reached (typescript:S3531).
      execute: async function* () {
        throw new Error("not exercised by this test: exportLlmUsageCsv");
        yield "";
      },
    },
    publicSignupEnabled: true,
    getInstallStatus: { execute: async () => ({ claimed: false }) },
    sessionTtlMs: SESSION_TTL_MS,
    trustedProxyHops: 0,
  };

  const accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
  await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
  const address = accountsServer.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  console.log(`wp7-smoke: real fixture server up at ${baseUrl}`);
  console.log(`wp7-smoke: tenantId=${tenantId} connectorInstance=${CONNECTOR_INSTANCE} containerKey=${CONTAINER_KEY} webhookContainerId=${webhookContainerId}`);

  // Genuinely spawn the real, unmodified tools/smoke-connector-health.mjs
  // as a child process against this real fixture server.
  const exitCode: number = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["tools/smoke-connector-health.mjs"],
      {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: {
          ...process.env,
          SMOKE_BASE_URL: baseUrl,
          SMOKE_SESSION_COOKIE: adminSessionCookie,
          SMOKE_FIXTURE_CONNECTOR_INSTANCE: CONNECTOR_INSTANCE,
          SMOKE_FIXTURE_CONTAINER_KEY: CONTAINER_KEY,
          SMOKE_FIXTURE_WEBHOOK_CONTAINER_ID: webhookContainerId,
        },
      },
    );
    child.on("close", (code) => {
      resolve(code ?? 1);
    });
  });

  console.log(`wp7-smoke: tools/smoke-connector-health.mjs exited with code ${exitCode}`);

  await accountsServer.close();
  await setupClient.query("DELETE FROM connector_push_inbox WHERE tenant_id = $1;", [tenantId]);
  await setupClient.query("DELETE FROM webhook_container WHERE tenant_id = $1;", [tenantId]);
  await setupClient.query("DELETE FROM connector_sync_state WHERE tenant_id = $1;", [tenantId]);
  await setupClient.end();
  await pool.end();

  process.exit(exitCode);
}

try {
  await main();
} catch (error) {
  console.error("wp7-smoke: fixture script failed", error);
  process.exit(1);
}

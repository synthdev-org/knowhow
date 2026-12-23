// E2E for the admin Home "activity" read model (docs/specs/spec-activity.md).
// Real Postgres + real createAccountsServer over real HTTP; the real in-memory
// recorders, the real SyncContainer (hooked to the real registry), the real
// PgIndexingActivityReader and the real GetActivity. Fakes only at ports: a
// gated Connector and an empty llm-usage summary. Search->recorder recording is
// covered by search/'s own unit tests (a full Search needs the whole retrieval
// stack); here the same InMemoryQueryActivity is fed through its write port.
//
// Requires the `postgres` compose service: docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAccountsServer,
  CryptoSecureTokenGenerator,
  GetActivity,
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
  InMemorySyncActivity,
  PgSyncStateStore,
  ListSyncActivity,
  SyncContainer,
  type Connector,
  type ConnectorDescriptor,
  type ConnectorInstanceConfig,
  type FetchResponse,
  StaticConnectorInstanceSource,
} from "@knowhow/connectors-runtime";
import { GetIndexingActivity, PgIndexingActivityReader } from "@knowhow/indexing";
import { InMemoryQueryActivity } from "@knowhow/search";
import { PgTenantProvisioner, ProvisionTenant } from "@knowhow/tenancy";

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
const DESCRIPTOR: ConnectorDescriptor = { source: SOURCE, supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "space" };
const OK_TENANT_RESOLVER = { resolve: async () => ({ ok: true as const, dbTarget: null }) };

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

describe("activity read model — GET /api/accounts/activity over real HTTP + real Postgres", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  const servers: Array<{ close: () => Promise<void> }> = [];
  let enabledURL: URL;
  let disabledURL: URL;
  let cookieA: string;
  let cookieB: string;
  let tenantA: string;
  let tenantB: string;
  let syncContainer: SyncContainer;
  let queryActivity: InMemoryQueryActivity;
  // Mutable clock so the 5s per-tenant cache is stepped past deterministically.
  let nowMs = Date.now();
  let enteredFetch: () => void;
  let releaseFetch: (r: FetchResponse) => void;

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

    const userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordHasher = new HashWasmPasswordHasher();
    const clock = ACCOUNTS_SYSTEM_CLOCK;
    const registerAccount = new RegisterAccount({
      tenantProvisioner: new PgTenantProvisioner(pool, pool),
      userRepository,
      passwordHasher,
      wikiIngressIssuer: stubWikiIngressIssuer(),
      wikiTenantConfigWriter: stubWikiTenantConfigWriter(),
      clock,
    });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator: new CryptoSecureTokenGenerator(), clock, sessionTtlMs: SESSION_TTL_MS });

    const password = "a-strong-test-password-1";
    // RegisterAccount is first-run-claim only (one install, one claim): tenant A goes through it,
    // tenant B is a second tenant provisioned via tenancy/ with an admin inserted through the real repository.
    const loginAs = async (tenantId: string, email: string) => {
      const loggedIn = await login.execute({ email, password });
      if (!loggedIn.ok) throw new Error("activity-e2e fixture: login failed");
      return { tenantId, cookie: `knowhow_session=${loggedIn.token}` };
    };
    const provision = async (label: string) => {
      const email = `admin-${randomUUID()}@activity-e2e.test`;
      const key = `act-${label}-${randomUUID()}`;
      if (label === "a") {
        const registered = await registerAccount.execute({ companyKey: key, companyName: `Activity ${label}`, adminEmail: email, adminPassword: password });
        return loginAs(registered.tenantId, email);
      }
      const { tenant } = await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool, pool) }).execute({ key, name: `Activity ${label}` });
      await userRepository.insert({ tenantId: tenant.id, email, passwordHash: await passwordHasher.hash(password), role: "admin" });
      return loginAs(tenant.id, email);
    };
    ({ tenantId: tenantA, cookie: cookieA } = await provision("a"));
    ({ tenantId: tenantB, cookie: cookieB } = await provision("b"));

    // Real registry + real SyncContainer; the connector blocks mid-fetch so the run is observably in flight.
    const syncActivity = new InMemorySyncActivity(() => randomUUID());
    queryActivity = new InMemoryQueryActivity({ now: () => new Date(nowMs) });
    const gated: Connector = {
      descriptor: DESCRIPTOR,
      fetchChanges: () =>
        new Promise<FetchResponse>((resolve) => {
          releaseFetch = resolve;
          enteredFetch();
        }),
      fetchAll: async () => {
        throw new Error("fetchAll not expected");
      },
    };
    const instances: ConnectorInstanceConfig[] = [
      {
        connectorInstance: "act-confluence",
        tenantId: tenantA,
        source: SOURCE,
        defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        containers: [{ containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }],
      },
    ];
    const syncStateStore = new PgSyncStateStore({ default: pool }, OK_TENANT_RESOLVER);
    syncContainer = new SyncContainer({
      connectorRegistry: new Map([[SOURCE, gated]]),
      syncStateStore,
      documentIngest: { indexDocument: async () => ({ documentId: "unused", chunksIndexed: 0 }), deleteDocument: async () => {} },
      tenantResolver: OK_TENANT_RESOLVER,
      instanceSource: new StaticConnectorInstanceSource(instances),
      clock: { now: () => new Date() },
      randomSource: { next: () => 0.5 },
      syncActivity,
    });

    const getActivity = new GetActivity({
      listSyncActivity: new ListSyncActivity(syncActivity),
      queryActivity,
      getIndexingActivity: new GetIndexingActivity({ tenantResolver: OK_TENANT_RESOLVER, reader: new PgIndexingActivityReader({ default: pool }, OK_TENANT_RESOLVER) }),
      getUsageSummary: { execute: async () => [] },
      clock: { now: () => new Date(nowMs) },
    });

    const baseDeps = {
      registerAccount,
      login,
      logout: new Logout({ sessionStore }),
      resolveSession: new ResolveSession({ sessionStore, clock }),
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
      sessionTtlMs: SESSION_TTL_MS,
      trustedProxyHops: 0,
    } as unknown as AccountsServerDeps;

    const listen = async (deps: AccountsServerDeps): Promise<URL> => {
      const s = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
      servers.push(s);
      await new Promise<void>((resolve) => s.server.listen(0, "127.0.0.1", resolve));
      return new URL(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/`);
    };
    enabledURL = await listen({ ...baseDeps, getActivity });
    // ACTIVITY_ENABLED=false at the composition root => getActivity is never wired.
    disabledURL = await listen(baseDeps);
  });

  afterAll(async () => {
    for (const s of servers) await s.close();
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

  const get = (base: URL, cookie?: string) => fetch(new URL("/api/accounts/activity", base), cookie ? { headers: { cookie } } : {});

  it("rejects a request with no session (401)", async () => {
    expect((await get(enabledURL)).status).toBe(401);
  });

  it("is 404 when the feature is off (ACTIVITY_ENABLED=false wiring)", async () => {
    expect((await get(disabledURL, cookieA)).status).toBe(404);
  });

  it("shows a running sync and query counts only to the owning tenant, then clears when the sync ends", async () => {
    // Previous full minute: record, then step the clock into the next minute.
    nowMs = Math.floor(Date.now() / 60_000) * 60_000 + 5_000;
    queryActivity.record({ tenantId: tenantA, durationMs: 20, failed: false });
    queryActivity.record({ tenantId: tenantA, durationMs: 30, failed: true });
    nowMs += 60_000;

    const entered = new Promise<void>((resolve) => {
      enteredFetch = resolve;
    });
    const run = syncContainer.execute(tenantA, "act-confluence", "ARCH", "incremental");
    await entered;

    const resA = await get(enabledURL, cookieA);
    expect(resA.status).toBe(200);
    expect(resA.headers.get("cache-control")).toBe("no-store");
    const a = (await resA.json()) as { syncsInFlight: Array<{ connectorInstance: string; containerKey: string; mode: string }>; queries: { lastMinute: number; lastHour: number; errorsLastHour: number }; indexing: { chunksLastHour: number }; llm: { callsLastHour: number } };
    expect(a.syncsInFlight).toHaveLength(1);
    expect(a.syncsInFlight[0]).toMatchObject({ connectorInstance: "act-confluence", containerKey: "ARCH", mode: "incremental" });
    expect(a.queries).toMatchObject({ lastMinute: 2, lastHour: 2, errorsLastHour: 1 });
    expect(a.indexing.chunksLastHour).toBe(0);
    expect(a.llm.callsLastHour).toBe(0);

    // Tenant isolation: tenant B sees none of tenant A's activity.
    const b = (await (await get(enabledURL, cookieB)).json()) as { syncsInFlight: unknown[]; queries: { lastHour: number } };
    expect(b.syncsInFlight).toEqual([]);
    expect(b.queries.lastHour).toBe(0);

    releaseFetch({ events: [], cursor: "c1", hasMore: false });
    await run;
    nowMs += 6_000; // past the 5s cache TTL
    const after = (await (await get(enabledURL, cookieA)).json()) as { syncsInFlight: unknown[] };
    expect(after.syncsInFlight).toEqual([]);
  });
});

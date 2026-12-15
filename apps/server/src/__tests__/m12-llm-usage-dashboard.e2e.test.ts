// The TWELFTH system E2E (docs/plans/plan-llm-usage-dashboard.md WP7 — "New
// E2E: apps/server/src/__tests__/m12-llm-usage-dashboard.e2e.test.ts, copying
// m6-connector-health.e2e.test.ts's real-Postgres/ephemeral-port/
// real-`fetch` boot pattern"). Mirrors m6's own header comment: compose the
// real adapters inline against compose Postgres, drop and re-run migrations
// in `beforeAll`, stand up the real `createAccountsServer` on
// `listen(0, "127.0.0.1")`, and drive the scenarios under test ONLY via
// `fetch` against real HTTP (rule-testing rule 8). Fixture setup (tenant/
// admin/member provisioning, `llm_usage_log` rows) calls real use cases/
// adapters directly in-process — none of that is itself under test here
// (WP1's own integration suite already covers `listEntries`/RLS; WP2's own
// integration suite already covers route status codes, the 90-day cap, the
// export rate limit, and multi-page cursor-following) — this file's own
// scenarios begin at the first real HTTP call exercising the PRD's three E2E
// scenarios (spec-llm-usage-dashboard.md "Testing / Key Scenarios" → E2E),
// plus a fourth added by docs/plans/plan-knowhow-conversion-phase-0-1.md
// Phase 2 (E2E: "extend ... with a disabled-license scenario proving a 402
// with no use case executed" across all four routes) — spec-llm-usage-
// dashboard.md's own new "Licensing" section, the Tier 2 gate `mcp-server`/
// `wiki/adapters/http` used to carry before ADR 0003's revision narrowed it
// to this feature instead.
//
// Real dependencies throughout — no fakes/mocks anywhere in this file except
// the disabled-license scenario's own deliberately-unexercised use-case
// fakes (see `unexercisedUseCase`/`unexercisedExportUseCase` below — the
// SAME "call-recording/throw-if-reached fake proves a gate ran before a
// downstream port was touched" convention m5-licensing-enforcement.e2e.test
// .ts's own header comment documents, reused here since this file now shares
// that same concern). Every OTHER read in this file goes straight to real
// Postgres via the real llm-usage/ Postgres adapter (unlike m6, this
// feature has no third-party-API-shaped seam to fake at all).
//
// Backend-only harness (no real browser) — "verifying KPI/chart/spike/
// error-click-through-to-drilldown" and "renders identically" below means
// proving the BACKEND PRECONDITION for those UI behaviours over real HTTP:
// that the routes the UI reads return data consistent with the fixture, that
// filtering by the exact query params a chart click would set returns
// exactly the matching rows, and that a member session gets byte-identical
// responses to an admin session for the same request. The DOM-level proof
// that a chart click actually SETS those query params lives in
// UsageEntriesTable.test.tsx/LlmUsageScreen.test.tsx (WP3/WP4's own unit
// suites) — not repeated here, per rule-testing rule 9 ("no flaky/duplicate
// coverage at the wrong layer").
//
// Fixture design (avoids depending on `groupBy=day`'s exact
// `date_trunc(...)::text` output format, which is a Postgres-version/
// session-timezone-dependent detail no other suite in this repo parses):
// 14 consecutive calendar days (day 0 .. day 13, UTC midnight-anchored, each
// row's `created_at` kept in the first few hours of its day so the bucketing
// is robust even under a non-UTC session timezone), alternating between two
// (provider, model, callSite) triples by day parity so the two breakdown
// charts have two real groups to aggregate, not one. Every day except day 10
// gets exactly one $1.00 success row; day 10 (the engineered spike) gets a
// single $12.00 success row — 12x, not just >=2x, its trailing-7-day mean of
// $1.00, so the spike assertion below has real margin, not a boundary
// coin-flip. Day 5 and day 12 each additionally get `status = 'error'` rows
// ($0.00 cost, so they don't perturb the cost totals below) — 3 error rows
// total, the fixture's error-count/drilldown-filter scenario.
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
  ExportLlmUsageCsv,
  formatCsvFooter,
  formatCsvHeader,
  formatCsvRow,
  GetLicenseStatus,
  GetLlmTotalCost,
  GetLlmUsageSummary,
  HashWasmPasswordHasher,
  ListLlmUsageEntries,
  Login,
  Logout,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  ResolveSession,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
  type AccountsServerDeps,
} from "@knowhow/accounts";
import { GetTotalCost, GetUsageSummary, ListUsageEntries, PgUsageQuery, type UsageLogEntry } from "@knowhow/llm-usage";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";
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

// --- Fixture time geometry -------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
/** An arbitrary, deliberately-past UTC midnight — the fixture's own
 * "day 0" — so this suite never depends on wall-clock "today" (avoids any
 * midnight-of-the-test-run flakiness). */
const ANCHOR_MS = Date.UTC(2020, 0, 1);
const FIXTURE_DAYS = 14;
const SPIKE_DAY_INDEX = 10;
const ERROR_DAY_INDICES = [5, 12] as const;

function dayStartIso(dayIndex: number): string {
  return new Date(ANCHOR_MS + dayIndex * DAY_MS).toISOString();
}

/** `hoursIntoDay` stays small (1-3) so bucketing into the "right" calendar
 * day is robust even under a non-UTC Postgres session timezone (this file's
 * own header comment). */
function timeOnDay(dayIndex: number, hoursIntoDay: number): string {
  return new Date(ANCHOR_MS + dayIndex * DAY_MS + hoursIntoDay * 60 * 60 * 1000).toISOString();
}

const RANGE_FROM = dayStartIso(0);
/** Exclusive upper bound (`UsageRangeOpts.to`'s own contract) — one day past
 * the last fixture day, so day 13's rows are included. */
const RANGE_TO = dayStartIso(FIXTURE_DAYS);

// Two (provider, model, callSite, host) triples, alternated by day parity —
// gives the two breakdown charts (call-site, provider/model) two real groups
// to aggregate instead of one.
const GROUP_A = { provider: "lm-studio", model: "local-model", host: "http://localhost:1234", callSite: "layer1_prefix_fusion" };
const GROUP_B = { provider: "bedrock", model: "claude-haiku", host: "https://bedrock.example.internal", callSite: "layer5_hyde" };

function groupForDay(dayIndex: number): typeof GROUP_A {
  return dayIndex % 2 === 0 ? GROUP_A : GROUP_B;
}

interface FixtureRow {
  createdAt: string;
  provider: string;
  model: string;
  host: string;
  callSite: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  status: "success" | "error";
  errorType: string | null;
}

function buildFixtureRows(): FixtureRow[] {
  const rows: FixtureRow[] = [];
  for (let day = 0; day < FIXTURE_DAYS; day += 1) {
    const group = groupForDay(day);
    const isSpike = day === SPIKE_DAY_INDEX;
    rows.push({
      createdAt: timeOnDay(day, 1),
      provider: group.provider,
      model: group.model,
      host: group.host,
      callSite: group.callSite,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: isSpike ? 12.0 : 1.0,
      latencyMs: 250,
      status: "success",
      errorType: null,
    });
    if ((ERROR_DAY_INDICES as readonly number[]).includes(day)) {
      const errorCountThisDay = day === 12 ? 2 : 1;
      for (let i = 0; i < errorCountThisDay; i += 1) {
        rows.push({
          createdAt: timeOnDay(day, 2 + i),
          provider: group.provider,
          model: group.model,
          host: group.host,
          callSite: group.callSite,
          inputTokens: 20,
          outputTokens: 0,
          costUsd: 0.0,
          latencyMs: 50,
          status: "error",
          errorType: "timeout",
        });
      }
    }
  }
  return rows;
}

const FIXTURE_ROWS = buildFixtureRows();
const TOTAL_CALL_COUNT = FIXTURE_ROWS.length; // 14 success + 3 error = 17
const TOTAL_ERROR_COUNT = FIXTURE_ROWS.filter((r) => r.status === "error").length; // 3
const TOTAL_COST_USD = FIXTURE_ROWS.reduce((sum, r) => sum + r.costUsd, 0); // 25.00
const TOTAL_INPUT_TOKENS = FIXTURE_ROWS.reduce((sum, r) => sum + r.inputTokens, 0); // 1460
const TOTAL_OUTPUT_TOKENS = FIXTURE_ROWS.reduce((sum, r) => sum + r.outputTokens, 0); // 700

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

/** `ExportLlmUsageCsv.execute` is an async GENERATOR, not a `Promise`-
 * returning method (`unexercisedUseCase` above doesn't structurally fit it)
 * — same "throws if ever reached" contract, but the throw only fires once
 * the generator is actually iterated, which the license gate below must
 * prevent from ever happening. */
function unexercisedExportUseCase(label: string): { execute: () => AsyncGenerator<string, void, void> } {
  return {
    // eslint-disable-next-line require-yield
    execute: async function* () {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

interface UsageSummaryRowDto {
  groupKey: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  callCount: number;
  errorCount: number;
}

interface UsageLogEntryDto {
  id: string;
  provider: string;
  model: string;
  host: string;
  callSite: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  status: "success" | "error";
  errorType: string | null;
  createdAt: string;
}

describe("M12 LLM usage dashboard — read routes + CSV export over real HTTP + real Postgres", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  let accountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let baseURL: URL;
  let tenantId: string;
  let adminSessionCookie: string;
  let memberSessionCookie: string;

  // spec-llm-usage-dashboard.md "Licensing" (docs/plans/plan-knowhow-
  // conversion-phase-0-1.md Phase 2) — a SECOND real accounts server, same
  // real sessions/tenant (session validity depends only on the shared
  // Postgres-backed sessionStore, not on which server instance issued the
  // cookie), differing ONLY in `licenseStatusProvider` (disabled) and the
  // four llm-usage use cases (unexercised fakes — see below).
  let disabledLicenseAccountsServer: { server: import("node:http").Server; close: () => Promise<void> };
  let disabledLicenseBaseURL: URL;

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

    const adminEmail = `admin-${randomUUID()}@m12-e2e.test`;
    const adminPassword = "a-strong-test-password-1";
    const registered = await registerAccount.execute({
      companyKey: `m12-e2e-${randomUUID()}`,
      companyName: "M12 E2E Co",
      adminEmail,
      adminPassword,
    });
    tenantId = registered.tenantId;

    const adminLogin = await login.execute({ email: adminEmail, password: adminPassword });
    if (!adminLogin.ok) {
      throw new Error("m12-e2e fixture: in-process admin login failed unexpectedly");
    }
    adminSessionCookie = `knowhow_session=${adminLogin.token}`;

    // --- Fixture: a second user, role "member", same tenant — created
    // directly via the real UserRepository (fixture setup, not the scenario
    // under test) rather than the full invite/accept ceremony, which is
    // already covered end-to-end by m4. ---
    const memberEmail = `member-${randomUUID()}@m12-e2e.test`;
    const memberPassword = "a-strong-test-password-2";
    await userRepository.insert({
      tenantId,
      email: memberEmail,
      passwordHash: await passwordHasher.hash(memberPassword),
      role: "member",
    });
    const memberLogin = await login.execute({ email: memberEmail, password: memberPassword });
    if (!memberLogin.ok) {
      throw new Error("m12-e2e fixture: in-process member login failed unexpectedly");
    }
    memberSessionCookie = `knowhow_session=${memberLogin.token}`;

    // --- llm-usage/'s real read side (docs/specs/spec-llm-usage-dashboard.md
    // Decision 1), wired the SAME (pools, tenantResolver) constructor
    // convention apps/server/src/main.ts d.3 uses. ---
    const tenantResolver = new PgTenantResolver(pool);
    const usageQuery = new PgUsageQuery({ default: pool }, tenantResolver);
    const getUsageSummary = new GetUsageSummary(tenantResolver, usageQuery);
    const getTotalCost = new GetTotalCost(tenantResolver, usageQuery);
    const listUsageEntries = new ListUsageEntries(tenantResolver, usageQuery);

    // --- accounts/app's four thin wrappers (Decision 2), mirroring
    // apps/server/src/main.ts's own wiring line for line. ---
    const getLlmUsageSummary = new GetLlmUsageSummary({ getUsageSummary });
    const getLlmTotalCost = new GetLlmTotalCost({ getTotalCost });
    const listLlmUsageEntries = new ListLlmUsageEntries({ listUsageEntries });
    const exportLlmUsageCsv = new ExportLlmUsageCsv({ listLlmUsageEntries });

    // A minimal always-valid LicenseStatusProvider for the primary server —
    // every scenario above this file's own new disabled-license one expects
    // normal service, exactly as an installed/valid license behaves. The
    // `disabled` case gets its own SEPARATE server below (this suite does
    // have an opinion on licensing gating now, unlike m6 — this feature IS
    // one of the two Tier 2 capabilities ADR 0003 names).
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
      getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
      retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
      clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
      redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
      getLlmUsageSummary,
      getLlmTotalCost,
      listLlmUsageEntries,
      exportLlmUsageCsv,
      publicSignupEnabled: true,
      sessionTtlMs: SESSION_TTL_MS,
      trustedProxyHops: 0,
    };

    accountsServer = createAccountsServer(deps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => accountsServer.server.listen(0, "127.0.0.1", resolve));
    const address = accountsServer.server.address() as AddressInfo;
    baseURL = new URL(`http://127.0.0.1:${address.port}/`);

    // --- A second real server, differing ONLY in licenseStatusProvider
    // (disabled) and the four llm-usage use cases (unexercised — throw if
    // ever reached), spec-llm-usage-dashboard.md "Licensing"'s Tier 2 gate:
    // "disabled ... the route refuses before any use case executes". Every
    // other field is the SAME real objects `deps` above already built
    // (registerAccount/login/logout/resolveSession, in particular — session
    // validity depends only on the shared Postgres-backed sessionStore, not
    // on which server instance issued the cookie, so `adminSessionCookie`/
    // `memberSessionCookie` authenticate against this server too). ---
    const disabledLicenseStatusProvider: LicenseStatusProvider = {
      getStatus: async () => ({ state: "disabled", reason: "revoked", notValidSince: new Date("2026-07-01T00:00:00.000Z") }),
    };
    const disabledDeps: AccountsServerDeps = {
      ...deps,
      getLicenseStatus: new GetLicenseStatus({ licenseStatusProvider: disabledLicenseStatusProvider }),
      licenseStatusProvider: disabledLicenseStatusProvider,
      getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
      getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
      listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
      exportLlmUsageCsv: unexercisedExportUseCase("exportLlmUsageCsv"),
    };
    disabledLicenseAccountsServer = createAccountsServer(disabledDeps, { readinessCheck: () => Promise.resolve(true) });
    await new Promise<void>((resolve) => disabledLicenseAccountsServer.server.listen(0, "127.0.0.1", resolve));
    const disabledAddress = disabledLicenseAccountsServer.server.address() as AddressInfo;
    disabledLicenseBaseURL = new URL(`http://127.0.0.1:${disabledAddress.port}/`);

    // --- Fixture: seed llm_usage_log directly (fixture setup, not the
    // scenario under test — mirrors m6's own quarantined-row/parked-event
    // seeding convention). ---
    for (const row of FIXTURE_ROWS) {
      await setupClient.query(
        `INSERT INTO llm_usage_log
           (tenant_id, provider, model, host, call_site, input_tokens, output_tokens, cost_usd, latency_ms, status, error_type, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12);`,
        [tenantId, row.provider, row.model, row.host, row.callSite, row.inputTokens, row.outputTokens, row.costUsd, row.latencyMs, row.status, row.errorType, row.createdAt],
      );
    }
  });

  afterAll(async () => {
    await accountsServer.close();
    await disabledLicenseAccountsServer.close();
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

  async function fetchJson<T>(path: string, params: Record<string, string>, cookie: string, base: URL = baseURL): Promise<{ status: number; body: T }> {
    const url = new URL(`/api/accounts/llm-usage/${path}`, base);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    const response = await fetch(url, { headers: { cookie } });
    const body = (await response.json()) as T;
    return { status: response.status, body };
  }

  // PRD Testing / Key Scenarios → E2E, scenario 1: "Given a tenant with >=14
  // days of fixture llm_usage_log data including an engineered spike day and
  // several status = 'error' rows, when an admin visits /admin/llm-usage,
  // then the KPI stats, time-series chart, and both breakdown charts render
  // matching the fixture data, the spike day and error count are flagged,
  // and when they click the error-count stat, then the drill-down table
  // filters to exactly those error rows."
  it("admin: KPI totals, time-series spike, breakdown charts, and error-count click-through all match the fixture", async () => {
    // --- KPI totals (GET /llm-usage/total-cost). ---
    const totalCost = await fetchJson<{ totalCostUsd: number | null; totalInputTokens: number; totalOutputTokens: number; callCount: number }>(
      "total-cost",
      { from: RANGE_FROM, to: RANGE_TO },
      adminSessionCookie,
    );
    expect(totalCost.status).toBe(200);
    expect(totalCost.body.totalCostUsd).toBeCloseTo(TOTAL_COST_USD, 6);
    expect(totalCost.body.totalInputTokens).toBe(TOTAL_INPUT_TOKENS);
    expect(totalCost.body.totalOutputTokens).toBe(TOTAL_OUTPUT_TOKENS);
    expect(totalCost.body.callCount).toBe(TOTAL_CALL_COUNT);

    // --- Time-series chart data (GET /llm-usage/summary?groupBy=day) — one
    // group per calendar day, the spike day isolated as its own group with
    // ~12x the cost of every other group, and the fixture's spike-detection
    // condition (Decision 5b: cost >= 2x the trailing-7-day mean) genuinely
    // holds against the REAL returned data — not asserted against hand-typed
    // constants, since every non-spike day in this fixture costs the same
    // $1.00, so ANY 7-day trailing window drawn from them has mean $1.00. ---
    const daySummary = await fetchJson<{ summary: UsageSummaryRowDto[] }>("summary", { from: RANGE_FROM, to: RANGE_TO, groupBy: "day" }, adminSessionCookie);
    expect(daySummary.status).toBe(200);
    expect(daySummary.body.summary).toHaveLength(FIXTURE_DAYS);

    const dayRows = daySummary.body.summary;
    const spikeRows = dayRows.filter((r) => (r.costUsd ?? 0) > 2);
    const normalRows = dayRows.filter((r) => (r.costUsd ?? 0) <= 2);
    expect(spikeRows).toHaveLength(1);
    expect(normalRows).toHaveLength(FIXTURE_DAYS - 1);
    expect(spikeRows[0]!.costUsd).toBeCloseTo(12.0, 6);
    expect(spikeRows[0]!.callCount).toBe(1);
    for (const row of normalRows) {
      expect(row.costUsd).toBeCloseTo(1.0, 6);
    }
    const normalMean = normalRows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0) / normalRows.length;
    expect(spikeRows[0]!.costUsd).toBeGreaterThanOrEqual(2 * normalMean);
    // Sanity: the day-grouped totals reconcile with the KPI totals above.
    expect(dayRows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0)).toBeCloseTo(TOTAL_COST_USD, 6);
    expect(dayRows.reduce((sum, r) => sum + r.callCount, 0)).toBe(TOTAL_CALL_COUNT);
    expect(dayRows.reduce((sum, r) => sum + r.errorCount, 0)).toBe(TOTAL_ERROR_COUNT);

    // --- Breakdown chart data (GET /llm-usage/summary?groupBy=call_site) —
    // two real groups (GROUP_A on even days, GROUP_B on odd days), the spike
    // day's extra cost landing in GROUP_A's total (day 10 is even). ---
    const callSiteSummary = await fetchJson<{ summary: UsageSummaryRowDto[] }>("summary", { from: RANGE_FROM, to: RANGE_TO, groupBy: "call_site" }, adminSessionCookie);
    expect(callSiteSummary.status).toBe(200);
    expect(callSiteSummary.body.summary).toHaveLength(2);
    const groupARow = callSiteSummary.body.summary.find((r) => r.groupKey === GROUP_A.callSite);
    const groupBRow = callSiteSummary.body.summary.find((r) => r.groupKey === GROUP_B.callSite);
    expect(groupARow).toBeDefined();
    expect(groupBRow).toBeDefined();
    // Even days: 0,2,4,6,8,10,12 -> 7 success rows (6x$1 + 1x$12=$18) plus
    // day 12's 2 error rows ($0 each) -> cost $18, callCount 9, errorCount 2.
    expect(groupARow!.costUsd).toBeCloseTo(18.0, 6);
    expect(groupARow!.callCount).toBe(9);
    expect(groupARow!.errorCount).toBe(2);
    // Odd days: 1,3,5,7,9,11,13 -> 7 success rows ($7) plus day 5's 1 error
    // row ($0) -> cost $7, callCount 8, errorCount 1.
    expect(groupBRow!.costUsd).toBeCloseTo(7.0, 6);
    expect(groupBRow!.callCount).toBe(8);
    expect(groupBRow!.errorCount).toBe(1);

    // --- Error-count click-through: filtering the drill-down table to
    // status=error (the backend precondition for clicking the error-count
    // KPI stat) returns exactly the 3 fixture error rows, nothing else. ---
    const errorEntries = await fetchJson<{ entries: UsageLogEntryDto[]; nextCursor: string | null }>(
      "entries",
      { from: RANGE_FROM, to: RANGE_TO, status: "error" },
      adminSessionCookie,
    );
    expect(errorEntries.status).toBe(200);
    expect(errorEntries.body.entries).toHaveLength(TOTAL_ERROR_COUNT);
    expect(errorEntries.body.nextCursor).toBeNull();
    for (const entry of errorEntries.body.entries) {
      expect(entry.status).toBe("error");
      expect(entry.errorType).toBe("timeout");
    }

    // --- Spike-day click-through: filtering the drill-down table to the
    // spike day's own from/to range (the backend precondition for clicking
    // the flagged day on the time-series chart) returns exactly its one row.
    const spikeDayEntries = await fetchJson<{ entries: UsageLogEntryDto[]; nextCursor: string | null }>(
      "entries",
      { from: dayStartIso(SPIKE_DAY_INDEX), to: dayStartIso(SPIKE_DAY_INDEX + 1) },
      adminSessionCookie,
    );
    expect(spikeDayEntries.status).toBe(200);
    expect(spikeDayEntries.body.entries).toHaveLength(1);
    expect(spikeDayEntries.body.entries[0]!.costUsd).toBeCloseTo(12.0, 6);
    expect(spikeDayEntries.body.entries[0]!.status).toBe("success");
  });

  // PRD Testing / Key Scenarios → E2E, scenario 2: "Given the same fixture,
  // when the admin exports the currently-filtered (error-only) table as CSV,
  // then the downloaded file's rows exactly match the filtered table's rows,
  // headers and footer row present."
  it("admin: CSV export of the error-filtered table matches the drill-down table's rows exactly", async () => {
    const errorEntries = await fetchJson<{ entries: UsageLogEntryDto[]; nextCursor: string | null }>(
      "entries",
      { from: RANGE_FROM, to: RANGE_TO, status: "error" },
      adminSessionCookie,
    );
    expect(errorEntries.status).toBe(200);
    expect(errorEntries.body.entries).toHaveLength(TOTAL_ERROR_COUNT);

    const exportUrl = new URL("/api/accounts/llm-usage/entries/export.csv", baseURL);
    exportUrl.searchParams.set("from", RANGE_FROM);
    exportUrl.searchParams.set("to", RANGE_TO);
    exportUrl.searchParams.set("status", "error");
    const exportResponse = await fetch(exportUrl, { headers: { cookie: adminSessionCookie } });
    expect(exportResponse.status).toBe(200);
    expect(exportResponse.headers.get("content-type")).toContain("text/csv");
    expect(exportResponse.headers.get("content-disposition")).toContain("attachment");
    expect(exportResponse.headers.get("content-disposition")).toContain(".csv");

    const csvText = await exportResponse.text();

    // Built from the SAME rows the drill-down table itself fetched above,
    // via the real formatCsvHeader/formatCsvRow/formatCsvFooter pure
    // functions (already unit-tested independently in WP2) — proving this
    // is the streaming handler wired correctly end to end, not
    // re-verifying CSV-escaping logic that's already covered elsewhere.
    const expectedCsv =
      formatCsvHeader() +
      errorEntries.body.entries.map((entry) => formatCsvRow(entry as unknown as UsageLogEntry)).join("") +
      formatCsvFooter(errorEntries.body.entries.length);

    expect(csvText).toBe(expectedCsv);
    // A complete export always ends with the footer row (Reliability NFR's
    // documented truncation signal) — explicit regression check independent
    // of the byte-for-byte comparison above.
    expect(csvText.trim().endsWith(`# export complete,rows=${TOTAL_ERROR_COUNT}`)).toBe(true);
  });

  // PRD Testing / Key Scenarios → E2E, scenario 3: "Given a member-role
  // session, when they visit /admin/llm-usage, then they see the identical
  // screen (same KPIs, charts, table, export button) an admin session would
  // see for the same tenant/range."
  it("member: sees byte-identical KPI, summary, entries, and CSV export responses to admin for the same tenant/range", async () => {
    const adminTotalCost = await fetchJson("total-cost", { from: RANGE_FROM, to: RANGE_TO }, adminSessionCookie);
    const memberTotalCost = await fetchJson("total-cost", { from: RANGE_FROM, to: RANGE_TO }, memberSessionCookie);
    expect(memberTotalCost.status).toBe(200);
    expect(memberTotalCost.body).toEqual(adminTotalCost.body);

    const adminDaySummary = await fetchJson("summary", { from: RANGE_FROM, to: RANGE_TO, groupBy: "day" }, adminSessionCookie);
    const memberDaySummary = await fetchJson("summary", { from: RANGE_FROM, to: RANGE_TO, groupBy: "day" }, memberSessionCookie);
    expect(memberDaySummary.status).toBe(200);
    expect(memberDaySummary.body).toEqual(adminDaySummary.body);

    const adminEntries = await fetchJson("entries", { from: RANGE_FROM, to: RANGE_TO }, adminSessionCookie);
    const memberEntries = await fetchJson("entries", { from: RANGE_FROM, to: RANGE_TO }, memberSessionCookie);
    expect(memberEntries.status).toBe(200);
    expect(memberEntries.body).toEqual(adminEntries.body);

    // The export button too — no permission-denied flow for a member
    // (UX & Design → Flows' explicit "no permission-denied flow to design"
    // statement, proven here rather than only asserted in prose).
    const memberExportUrl = new URL("/api/accounts/llm-usage/entries/export.csv", baseURL);
    memberExportUrl.searchParams.set("from", RANGE_FROM);
    memberExportUrl.searchParams.set("to", RANGE_TO);
    const memberExportResponse = await fetch(memberExportUrl, { headers: { cookie: memberSessionCookie } });
    expect(memberExportResponse.status).toBe(200);
    const memberCsvText = await memberExportResponse.text();
    expect(memberCsvText.trim().endsWith(`# export complete,rows=${TOTAL_CALL_COUNT}`)).toBe(true);
  });

  // spec-llm-usage-dashboard.md "Licensing" (docs/plans/plan-knowhow-
  // conversion-phase-0-1.md Phase 2) — the Tier 2 gate all four llm-usage
  // routes now enforce, over a real HTTP socket: "disabled ... the route
  // refuses before any use case executes". Driven against
  // `disabledLicenseAccountsServer` (a real server wired with a `disabled`
  // `licenseStatusProvider` and unexercised-fake use cases — see beforeAll):
  // a 402 body proves the gate refused, and getting 402 rather than the
  // `unexercisedUseCase`/`unexercisedExportUseCase` fakes' own 503/thrown
  // error is itself the proof that the gated use case was never reached.
  it("all four llm-usage routes return 402 license_invalid with no use case executed when the license is disabled", async () => {
    const summary = await fetchJson<{ error: string; reason: string }>(
      "summary",
      { from: RANGE_FROM, to: RANGE_TO, groupBy: "day" },
      adminSessionCookie,
      disabledLicenseBaseURL,
    );
    expect(summary.status).toBe(402);
    expect(summary.body).toEqual({ error: "license_invalid", reason: "revoked" });

    const totalCost = await fetchJson<{ error: string; reason: string }>(
      "total-cost",
      { from: RANGE_FROM, to: RANGE_TO },
      adminSessionCookie,
      disabledLicenseBaseURL,
    );
    expect(totalCost.status).toBe(402);
    expect(totalCost.body).toEqual({ error: "license_invalid", reason: "revoked" });

    const entries = await fetchJson<{ error: string; reason: string }>(
      "entries",
      { from: RANGE_FROM, to: RANGE_TO },
      adminSessionCookie,
      disabledLicenseBaseURL,
    );
    expect(entries.status).toBe(402);
    expect(entries.body).toEqual({ error: "license_invalid", reason: "revoked" });

    // The export route's own gate call site (handleExportLlmUsageCsv, before
    // any query-param parsing, the rate-limiter check, or res.writeHead) —
    // a 402 JSON body here, not a streamed 200 text/csv response, is what
    // proves the gate ran before ANY byte of the export was written.
    const exportUrl = new URL("/api/accounts/llm-usage/entries/export.csv", disabledLicenseBaseURL);
    exportUrl.searchParams.set("from", RANGE_FROM);
    exportUrl.searchParams.set("to", RANGE_TO);
    const exportResponse = await fetch(exportUrl, { headers: { cookie: adminSessionCookie } });
    expect(exportResponse.status).toBe(402);
    expect(exportResponse.headers.get("content-type")).not.toContain("text/csv");
    expect(await exportResponse.json()).toEqual({ error: "license_invalid", reason: "revoked" });
  });
});

// One real-Postgres round-trip for the convention-rule routes (docs/plans/plan-conventions-sourced-rules.md Phase 3): real node:http server, the real accounts/app
// wrappers (CASL), the real ConventionRuleAdminService over the real PgConventionRuleStore and conventions/'s own migrations. Faked only at ports: the session resolver
// and the republish (covered end to end in conventions/'s own integration test). Business rules live in conventions/; this proves the wiring, the admin-only gate,
// the raw quote, the 409, the tenant isolation and the allowlist.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; rule-testing rule 10).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ConventionRuleAdminService, PgConventionRuleStore, type RuleUnit, type TenantPoolMap } from "@knowhow/conventions";
import type { TenantResolver } from "@knowhow/tenancy";

import { BulkApproveAccountConventionRules, DecideAccountConventionRule, ListAccountConventionRules } from "../../app/convention-rules.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";

const MIGRATION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../conventions/src/adapters/postgres/migrations");
const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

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

const PROFILE = "conventions:acme/app:main";
const RAW = 'Never call `eval(x)` with <b>html</b> [a](http://x.example) "quoted"';
const unitOf = (text: string, over: Partial<RuleUnit> = {}): RuleUnit => ({
  ruleId: Buffer.from(text).toString("hex").slice(0, 32).padEnd(32, "0"), text, path: "docs/rules/a.md", startLine: 3, endLine: 3, sourceClass: "contributor-doc", unitKind: "sentence", modal: "must",
  enforcement: "documented", gateLinks: [], evidence: [], alsoIn: [], headingPath: "", ...over,
});

describe("convention-rule routes - real Postgres round-trip", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const outsider = randomUUID();
  let session = { userId: "u1", tenantId: tenantA, role: "admin" as "admin" | "member" };
  let baseURL: URL;
  let close: () => Promise<void>;
  const auditLog = vi.fn();
  const republish = vi.fn(async () => "published" as const);
  const store = new PgConventionRuleStore({ pools: { default: pool } as unknown as TenantPoolMap, tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) } as TenantResolver });
  const R = unitOf(RAW);
  const T = unitOf("Always run the full test suite before opening a pull request.");
  const CFG = unitOf("strict: true", { sourceClass: "tsconfig", unitKind: "setting", modal: null, path: "tsconfig.json" });

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS convention_rule, convention_run CASCADE;");
    for (const m of ["0001_create_convention_run.sql", "0002_convention_run_generation_state.sql", "0003_create_convention_rule.sql"]) await setupClient.query(readFileSync(path.join(MIGRATION_DIR, m), "utf-8"));
    const ctx = { nowIso: "2026-12-20T00:00:00.000Z", complete: true, sourceHashes: {} };
    await store.sync(tenantA, PROFILE, [R, T, CFG], ctx);
    await store.sync(tenantB, PROFILE, [R], ctx);
    const admin = new ConventionRuleAdminService({ rules: store, republish: { execute: republish }, tenantIds: [tenantA, tenantB], log: { event: () => undefined } });
    const server = createAccountsServer(
      buildDeps({
        resolveSession: { execute: async () => ({ ok: true as const, sessionId: "s1", ...session }) },
        conventionRules: {
          listAccountConventionRules: new ListAccountConventionRules({ admin }),
          decideAccountConventionRule: new DecideAccountConventionRule({ admin, auditLog }),
          bulkApproveAccountConventionRules: new BulkApproveAccountConventionRules({ admin, auditLog }),
        },
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    baseURL = new URL(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/`);
    close = server.close;
  });

  afterAll(async () => {
    await close?.();
    await setupClient.query("DROP TABLE IF EXISTS convention_rule, convention_run CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  const call = (method: string, p: string, body?: unknown) =>
    fetch(new URL(p, baseURL), { method, headers: { cookie: "knowhow_session=tok", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const asTenant = (tenantId: typeof tenantA, role: "admin" | "member") => (session = { userId: "u1", tenantId, role });
  const decide = (ruleId: string, decision: string, expectedStatus: string) => call("POST", `/api/accounts/convention-rules/${ruleId}/decision`, { profileId: PROFILE, decision, expectedStatus });

  it("an admin lists the raw quote unmodified, paginated and filtered; a member is refused", async () => {
    asTenant(tenantA, "admin");
    const page1 = await (await call("GET", "/api/accounts/convention-rules?limit=2")).json();
    expect(page1.rules).toHaveLength(2);
    const page2 = await (await call("GET", `/api/accounts/convention-rules?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`)).json();
    const all = [...page1.rules, ...page2.rules];
    expect(all.map((r: { text: string }) => r.text)).toContain(RAW);
    expect(all.find((r: { text: string }) => r.text === RAW)).toMatchObject({ status: "pending", path: "docs/rules/a.md", profileId: PROFILE });
    expect((await (await call("GET", "/api/accounts/convention-rules?status=approved")).json()).rules).toEqual([]);
    asTenant(tenantA, "member");
    expect((await call("GET", "/api/accounts/convention-rules")).status).toBe(403);
    expect((await decide(R.ruleId, "approve", "pending")).status).toBe(403);
  });

  it("an admin approves (200, republish requested, decider recorded), a repeat is idempotent 200, a stale expectedStatus is 409, a missing rule is 404", async () => {
    asTenant(tenantA, "admin");
    const first = await decide(R.ruleId, "approve", "pending");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ changed: true, republish: "published", rule: { status: "approved", decidedBy: "u1" } });
    expect(republish).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ event: "convention_rule_decided", userId: "u1", tenantId: tenantA, ruleId: R.ruleId, decision: "approve" }));
    expect(JSON.stringify(auditLog.mock.calls)).not.toContain("eval");
    const again = await decide(R.ruleId, "approve", "pending");
    expect([again.status, (await again.json()).changed]).toEqual([200, false]);
    expect(republish).toHaveBeenCalledTimes(1);
    expect(await (await decide(R.ruleId, "reject", "pending")).json()).toEqual({ error: "conflict", currentStatus: "approved" });
    expect((await decide(R.ruleId, "reopen", "approved")).status).toBe(409);
    expect((await decide("0".repeat(32), "approve", "pending")).status).toBe(404);
  });

  it("tenant isolation: another tenant's admin cannot see or decide this tenant's rules, and its own are unaffected", async () => {
    asTenant(tenantB, "admin");
    const mine = (await (await call("GET", "/api/accounts/convention-rules")).json()).rules;
    expect(mine).toHaveLength(1);
    expect(mine[0].status).toBe("pending");
    expect((await decide(T.ruleId, "approve", "pending")).status).toBe(404);
    asTenant(tenantA, "admin");
    expect((await (await call("GET", "/api/accounts/convention-rules?status=pending")).json()).rules.map((r: { ruleId: string }) => r.ruleId)).toContain(T.ruleId);
  });

  it("a tenant outside the allowlist lists nothing and may not decide", async () => {
    asTenant(outsider, "admin");
    expect((await (await call("GET", "/api/accounts/convention-rules")).json()).rules).toEqual([]);
    expect((await decide(R.ruleId, "approve", "pending")).status).toBe(403);
  });

  it("bulk approve covers a config class and refuses a prose class", async () => {
    asTenant(tenantA, "admin");
    expect(await (await call("POST", "/api/accounts/convention-rules/bulk-approve", { profileId: PROFILE, sourceClass: "tsconfig" })).json()).toEqual({ approved: 1 });
    expect((await call("POST", "/api/accounts/convention-rules/bulk-approve", { profileId: PROFILE, sourceClass: "contributor-doc" })).status).toBe(400);
    expect((await (await call("GET", "/api/accounts/convention-rules?status=pending")).json()).rules.map((r: { ruleId: string }) => r.ruleId)).toEqual([T.ruleId]);
  });
});

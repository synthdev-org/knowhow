// One real-Postgres round-trip for the indexing-policy routes (docs/plans/
// plan-container-indexing-policy.md Phase 4): real node:http server, the real
// accounts/app use cases, the real PgContainerIndexingPolicyStore over
// indexing/'s real migrations. Only the session resolver is faked. Business
// rules live in app/indexing-policy.test.ts; this proves the wiring.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PgContainerIndexingPolicyStore } from "@knowhow/indexing";
import type { TenantResolver } from "@knowhow/tenancy";

import {
  DeleteContainerIndexingPolicy,
  GetIndexingPolicies,
  GetTenantIndexingDefault,
  SetContainerIndexingPolicy,
  SetTenantIndexingDefault,
} from "../../app/indexing-policy.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";

const MIGRATION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../indexing/src/adapters/postgres/migrations");
const MIGRATIONS = [
  "0001_create_documents.sql",
  "0020_add_document_ingest_fingerprint.sql",
  "0021_create_container_indexing_policy.sql",
  "0022_create_tenant_indexing_default.sql",
  "0023_add_document_container_policy_stamp.sql",
];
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


describe("indexing-policy routes — real Postgres round-trip", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantId = randomUUID();
  let role: "admin" | "member" = "admin";
  let baseURL: URL;
  let close: () => Promise<void>;

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS documents, container_indexing_policy, tenant_indexing_default CASCADE;");
    for (const m of MIGRATIONS) {
      await setupClient.query(readFileSync(path.join(MIGRATION_DIR, m), "utf-8"));
    }
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
    const layerConfig = { resolve: async () => ({ layer2Enabled: true, layer4Enabled: true }) };
    const admin = new PgContainerIndexingPolicyStore({ default: pool } as unknown as ConstructorParameters<typeof PgContainerIndexingPolicyStore>[0], tenantResolver);
    const auditLog = vi.fn();
    const resolveSession = { execute: async () => ({ ok: true as const, userId: "u1", tenantId, role, sessionId: "s1" }) };
    const server = createAccountsServer(
      buildDeps({
        resolveSession,
        indexingPolicy: {
          getIndexingPolicies: new GetIndexingPolicies({ admin }),
          setContainerIndexingPolicy: new SetContainerIndexingPolicy({ admin, auditLog }),
          deleteContainerIndexingPolicy: new DeleteContainerIndexingPolicy({ admin, auditLog }),
          getTenantIndexingDefault: new GetTenantIndexingDefault({ admin }),
          setTenantIndexingDefault: new SetTenantIndexingDefault({ admin, auditLog }),
        },
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    baseURL = new URL(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/`);
    close = server.close;
  });

  afterAll(async () => {
    await close?.();
    await setupClient.query("DROP TABLE IF EXISTS documents, container_indexing_policy, tenant_indexing_default CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  const call = (method: string, pathAndQuery: string, body?: unknown) =>
    fetch(new URL(pathAndQuery, baseURL), {
      method,
      headers: { cookie: "knowhow_session=tok", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("creates a policy before any sync, stamps matching documents, reports counts, and deletes it", async () => {
    await setupClient.query("BEGIN");
    await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await setupClient.query("INSERT INTO documents (tenant_id, source, source_id, content, container_key) VALUES ($1, 'code', 'd1', 'x', 'chaptered'), ($1, 'code', 'd2', 'x', NULL)", [tenantId]);
    await setupClient.query("COMMIT");

    const put = await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: " chaptered ", llmEnrichment: false });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ policy: { source: "code", containerKey: "chaptered", llmEnrichment: false, matchedDocumentCount: 1 }, stampsPending: false });

    const list = await (await call("GET", "/api/accounts/indexing-policies")).json();
    expect(list.policies).toHaveLength(1);
    expect(list.policies[0].matchedDocumentCount).toBe(1);
    expect(list.unstampedDocumentCounts.code).toBe(1);
    expect(list.stampedContainers).toEqual([{ source: "code", containerKey: "chaptered", documentCount: 1 }]);

    const { rows } = await setupClient.query("SELECT llm_enrichment FROM documents WHERE source_id = 'd1'");
    expect(rows[0].llm_enrichment).toBe(false);

    expect((await call("PUT", "/api/accounts/indexing-default", { llmEnrichmentDefault: false })).status).toBe(200);
    expect(await (await call("GET", "/api/accounts/indexing-default")).json()).toEqual({ llmEnrichmentDefault: false });

    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "nope", containerKey: "x", llmEnrichment: false })).status).toBe(400);

    role = "member";
    expect((await call("GET", "/api/accounts/indexing-policies")).status).toBe(200);
    expect((await call("PUT", "/api/accounts/indexing-policies", { source: "code", containerKey: "y", llmEnrichment: false })).status).toBe(403);
    expect((await call("DELETE", "/api/accounts/indexing-policies?source=code&containerKey=chaptered")).status).toBe(403);
    role = "admin";

    const del = await call("DELETE", "/api/accounts/indexing-policies?source=code&containerKey=chaptered");
    expect(del.status).toBe(200);
    expect((await (await call("GET", "/api/accounts/indexing-policies")).json()).policies).toEqual([]);
  });

  it("PUT merges over HTTP: a layer2-only PUT keeps a saved llmEnrichment=false; explicit nulls clear it and an all-null row is deleted", async () => {
    const put = (body: Record<string, unknown>) => call("PUT", "/api/accounts/indexing-policies", { source: "slack", containerKey: "merge-key", ...body });
    expect((await (await put({ llmEnrichment: false })).json()).policy).toMatchObject({ llmEnrichment: false });

    const second = await (await put({ layer2Enabled: true })).json();
    expect(second.policy).toMatchObject({ llmEnrichment: false, layer2Enabled: true });

    const cleared = await (await put({ llmEnrichment: null, layer2Enabled: null })).json();
    expect(cleared).toMatchObject({ policy: null });
    const list = await (await call("GET", "/api/accounts/indexing-policies")).json();
    expect(list.policies.some((p: { containerKey: string }) => p.containerKey === "merge-key")).toBe(false);
  });
});

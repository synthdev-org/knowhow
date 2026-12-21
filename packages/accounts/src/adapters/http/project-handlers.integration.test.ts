// One real-Postgres round-trip for the project routes (docs/plans/plan-project-onboarding.md Phase 5): real node:http
// server, the real accounts/app wrappers, the real ProjectAdminService over the real PgProjectStore and projects/'s
// own migration. Faked only at ports: the session resolver, the code source descriptor (it needs a filesystem), the
// container-policy admin and the status read. Business rules live in app/projects.test.ts; this proves the wiring.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; rule-testing rule 10).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PgProjectStore, ProjectAdminService, ValidationError as ProjectsValidationError, type SourceTypeDescriptor, type TenantPoolMap } from "@knowhow/projects";
import type { TenantResolver } from "@knowhow/tenancy";

import {
  AddAccountProjectSource,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  PurgeAccountProjectData,
  GetAccountProject,
  GetAccountProjectSourceStatus,
  ListAccountProjects,
  ListAccountRepoCandidates,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  UpdateAccountProject,
  UpdateAccountProjectSource,
} from "../../app/projects.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";

const MIGRATION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../projects/src/adapters/postgres/migrations");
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

/** Accepts only paths under /srv/repos; the key is the directory name. The real descriptor is covered by projects/'s own tests. */
const descriptor: SourceTypeDescriptor = {
  source: "code",
  async validate(config, context) {
    const p = config.path;
    if (typeof p !== "string" || !p.startsWith("/srv/repos/")) throw new ProjectsValidationError("path", "is not inside an allowed folder", "outside_roots");
    const key = p.split("/").pop()!;
    if (context.takenKeys.has(key) && key !== context.currentKey) throw new ProjectsValidationError("path", "is already used", "duplicate");
    return { containerKey: context.currentKey ?? key, config: { path: p } };
  },
};

describe("project routes — real Postgres round-trip", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  let session = { userId: "u1", tenantId: tenantA, role: "admin" as "admin" | "member" };
  let baseURL: URL;
  let close: () => Promise<void>;
  const auditLog = vi.fn();
  const policyAdmin = {
    get: vi.fn(async () => null),
    set: vi.fn(async () => ({ policy: null, stampsPending: false })),
  };

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS project_source_secret CASCADE; DROP TABLE IF EXISTS github_connect_state CASCADE; DROP TABLE IF EXISTS github_connection CASCADE; DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    for (const m of ["0001_create_project.sql", "0002_create_project_source_active_tenant_ids_fn.sql"]) {
      await setupClient.query(readFileSync(path.join(MIGRATION_DIR, m), "utf-8"));
    }
    const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
    const store = new PgProjectStore({ pools: { default: pool } as unknown as TenantPoolMap, tenantResolver });
    const admin = new ProjectAdminService({
      store,
      descriptors: new Map([["code", descriptor]]),
      reservedKeys: { list: async () => [] },
      containerPolicy: { clear: async () => undefined, restamp: async () => undefined },
    });
    const statuses = { execute: async (tenantId: string) => (await admin.list(tenantId)).flatMap((p) => p.sources.map((s) => ({ projectId: p.project.id, sourceId: s.id, status: "pending_first_sync" as const }))) };
    const server = createAccountsServer(
      buildDeps({
        resolveSession: { execute: async () => ({ ok: true as const, sessionId: "s1", ...session }) },
        projects: {
          createAccountProject: new CreateAccountProject({ admin, auditLog }),
          updateAccountProject: new UpdateAccountProject({ admin, auditLog }),
          disableAccountProject: new DisableAccountProject({ admin, auditLog }),
          deleteAccountProject: new DeleteAccountProject({ admin, auditLog }),
          purgeAccountProjectData: new PurgeAccountProjectData({ admin, auditLog }),
          addAccountProjectSource: new AddAccountProjectSource({ admin }),
          updateAccountProjectSource: new UpdateAccountProjectSource({ admin }),
          removeAccountProjectSource: new RemoveAccountProjectSource({ admin }),
          listAccountProjects: new ListAccountProjects({ admin }),
          getAccountProject: new GetAccountProject({ admin }),
          listAccountRepoCandidates: new ListAccountRepoCandidates({ discover: async () => [{ path: "/srv/repos/a", name: "a" }] }),
          setAccountProjectSourcePolicy: new SetAccountProjectSourcePolicy({ admin, policyAdmin, auditLog }),
          getAccountProjectSourceStatus: new GetAccountProjectSourceStatus({ statuses }),
        },
      }),
    );
    await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
    baseURL = new URL(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/`);
    close = server.close;
  });

  afterAll(async () => {
    await close?.();
    await setupClient.query("DROP TABLE IF EXISTS project_source_secret CASCADE; DROP TABLE IF EXISTS github_connect_state CASCADE; DROP TABLE IF EXISTS github_connection CASCADE; DROP TABLE IF EXISTS project_source CASCADE; DROP TABLE IF EXISTS project CASCADE;");
    await setupClient.end();
    await pool.end();
  });

  const call = (method: string, p: string, body?: unknown) =>
    fetch(new URL(p, baseURL), { method, headers: { cookie: "knowhow_session=tok", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const asTenant = (tenantId: typeof tenantA, role: "admin" | "member") => (session = { userId: "u1", tenantId, role });
  const NEW = { name: "Alpha", policy: { llmEnrichment: false }, sources: [{ source: "code", config: { path: "/srv/repos/a" }, scopes: ["eng"], trustTier: 2, sensitivity: "internal" }] };

  it("admin creates, lists, updates, disables; a member reads but cannot mutate; another tenant sees nothing", async () => {
    asTenant(tenantA, "admin");
    const created = await call("POST", "/api/accounts/projects", NEW);
    expect(created.status).toBe(201);
    const { project } = await created.json();
    expect(project.sources[0]).toMatchObject({ source: "code", containerKey: "a" });
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ event: "project_created", tenantId: tenantA, projectId: project.id }));

    expect((await call("POST", "/api/accounts/projects", NEW)).status).toBe(400); // duplicate name
    expect(await (await call("POST", "/api/accounts/projects", { ...NEW, name: "Beta", sources: [{ ...NEW.sources[0], config: { path: "/etc" } }] })).json()).toEqual({ error: "validation_failed", field: "sources[0].path" });

    const listed = await (await call("GET", "/api/accounts/projects")).json();
    expect(listed.projects).toHaveLength(1);
    expect(listed.projects[0].sources[0].runtimeStatus).toBe("pending_first_sync");

    const updated = await call("PUT", `/api/accounts/projects/${project.id}`, { policy: { llmEnrichment: true } });
    expect(updated.status).toBe(200);
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ event: "project_policy_changed", previous: { llmEnrichment: false }, policy: { llmEnrichment: true } }));

    const sourceId = project.sources[0].id;
    expect((await call("PUT", `/api/accounts/projects/${project.id}/sources/${sourceId}/policy`, { llmEnrichment: false })).status).toBe(200);
    expect(policyAdmin.set).toHaveBeenCalledWith(tenantA, "code", "a", expect.objectContaining({ llmEnrichment: false }));

    asTenant(tenantA, "member");
    expect((await call("GET", `/api/accounts/projects/${project.id}`)).status).toBe(200);
    expect((await call("POST", "/api/accounts/projects", { ...NEW, name: "Gamma" })).status).toBe(403);
    expect((await call("PUT", `/api/accounts/projects/${project.id}`, { name: "hijack" })).status).toBe(403);
    expect((await call("POST", `/api/accounts/projects/${project.id}/disable`)).status).toBe(403);
    expect((await call("DELETE", `/api/accounts/projects/${project.id}/sources/${sourceId}`)).status).toBe(403);
    expect((await call("GET", "/api/accounts/project-repo-candidates")).status).toBe(403);

    asTenant(tenantB, "admin");
    expect((await call("GET", `/api/accounts/projects/${project.id}`)).status).toBe(404);
    expect((await call("PUT", `/api/accounts/projects/${project.id}`, { name: "hijack" })).status).toBe(404);
    expect((await call("POST", `/api/accounts/projects/${project.id}/disable`)).status).toBe(404);
    expect((await (await call("GET", "/api/accounts/projects")).json()).projects).toEqual([]);

    asTenant(tenantA, "admin");
    const disabled = await call("POST", `/api/accounts/projects/${project.id}/disable`);
    expect((await disabled.json()).project.status).toBe("disabled");
    expect((await (await call("GET", "/api/accounts/project-repo-candidates")).json()).repos).toEqual([{ path: "/srv/repos/a", name: "a" }]);
  });
});

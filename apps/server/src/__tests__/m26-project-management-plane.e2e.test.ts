// The TWENTY-SIXTH system E2E (docs/plans/plan-project-onboarding.md Phase 5): an admin session creates a project over
// real HTTP and a member session of the same tenant is refused (403) every mutation; a path outside the tenant's allowed
// roots is a 400 that names the field and leaks nothing about the filesystem. Also: the same server with PROJECTS_ENABLED
// off answers 404 for every project route.
//
// Real throughout: a git repo in a temp dir, `composeProjectsManagement` (the apps/server composition: the real
// `ProjectAdminService`, `CodeSourceDescriptor`, `CodeGitRepoDiscovery`, `PgProjectStore`, `PgContainerIndexingPolicyStore`),
// accounts' real wrappers, CASL, session store and HTTP transport. Fixture accounts are created in-process (m4 covers
// registration). Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createAccountsServer,
  CryptoSecureTokenGenerator,
  HashWasmPasswordHasher,
  Login,
  Logout,
  PgSessionStore,
  PgUserRepository,
  RegisterAccount,
  ResolveSession,
  SYSTEM_CLOCK as ACCOUNTS_SYSTEM_CLOCK,
} from "@knowhow/accounts";
import { CodeGitRepoDiscovery, isValidGlobPattern } from "@knowhow/connectors-code";
import { ListConnectorHealth, PgSyncStateStore } from "@knowhow/connectors-runtime";
import { PgContainerIndexingPolicyStore } from "@knowhow/indexing";
import { PgProjectStore } from "@knowhow/projects";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { buildDeps } from "./support/accounts-server-deps.js";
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
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.test", "-c", "user.name=e2e", ...args], { cwd, stdio: "pipe" });

describe("M26 project management plane — admin creates a project over HTTP, a member is refused, the flag off is 404", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "m26-roots-")));
  const repoDir = path.join(root, "chaptered-repo");
  const servers: Array<{ close: () => Promise<void>; baseURL: URL }> = [];
  let tenantId: string;
  let adminCookie: string;
  let memberCookie: string;
  let enabled: (typeof servers)[number];
  let disabled: (typeof servers)[number];

  const call = (s: (typeof servers)[number], cookie: string, method: string, p: string, body?: unknown) =>
    fetch(new URL(p, s.baseURL), { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const rows = async () => (await setupClient.query("SELECT id FROM project WHERE tenant_id = $1", [tenantId])).rowCount;

  beforeAll(async () => {
    mkdirSync(repoDir);
    git(repoDir, "init", "-b", "main");
    writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    git(repoDir, "add", "-A");
    git(repoDir, "commit", "-m", "first");

    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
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
    const adminEmail = `admin-${randomUUID()}@m26-e2e.test`;
    tenantId = (await registerAccount.execute({ companyKey: `m26-e2e-${randomUUID()}`, companyName: "M26 Co", adminEmail, adminPassword: password })).tenantId;
    const memberEmail = `member-${randomUUID()}@m26-e2e.test`;
    await userRepository.insert({ tenantId, email: memberEmail, passwordHash: await passwordHasher.hash(password), role: "member" });
    const cookieFor = async (email: string) => {
      const r = await login.execute({ email, password });
      if (!r.ok) throw new Error("m26 fixture: login failed");
      return `knowhow_session=${r.token}`;
    };
    adminCookie = await cookieFor(adminEmail);
    memberCookie = await cookieFor(memberEmail);

    const tenantResolver = new PgTenantResolver(pool);
    const management = (on: boolean) =>
      composeProjectsManagement({
        config: { enabled: on, instanceCacheTtlMs: 30_000 },
        store: new PgProjectStore({ pools: { default: pool }, tenantResolver }),
        containerPolicyAdmin: new PgContainerIndexingPolicyStore({ default: pool }, tenantResolver),
        syncState: { forget: async () => undefined },
        purgers: new Map(),
        discovery: new CodeGitRepoDiscovery(),
        allowedRoots: (t) => (t === tenantId ? [root] : []),
        realpath,
        isValidGlob: isValidGlobPattern,
        envClaims: () => [],
        isShadowed: () => false,
        health: (t) => new ListConnectorHealth({ syncStateStore: new PgSyncStateStore({ default: pool }, tenantResolver) }).execute(t),
      });
    const start = async (on: boolean) => {
      const server = createAccountsServer(
        buildDeps({
          registerAccount,
          login,
          logout: new Logout({ sessionStore }),
          resolveSession: new ResolveSession({ sessionStore, clock }),
          sessionTtlMs: SESSION_TTL_MS,
          trustedProxyHops: 0,
          projects: management(on),
        }),
        { readinessCheck: () => Promise.resolve(true) },
      );
      await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
      return { close: server.close, baseURL: new URL(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/`) };
    };
    enabled = await start(true);
    disabled = await start(false);
    servers.push(enabled, disabled);
  });

  afterAll(async () => {
    await Promise.all(servers.map((s) => s.close()));
    await setupClient.query("DROP TABLE IF EXISTS project_source_secret, github_connect_state, github_connection, project_source, project CASCADE;");
    await dropModuleSchemas(setupClient);
    await setupClient.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
    rmSync(root, { recursive: true, force: true });
  });

  const body = (p: string, name = "Alpha") => ({
    name,
    policy: { llmEnrichment: false },
    sources: [{ source: "code", config: { path: p }, scopes: ["eng"], trustTier: 2, sensitivity: "internal" }],
  });

  it("admin discovers the repo, creates a project over HTTP and sees it listed; a member gets 403 on every mutation but can read", async () => {
    const found = await (await call(enabled, adminCookie, "GET", "/api/accounts/project-repo-candidates")).json();
    expect(found.repos.map((r: { path: string }) => r.path)).toEqual([repoDir]);

    const created = await call(enabled, adminCookie, "POST", "/api/accounts/projects", body(repoDir));
    expect(created.status).toBe(201);
    const { project } = await created.json();
    expect(project).toMatchObject({ name: "Alpha", policy: { llmEnrichment: false }, sources: [{ source: "code", containerKey: "chaptered-repo" }] });
    expect(await rows()).toBe(1);

    const listed = await (await call(enabled, adminCookie, "GET", "/api/accounts/projects")).json();
    expect(listed.projects[0].sources[0].runtimeStatus).toBe("pending_first_sync");

    expect((await call(enabled, memberCookie, "GET", "/api/accounts/projects")).status).toBe(200);
    for (const [m, p, b] of [
      ["POST", "/api/accounts/projects", body(repoDir, "Beta")],
      ["PUT", `/api/accounts/projects/${project.id}`, { name: "x" }],
      ["POST", `/api/accounts/projects/${project.id}/disable`, undefined],
      ["DELETE", `/api/accounts/projects/${project.id}/sources/${project.sources[0].id}`, undefined],
      ["GET", "/api/accounts/project-repo-candidates", undefined],
    ] as const) {
      expect((await call(enabled, memberCookie, m, p, b)).status).toBe(403);
    }
    expect(await rows()).toBe(1);
    expect((await call(enabled, adminCookie, "GET", `/api/accounts/projects/${project.id}`)).status).toBe(200);
  });

  it("rejects a path outside the tenant's roots with 400 and the field name only, creating nothing", async () => {
    const before = await rows();
    for (const bad of ["/etc", `${repoDir}/../..`, path.join(root, "missing-repo")]) {
      const res = await call(enabled, adminCookie, "POST", "/api/accounts/projects", body(bad, `bad-${bad.length}`));
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: "validation_failed", field: "sources[0].path" });
      expect(text).not.toContain(root);
    }
    expect(await rows()).toBe(before);
  });

  it("answers 404 for every project route when the management plane is not wired (PROJECTS_ENABLED off)", async () => {
    for (const [m, p] of [["GET", "/api/accounts/projects"], ["POST", "/api/accounts/projects"], ["GET", "/api/accounts/project-repo-candidates"]] as const) {
      expect((await call(disabled, adminCookie, m, p, m === "POST" ? body(repoDir, "Gamma") : undefined)).status).toBe(404);
    }
  });
});

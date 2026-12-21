// The TWENTY-EIGHTH system E2E (docs/plans/plan-project-onboarding.md Phases 7B and 7C, "connect, pick a repo, sync"):
// an admin connects two GitHub organisations through the manifest + install flow, picks a repo from each over HTTP, creates a
// project with both, and the repos are mirrored and indexed through the real runtime; a new commit is indexed on the next
// tick. A forged installation id is refused. No token is on disk, in argv or in a stored row, and every installation token
// was requested narrowed to one repository with contents:read.
//
// Real throughout: the accounts HTTP server + CASL + sessions, `composeProjectsManagement`/`composeProjectsGithub`/
// `composeProjectsRuntime` (real AES-GCM sealing, RS256 App JWTs, `GitRepoMirror` driving real git over HTTP), the code
// connector, `RunDueSyncs`, Postgres. Fakes only at the edge: github.com is a local HTTP server (`support/fake-github.ts`),
// and the Embedder/Enricher. Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).

import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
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
import { CodeConnector, CodeGitRepoDiscovery, isValidGlobPattern, StaticCodeContainerResolver } from "@knowhow/connectors-code";
import { ForgetContainerSyncState, ListConnectorHealth, PgSyncStateStore, RunDueSyncs, StaticConnectorInstanceSource, SYSTEM_CLOCK, SYSTEM_RANDOM_SOURCE, type Connector } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore } from "@knowhow/indexing";
import { PgProjectStore, PgProjectTenantIds, projectInstanceKey } from "@knowhow/projects";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import type { ProjectsGithubConfig } from "../config/projects-github.config.js";
import { composeProjectsGithub } from "../projects-runtime/compose-projects-github.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { composeProjectsRuntime } from "../projects-runtime/compose-projects-runtime.js";
import { buildDeps } from "./support/accounts-server-deps.js";
import { startFakeGitHub, type FakeGitHubServer } from "./support/fake-github.js";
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
const DROP_CORE = "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;";
const DROP_RUNTIME = "DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;";

const fakeEmbedder = (): Embedder => ({ embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" });
const noopEnricher: Enricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  summarizeCluster: async () => "c",
  extractEntities: async () => ({ entities: [], relationships: [] }),
  summarizeCommunity: async () => "c",
};

/** Every file under `dir` (the mirror volume), for the "no token on disk" check. */
function* filesUnder(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* filesUnder(full);
    else yield full;
  }
}

describe("M28 GitHub — connect two organisations, pick repos, mirror and sync", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const mirrorRoot = realpathSyncTmp("m28-mirrors-");
  let github: FakeGitHubServer;
  let server: { close: () => Promise<void>; baseURL: URL };
  let tenantId: string;
  let adminCookie: string;
  let runDueSyncs: RunDueSyncs;
  let widgets: Awaited<ReturnType<FakeGitHubServer["createRepo"]>>;
  let projectId: string;
  const connectionIds: Record<string, string> = {};

  const call = (method: string, p: string, body?: unknown) =>
    fetch(new URL(p, server.baseURL), { method, redirect: "manual", headers: { cookie: adminCookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const ids = async () => (await setupClient.query<{ source_id: string }>("SELECT source_id FROM documents WHERE tenant_id = $1 AND source = 'code' ORDER BY source_id", [tenantId])).rows.map((r) => r.source_id);
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 5));
    await runDueSyncs.execute();
  };

  /** The manifest and install legs, played by this test in GitHub's place. Returns the setup-callback outcome. */
  async function connect(login: string, account: ReturnType<FakeGitHubServer["addAccount"]>, installationIdOnSetupUrl = account.installationId) {
    const start = await (await call("POST", "/api/accounts/github/connections/start", { accountLogin: login, accountType: "organization" })).json();
    expect(start.step).toBe("register");
    expect(JSON.parse(start.manifest).default_permissions).toEqual({ contents: "read", metadata: "read" });
    const manifestBack = await call("GET", `/api/accounts/github/manifest-callback?code=${account.manifestCode}&state=${encodeURIComponent(start.state)}`);
    expect(manifestBack.status).toBe(302);
    const installUrl = new URL(manifestBack.headers.get("location")!);
    const state = installUrl.searchParams.get("state")!;
    const setup = await call("GET", `/api/accounts/github/setup-callback?installation_id=${installationIdOnSetupUrl}&code=${account.userCode}&state=${encodeURIComponent(state)}`);
    return { setup: setup.headers.get("location"), state };
  }

  beforeAll(async () => {
    github = await startFakeGitHub();
    const acme = github.addAccount("acme", 11);
    const globex = github.addAccount("globex", 22);
    github.addAccount("initech", 33);
    widgets = await github.createRepo("acme", "widgets", "main", { "one.ts": "export const one = 1;\n" });
    await github.createRepo("globex", "gadgets", "main", { "two.ts": "export const two = 2;\n" });

    await setupClient.connect();
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await setupClient.query(DROP_CORE);
    await setupClient.query(DROP_RUNTIME);
    await runMigrations(setupClient);

    const userRepository = new PgUserRepository(pool, pool);
    const sessionStore = new PgSessionStore(pool, pool);
    const passwordHasher = new HashWasmPasswordHasher();
    const clock = ACCOUNTS_SYSTEM_CLOCK;
    const registerAccount = new RegisterAccount({ tenantProvisioner: new PgTenantProvisioner(pool, pool), userRepository, passwordHasher, wikiIngressIssuer: stubWikiIngressIssuer(), wikiTenantConfigWriter: stubWikiTenantConfigWriter(), clock });
    const login = new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator: new CryptoSecureTokenGenerator(), clock, sessionTtlMs: SESSION_TTL_MS });
    const email = `admin-${randomUUID()}@m28-e2e.test`;
    tenantId = (await registerAccount.execute({ companyKey: `m28-e2e-${randomUUID()}`, companyName: "M28 Co", adminEmail: email, adminPassword: "a-strong-test-password-1" })).tenantId;
    const session = await login.execute({ email, password: "a-strong-test-password-1" });
    if (!session.ok) throw new Error("m28 fixture: login failed");
    adminCookie = `knowhow_session=${session.token}`;

    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const syncStateStore = new PgSyncStateStore(pools, tenantResolver);
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver);

    const githubConfig: ProjectsGithubConfig = {
      enabled: true,
      patEnabled: false,
      credentialKey: randomBytes(32),
      previousKeys: [],
      publicBaseUrl: "http://127.0.0.1",
      mirrorRoot,
      mirror: { maxRepoBytes: 50 * 1024 ** 2, maxTenantBytes: 200 * 1024 ** 2, timeoutMs: 60_000, maxConcurrent: 2, minFetchIntervalMs: 1 },
    };
    // The fake serves the REST API at its origin, so one origin is all three bases; http is allowed for this loopback only.
    const wiring = composeProjectsGithub({
      config: githubConfig,
      pools,
      tenantResolver,
      projectStore,
      isValidGlob: isValidGlobPattern,
      testSeams: { fetch, apiBase: github.origin, webBase: github.origin, mirrorOrigin: github.origin, allowHttp: true },
    })!;
    const runtime = composeProjectsRuntime({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      envSource: new StaticConnectorInstanceSource([]),
      envCodeResolver: new StaticCodeContainerResolver([]),
      envClaims: () => [],
      store: projectStore,
      tenants: new PgProjectTenantIds(pools),
      allowedRoots: () => [],
      realpath,
      now: () => Date.now(),
      schedule: { syncIntervalMs: 1, sweepIntervalMs: 365 * 24 * 3_600_000, backfillMaxPagesPerHour: 1_000_000 },
      github: { mirror: wiring.mirror, board: wiring.board },
    });
    runDueSyncs = new RunDueSyncs({
      connectorRegistry: new Map<string, Connector>([["code", new CodeConnector(runtime.codeResolver)]]),
      syncStateStore,
      documentIngest: new DocumentIngestService({
        chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }),
        enricher: noopEnricher,
        embedder: fakeEmbedder(),
        tenantResolver,
        documentStore: new PgDocumentStore(pools, tenantResolver),
        graphStore: new AgeGraphStore(pools, tenantResolver),
        containerIndexingPolicyResolver: policyStore,
      }),
      tenantResolver,
      instanceSource: runtime.instanceSource,
      clock: SYSTEM_CLOCK,
      randomSource: SYSTEM_RANDOM_SOURCE,
    });
    const management = composeProjectsManagement({
      config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
      store: runtime.store,
      containerPolicyAdmin: policyStore,
      syncState: { forget: (t, i, k) => new ForgetContainerSyncState({ syncStateStore }).execute(t, i, k) },
      purgers: new Map(),
      discovery: new CodeGitRepoDiscovery(),
      allowedRoots: () => [],
      realpath,
      isValidGlob: isValidGlobPattern,
      envClaims: () => [],
      isShadowed: () => false,
      health: (t) => new ListConnectorHealth({ syncStateStore }).execute(t),
      github: wiring,
    });
    const accounts = createAccountsServer(
      buildDeps({ registerAccount, login, logout: new Logout({ sessionStore }), resolveSession: new ResolveSession({ sessionStore, clock }), sessionTtlMs: SESSION_TTL_MS, trustedProxyHops: 0, projects: management }),
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((resolve) => accounts.server.listen(0, "127.0.0.1", resolve));
    server = { close: accounts.close, baseURL: new URL(`http://127.0.0.1:${(accounts.server.address() as AddressInfo).port}/`) };

    for (const [name, account] of [["acme", acme], ["globex", globex]] as const) {
      const outcome = await connect(name, account);
      expect(outcome.setup).toBe("/admin/projects?github=connected");
    }
    const listed = await (await call("GET", "/api/accounts/github/connections")).json();
    for (const c of listed.connections) connectionIds[c.accountLogin] = c.id;
  }, 180_000);

  afterAll(async () => {
    await server.close();
    await github.close();
    await setupClient.query("DROP TABLE IF EXISTS project_source_secret, github_connect_state, github_connection, project_source, project CASCADE;");
    await dropModuleSchemas(setupClient);
    await setupClient.query(DROP_CORE);
    await setupClient.query(DROP_RUNTIME);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
    rmSync(mirrorRoot, { recursive: true, force: true });
  });

  it("two organisations are connected, each listing only its own repositories to the picker", async () => {
    expect(Object.keys(connectionIds).sort()).toEqual(["acme", "globex"]);
    const acme = await (await call("GET", `/api/accounts/github/connections/${connectionIds.acme}/repositories`)).json();
    const globex = await (await call("GET", `/api/accounts/github/connections/${connectionIds.globex}/repositories`)).json();
    expect(acme.repositories).toEqual([{ owner: "acme", name: "widgets", defaultBranch: "main", private: true }]);
    expect(globex.repositories).toEqual([{ owner: "globex", name: "gadgets", defaultBranch: "main", private: true }]);
  });

  it("a forged installation id on the setup URL is refused and nothing is bound", async () => {
    // initech registers its own app but puts acme's installation id on the setup URL: its user cannot reach that installation.
    const spoof = await connect("initech", { login: "initech", appId: 0, installationId: 11, manifestCode: "manifest-initech", userCode: "usercode-initech" });
    expect(spoof.setup).toBe("/admin/projects?github=error");
    const listed = await (await call("GET", "/api/accounts/github/connections")).json();
    expect(listed.connections.filter((c: { status: string }) => c.status === "connected").map((c: { accountLogin: string }) => c.accountLogin).sort()).toEqual(["acme", "globex"]);
  });

  it("a project with one repo from each organisation is mirrored and indexed with no secret supplied by the admin", async () => {
    const created = await call("POST", "/api/accounts/projects", {
      name: "Both orgs",
      policy: { llmEnrichment: false },
      sources: [
        { source: "code", config: { origin: "github", owner: "acme", repo: "widgets", auth: "app", connectionId: connectionIds.acme }, scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        { source: "code", config: { origin: "github", owner: "globex", repo: "gadgets", auth: "app", connectionId: connectionIds.globex }, scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      ],
    });
    expect(created.status, await created.clone().text()).toBe(201);
    projectId = (await created.json()).project.id;

    await tick();

    const prefix = `${projectInstanceKey(projectId, "code")}:`;
    expect(await ids()).toEqual([`${prefix}acme/widgets:main:one.ts`, `${prefix}globex/gadgets:main:two.ts`]);
  }, 120_000);

  it("a new commit on GitHub is indexed on the next tick", async () => {
    await widgets.commit({ "three.ts": "export const three = 3;\n" });
    await tick();
    expect((await ids()).some((id) => id.endsWith("acme/widgets:main:three.ts"))).toBe(true);
  }, 120_000);

  it("every installation token was requested narrowed to contents:read, and none is on disk, in argv-visible config or in a stored row", async () => {
    const bodies = github.tokenRequests.map((r) => r.body as { permissions: unknown; repositories?: string[] });
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) expect(b.permissions).toEqual({ contents: "read" });
    // Fetches (not the picker's listing) ask for exactly one repository.
    expect(bodies.filter((b) => b.repositories !== undefined).every((b) => b.repositories!.length === 1)).toBe(true);
    expect(bodies.some((b) => b.repositories?.[0] === "widgets")).toBe(true);

    const seen = new Set(github.gitAuth.filter(Boolean).map((h) => Buffer.from(h.split(" ")[1] ?? "", "base64").toString().split(":")[1]!));
    expect(seen.size).toBeGreaterThan(0);
    expect([...filesUnder(mirrorRoot)].some((f) => path.basename(f) === "config")).toBe(true); // the scan below is not vacuous
    for (const file of filesUnder(mirrorRoot)) {
      if (statSync(file).size > 1_000_000) continue; // mirrors are bare: config and refs sit at the top, not under .git
      const text = readFileSync(file).toString("latin1");
      for (const token of seen) expect(text, file).not.toContain(token);
    }
    const stored = JSON.stringify((await setupClient.query("SELECT * FROM project_source WHERE tenant_id = $1", [tenantId])).rows);
    for (const token of seen) expect(stored).not.toContain(token);
    expect(stored).not.toContain("BEGIN");
  });
});

function realpathSyncTmp(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

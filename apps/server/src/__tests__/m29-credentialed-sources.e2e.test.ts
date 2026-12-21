// The TWENTY-NINTH system E2E (docs/plans/plan-projects-phase8.md, "E2E (rule 8)": ONE file, the minimum happy path plus one
// no-secret-anywhere sweep): an admin creates a project over HTTP with a Slack, a Confluence and a GitHub-issues source, each
// with a pasted token; they sync into the real pipeline under the project's LLM-off policy (zero Enricher calls); no token
// appears in any response, log line, audit line or stored row; a member is refused every mutation; another tenant sees
// nothing and cannot touch anything; a revoked token quarantines its source and replacing the credential recovers it; delete
// keeps the data and purge removes only that project's documents; and with the flag off the sources are "unavailable" and
// inert (no request leaves for the services, adding one is refused).
//
// Real throughout: the accounts HTTP server + CASL + sessions, `composeProjectsManagement`/`composeProjectsCredentialed`/
// `composeProjectsRuntime` (real AES-GCM sealing, the real descriptors, probes, resolvers, connectors, purgers),
// `RunDueSyncs`, `DocumentIngestService` with the production project-aware policy resolver, Postgres. Fakes only at the edge:
// Slack, Confluence and GitHub are one local HTTP server (`support/fake-credentialed-sources.ts`; the hard-coded hosts are
// rewritten onto it by the injected fetch), and the Embedder/Enricher. NOT exercised: apps/server's `main.ts` itself (this file
// repeats its wiring). Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).

import { randomBytes, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { AddressInfo } from "node:net";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
import { ConfluenceConnector, probeConfluenceContainer, staticConfluenceInstanceResolver } from "@knowhow/connectors-confluence";
import { GitHubConnector, probeGitHubRepository, staticGitHubInstanceResolver } from "@knowhow/connectors-github";
import {
  ClearConnectorQuarantine,
  ForgetContainerSyncState,
  ListConnectorHealth,
  PgSyncStateStore,
  RunDueSyncs,
  StaticConnectorInstanceSource,
  SYSTEM_CLOCK,
  SYSTEM_RANDOM_SOURCE,
  type Connector,
} from "@knowhow/connectors-runtime";
import { SlackConnector, probeSlackChannel, staticSlackInstanceResolver } from "@knowhow/connectors-slack";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DeleteDocument, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, ProjectAwarePolicyResolver } from "@knowhow/indexing";
import { PgProjectStore, PgProjectTenantIds, projectInstanceKey, type SourceDocumentPurger } from "@knowhow/projects";
import { PgTenantProvisioner, PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import type { ProjectsCredentialedConfig } from "../config/projects-credentialed.config.js";
import { composeProjectsCredentialed, composeProjectsProtector } from "../projects-runtime/compose-projects-credentialed.js";
import { composeProjectsManagement } from "../projects-runtime/compose-projects-management.js";
import { composeProjectsRuntime } from "../projects-runtime/compose-projects-runtime.js";
import { ConfluenceDocumentPurger } from "../projects-runtime/confluence-document-purger.js";
import { GitHubIssuesDocumentPurger } from "../projects-runtime/github-issues-document-purger.js";
import { createConfluenceGuard, HostNotAllowedError } from "../projects-runtime/guarded-fetch.js";
import { PROJECT_CAPABLE_SOURCES, toContainerPolicyClearer } from "../projects-runtime/project-policy-wiring.js";
import { SlackDocumentPurger } from "../projects-runtime/slack-document-purger.js";
import { buildDeps } from "./support/accounts-server-deps.js";
import { startFakeCredentialedSources, type FakeCredentialedSources } from "./support/fake-credentialed-sources.js";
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
const PASSWORD = "a-strong-test-password-1";
const DROP_CORE = "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;";
const DROP_RUNTIME = "DROP TABLE IF EXISTS llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;";

const rand = (n: number) => randomBytes(n).toString("hex").slice(0, n).toUpperCase();
// Token shapes the real descriptors accept. Random per run so a leak cannot be a coincidence with a fixture constant.
const SLACK_A = `xoxb-${rand(24)}`;
const SLACK_B = `xoxb-${rand(24)}`;
const SLACK_P2 = `xoxb-${rand(24)}`;
const SLACK_T2 = `xoxb-${rand(24)}`;
const SLACK_BAD = `xoxb-${rand(24)}`; // well-formed, but the fake refuses it
const CONFLUENCE_TOKEN = `cft-${rand(32)}`;
const GITHUB_TOKEN = `github_pat_${rand(40)}`;
const EMAIL = "bot@example.test";
const ALL_SECRETS = [SLACK_A, SLACK_B, SLACK_P2, SLACK_T2, SLACK_BAD, CONFLUENCE_TOKEN, GITHUB_TOKEN];

const CHANNEL = "C0M29ENG001";
const CHANNEL_P2 = "C0M29OPS002";

const fakeEmbedder = (): Embedder => ({ embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" });
/** Counts EVERY Enricher method: the privacy claim is "zero", so no method may be left out. */
function countingEnricher() {
  const calls = { n: 0 };
  const count = <T,>(value: T) => async (): Promise<T> => {
    calls.n += 1;
    return value;
  };
  const enricher: Enricher = {
    enrichChunk: count({ summary: "s", intent: "i", questions: [] }),
    extractPropositions: count([]),
    summarizeCluster: count("cluster"),
    extractEntities: count({ entities: [], relationships: [] }),
    summarizeCommunity: count("community"),
  };
  return { enricher, calls };
}

interface Stack {
  baseURL: URL;
  close: () => Promise<void>;
  runDueSyncs: RunDueSyncs;
}

describe("M29 credentialed sources — Slack, Confluence and GitHub issues through a project, end to end", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  const { enricher, calls: enricherCalls } = countingEnricher();
  const logged: string[] = [];
  const responses: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];
  const stacks: Stack[] = [];
  let fake: FakeCredentialedSources;
  let on: Stack;
  let tenant1: string;
  let tenant2: string;
  let adminCookie: string;
  let memberCookie: string;
  let admin2Cookie: string;
  let p1: { id: string; slackId: string; confluenceId: string; githubId: string };
  let p2Id: string;
  let t2ProjectId: string;
  let buildStack: (flagOn: boolean) => Promise<Stack>;

  const call = async (s: Stack, cookie: string, method: string, p: string, body?: unknown) => {
    const res = await fetch(new URL(p, s.baseURL), { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    responses.push(`${res.status} ${await res.clone().text()}`);
    return res;
  };
  const tick = async (s: Stack) => {
    await new Promise((r) => setTimeout(r, 5));
    await s.runDueSyncs.execute();
  };
  const docs = async (tenantId: string, source?: string) =>
    (await setupClient.query<{ source: string; source_id: string; llm_enrichment: boolean }>("SELECT source, source_id, llm_enrichment FROM documents WHERE tenant_id = $1 AND ($2::text IS NULL OR source = $2) ORDER BY source_id", [tenantId, source ?? null])).rows;
  const docsOf = async (tenantId: string, projectId: string, source: string) => (await docs(tenantId, source)).filter((d) => d.source_id.startsWith(`${projectInstanceKey(projectId, source)}:`));
  const statusOf = async (s: Stack, cookie: string, projectId: string, sourceId: string) => {
    const { project } = await (await call(s, cookie, "GET", `/api/accounts/projects/${projectId}`)).json();
    return project.sources.find((x: { id: string }) => x.id === sourceId)?.runtimeStatus as string | undefined;
  };
  const syncRow = async (tenantId: string, instance: string, key: string) =>
    (await setupClient.query<{ quarantined: boolean }>("SELECT quarantined FROM connector_sync_state WHERE tenant_id = $1 AND connector_instance = $2 AND container_key = $3", [tenantId, instance, key])).rows[0];
  /** Every place a secret could sit: every table of every schema, plus captured responses and console output. */
  const leaks = async (secrets: readonly string[]): Promise<string[]> => {
    const found: string[] = [];
    const encoded = secrets.flatMap((s) => [s, Buffer.from(s).toString("base64"), Buffer.from(`${EMAIL}:${s}`).toString("base64")]);
    const tables = (await setupClient.query<{ schemaname: string; tablename: string }>("SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")).rows;
    for (const t of tables) {
      for (const needle of encoded) {
        try {
          const r = await setupClient.query(`SELECT 1 FROM "${t.schemaname}"."${t.tablename}" x WHERE x::text LIKE $1 LIMIT 1`, [`%${needle}%`]);
          if (r.rowCount) found.push(`table ${t.schemaname}.${t.tablename}`);
        } catch {
          // A table the client cannot render as text is not a place a pasted token can hide.
        }
      }
    }
    for (const needle of encoded) {
      if (responses.some((r) => r.includes(needle))) found.push("an HTTP response");
      if (logged.some((l) => l.includes(needle))) found.push("a log or audit line");
    }
    return found;
  };

  beforeAll(async () => {
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))));
    }
    fake = await startFakeCredentialedSources();
    for (const t of [SLACK_A, SLACK_P2, SLACK_T2]) fake.validSlack.add(t);
    fake.validConfluence.add(CONFLUENCE_TOKEN);
    fake.validGithub.add(GITHUB_TOKEN);
    fake.slackChannels.set(CHANNEL, [
      { ts: "1700000000.000100", text: "deploy plan for the billing release", user: "U1" },
      { ts: "1700000100.000100", text: "rollback procedure agreed", user: "U1" },
    ]);
    fake.slackChannels.set(CHANNEL_P2, [{ ts: "1700000000.000100", text: "ops standup notes", user: "U1" }]);
    fake.confluenceSpaces.set("ENG", [{ id: "1001", title: "Runbook", space: "ENG", body: "<p>Restart the worker then check the queue.</p>", version: 1, when: "2026-01-02T10:00:00.000Z" }]);
    fake.githubRepos.set("acme/widgets", [{ number: 7, title: "Widget crash on save", body: "Steps to reproduce the crash.", updated_at: "2026-01-03T10:00:00.000Z" }]);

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
    const cookieFor = async (email: string) => {
      const r = await login.execute({ email, password: PASSWORD });
      if (!r.ok) throw new Error("m29 fixture: login failed");
      return `knowhow_session=${r.token}`;
    };
    const adminEmail = `admin-${randomUUID()}@m29-e2e.test`;
    tenant1 = (await registerAccount.execute({ companyKey: `m29-e2e-${randomUUID()}`, companyName: "M29 Co", adminEmail, adminPassword: PASSWORD })).tenantId;
    const memberEmail = `member-${randomUUID()}@m29-e2e.test`;
    await userRepository.insert({ tenantId: tenant1, email: memberEmail, passwordHash: await passwordHasher.hash(PASSWORD), role: "member" });
    const admin2Email = `admin2-${randomUUID()}@m29-e2e.test`;
    // Registration is once per install (m4 covers it), so the second tenant is provisioned directly with its own admin.
    tenant2 = randomUUID();
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'M29 Other Co', 'active')", [tenant2, `m29-e2e-b-${tenant2}`]);
    await userRepository.insert({ tenantId: tenant2, email: admin2Email, passwordHash: await passwordHasher.hash(PASSWORD), role: "admin" });
    adminCookie = await cookieFor(adminEmail);
    memberCookie = await cookieFor(memberEmail);
    admin2Cookie = await cookieFor(admin2Email);

    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const projectStore = new PgProjectStore({ pools, tenantResolver });
    const documentStore = new PgDocumentStore(pools, tenantResolver);
    const syncStateStore = new PgSyncStateStore(pools, tenantResolver);
    const policyStore = new PgContainerIndexingPolicyStore(pools, tenantResolver, {
      projectPolicy: { lookup: (t, s, k) => projectStore.policyForContainer(t, s, k), llmOffContainers: (t) => projectStore.llmOffContainers(t), llmOnContainers: (t) => projectStore.llmOnContainers(t) },
    });
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }),
      enricher,
      embedder: fakeEmbedder(),
      tenantResolver,
      documentStore,
      graphStore: new AgeGraphStore(pools, tenantResolver),
      containerIndexingPolicyResolver: new ProjectAwarePolicyResolver({
        base: policyStore,
        lookup: { lookup: (t, s, k) => projectStore.policyForContainer(t, s, k), llmOffContainers: (t) => projectStore.llmOffContainers(t), llmOnContainers: (t) => projectStore.llmOnContainers(t) },
        projectSources: PROJECT_CAPABLE_SOURCES,
      }),
    });
    const credentialedConfig: ProjectsCredentialedConfig = { enabled: true, credentialKey: randomBytes(32), previousKeys: [], confluenceAllowPrivateNetwork: true };
    const purgerDeps = {
      listRefs: (t: string, s: string) => documentStore.listDocumentRefs(t, s),
      deleteDocument: (t: string, s: string, id: string) => new DeleteDocument({ tenantResolver, documentStore }).execute(t, s, id),
    };
    const guard = createConfluenceGuard({ allowPrivateNetwork: true });
    // The Confluence base URL is https in config (the descriptor requires it); the fake speaks http on the same host:port.
    const guardedRewrite: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
      if (!(await guard.isAllowedHost(url))) throw new HostNotAllowedError();
      return fake.rewriteFetch(input, init);
    };

    buildStack = async (flagOn: boolean): Promise<Stack> => {
      const protector = composeProjectsProtector({ github: { previousKeys: [] }, credentialed: credentialedConfig });
      const credentialed = flagOn
        ? composeProjectsCredentialed({
            config: credentialedConfig,
            protector,
            projectStore,
            probes: {
              slack: (channelId, token) => probeSlackChannel(channelId, token, fake.rewriteFetch),
              github: (repo, token) => probeGitHubRepository(repo, token, fake.rewriteFetch),
              confluence: {
                isAllowedHost: guard.isAllowedHost,
                probe: ({ baseUrl, email, mode, containerKey }, token) =>
                  probeConfluenceContainer({ baseUrl, ...(email !== undefined ? { email } : {}), container: mode === "space" ? { containerKey, mode } : { containerKey, mode, rootPageId: containerKey } }, token, guardedRewrite),
              },
            },
          })
        : undefined;
      const supportedSources: ReadonlySet<string> = new Set(["code", ...(credentialed?.descriptors.keys() ?? [])]);
      const runtime = composeProjectsRuntime({
        config: { enabled: true, instanceCacheTtlMs: 3_600_000 },
        envSource: new StaticConnectorInstanceSource([]),
        envCodeResolver: new StaticCodeContainerResolver([]),
        envClaims: () => [],
        supportedSources,
        envSlackResolver: staticSlackInstanceResolver([]),
        envConfluenceResolver: staticConfluenceInstanceResolver([]),
        envGitHubResolver: staticGitHubInstanceResolver([]),
        credentialOpener: credentialed?.credentialOpener,
        store: projectStore,
        tenants: new PgProjectTenantIds(pools),
        allowedRoots: () => [],
        realpath,
        now: () => Date.now(),
        schedule: { syncIntervalMs: 1, sweepIntervalMs: 365 * 24 * 3_600_000, backfillMaxPagesPerHour: 1_000_000 },
      });
      // main.ts: project resolvers only when the flag built them, else the connectors keep their (empty) env form.
      const runDueSyncs = new RunDueSyncs({
        connectorRegistry: new Map<string, Connector>([
          ["confluence", runtime.confluenceResolver ? new ConfluenceConnector(runtime.confluenceResolver, undefined, guardedRewrite) : new ConfluenceConnector([])],
          ["slack", new SlackConnector(runtime.slackResolver ?? [], fake.rewriteFetch)],
          ["github", new GitHubConnector(runtime.githubResolver ?? [], fake.rewriteFetch)],
          ["code", new CodeConnector(runtime.codeResolver)],
        ]),
        syncStateStore,
        documentIngest,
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
        purgers: new Map<string, SourceDocumentPurger>([
          ["confluence", new ConfluenceDocumentPurger(purgerDeps)],
          ["github", new GitHubIssuesDocumentPurger(purgerDeps)],
          ["slack", new SlackDocumentPurger(purgerDeps)],
        ]),
        discovery: new CodeGitRepoDiscovery(),
        allowedRoots: () => [],
        realpath,
        isValidGlob: isValidGlobPattern,
        envClaims: () => [],
        isShadowed: () => false,
        isSupportedSource: (s) => supportedSources.has(s),
        health: (t) => new ListConnectorHealth({ syncStateStore }).execute(t),
        credentialed,
        syncRetrier: { retry: async (t, i, k) => void (await new ClearConnectorQuarantine({ syncStateStore }).execute(t, i, k)) },
        logger: { warn: (event, fields) => void logged.push(`${event} ${JSON.stringify(fields)}`) },
      });
      const accounts = createAccountsServer(
        buildDeps({ registerAccount, login, logout: new Logout({ sessionStore }), resolveSession: new ResolveSession({ sessionStore, clock }), sessionTtlMs: SESSION_TTL_MS, trustedProxyHops: 0, projects: management }),
        { readinessCheck: () => Promise.resolve(true) },
      );
      await new Promise<void>((resolve) => accounts.server.listen(0, "127.0.0.1", resolve));
      const stack = { close: accounts.close, baseURL: new URL(`http://127.0.0.1:${(accounts.server.address() as AddressInfo).port}/`), runDueSyncs };
      stacks.push(stack);
      return stack;
    };
    on = await buildStack(true);
  }, 180_000);

  afterAll(async () => {
    for (const s of spies) s.mockRestore();
    await Promise.all(stacks.map((s) => s.close()));
    await fake.close();
    await setupClient.query("DROP TABLE IF EXISTS project_source_secret, github_connect_state, github_connection, project_source, project CASCADE;");
    await dropModuleSchemas(setupClient);
    await setupClient.query(DROP_CORE);
    await setupClient.query(DROP_RUNTIME);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  const slackSource = (channelId: string, token: string) => ({ source: "slack", config: { channelId, token }, scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const });

  it("an admin creates one project with a Slack, a Confluence and a GitHub issues source: tokens are probed, accepted once and never handed back", async () => {
    expect((await (await call(on, adminCookie, "GET", "/api/accounts/session")).json()).credentialedSources).toEqual({ confluence: true, slack: true, github: true });

    // A well-formed token the service refuses: 400 naming the field only, nothing created.
    const refused = await call(on, adminCookie, "POST", "/api/accounts/projects", { name: "Refused", policy: { llmEnrichment: false }, sources: [slackSource(CHANNEL, SLACK_BAD)] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "validation_failed", field: "sources[0].token" });
    expect((await setupClient.query("SELECT 1 FROM project WHERE tenant_id = $1", [tenant1])).rowCount).toBe(0);

    const created = await call(on, adminCookie, "POST", "/api/accounts/projects", {
      name: "Credentialed",
      policy: { llmEnrichment: false },
      sources: [
        slackSource(CHANNEL, SLACK_A),
        { source: "confluence", config: { baseUrl: `https://127.0.0.1:${fake.port}/wiki`, email: EMAIL, mode: "space", spaceKey: "ENG", token: CONFLUENCE_TOKEN }, scopes: ["global"], trustTier: 2, sensitivity: "internal" },
        { source: "github", config: { repo: "acme/widgets", token: GITHUB_TOKEN }, scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      ],
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { project } = await created.json();
    const byType = Object.fromEntries(project.sources.map((s: { source: string; id: string }) => [s.source, s]));
    expect(project.policy.llmEnrichment).toBe(false);
    for (const s of project.sources) {
      expect(s.hasCredential).toBe(true);
      expect(s.config.token).toBeUndefined();
    }
    expect(byType.slack).toMatchObject({ containerKey: CHANNEL });
    expect(byType.confluence).toMatchObject({ containerKey: "ENG" });
    expect(byType.github).toMatchObject({ containerKey: "acme/widgets" });
    p1 = { id: project.id, slackId: byType.slack.id, confluenceId: byType.confluence.id, githubId: byType.github.id };
  });

  it("the sources sync into the project's documents with LLM enrichment off: zero Enricher calls, each service saw only its own token", async () => {
    await tick(on);
    const [slack, confluence, github] = await Promise.all([docsOf(tenant1, p1.id, "slack"), docsOf(tenant1, p1.id, "confluence"), docsOf(tenant1, p1.id, "github")]);
    expect(slack).toHaveLength(1); // both messages fall in one day digest
    expect(confluence.map((d) => d.source_id)).toEqual([`${projectInstanceKey(p1.id, "confluence")}:1001`]);
    expect(github).toHaveLength(1);
    for (const d of [...slack, ...confluence, ...github]) expect(d.llm_enrichment).toBe(false);
    expect(enricherCalls.n).toBe(0);

    const authBy = (service: string) => new Set(fake.requests.filter((r) => r.service === service).map((r) => r.authorization));
    expect(authBy("slack").has(`Bearer ${SLACK_A}`)).toBe(true);
    expect([...authBy("slack")].every((a) => a === `Bearer ${SLACK_A}` || a === `Bearer ${SLACK_BAD}`)).toBe(true);
    expect([...authBy("github")]).toEqual([`Bearer ${GITHUB_TOKEN}`]);
    expect([...authBy("confluence")]).toEqual([`Basic ${Buffer.from(`${EMAIL}:${CONFLUENCE_TOKEN}`).toString("base64")}`]);

    for (const id of [p1.slackId, p1.confluenceId, p1.githubId]) expect(await statusOf(on, adminCookie, p1.id, id)).toBe("healthy");
  });

  it("no token is in any response, log line, audit line or stored row (and the sweep is not vacuous)", async () => {
    // Non-vacuity: the sweep does see stored project rows, sealed secrets, documents and the captured audit/log output.
    expect((await setupClient.query("SELECT 1 FROM project_source WHERE tenant_id = $1 AND config::text LIKE $2", [tenant1, `%${CHANNEL}%`])).rowCount).toBe(1);
    expect((await setupClient.query("SELECT 1 FROM project_source_secret WHERE tenant_id = $1", [tenant1])).rowCount).toBe(3);
    expect(logged.some((l) => l.includes("project_created"))).toBe(true);
    expect(responses.length).toBeGreaterThan(3);
    expect(await leaks([SLACK_A, SLACK_BAD, CONFLUENCE_TOKEN, GITHUB_TOKEN])).toEqual([]);
  });

  it("a member can read the project but is refused every mutation, and sees no credential detail", async () => {
    const listed = await call(on, memberCookie, "GET", "/api/accounts/projects");
    expect(listed.status).toBe(200);
    for (const s of (await listed.json()).projects[0].sources) {
      expect(s.hasCredential).toBeUndefined();
      expect(s.config.baseUrl).toBeUndefined();
      expect(s.config.token).toBeUndefined();
    }
    for (const [m, p, b] of [
      ["POST", "/api/accounts/projects", { name: "x", policy: { llmEnrichment: false }, sources: [slackSource(CHANNEL, SLACK_A)] }],
      ["POST", `/api/accounts/projects/${p1.id}/sources`, slackSource("C0M29MEMBER9", SLACK_A)],
      ["PUT", `/api/accounts/projects/${p1.id}/sources/${p1.slackId}`, { config: { token: SLACK_A } }],
      ["DELETE", `/api/accounts/projects/${p1.id}/sources/${p1.githubId}`, undefined],
      ["POST", `/api/accounts/projects/${p1.id}/purge`, undefined],
      ["DELETE", `/api/accounts/projects/${p1.id}?purge=true`, undefined],
    ] as const) {
      expect((await call(on, memberCookie, m, p, b)).status, `${m} ${p}`).toBe(403);
    }
    expect((await docs(tenant1)).length).toBe(3);
    expect((await setupClient.query("SELECT 1 FROM project_source_secret WHERE tenant_id = $1", [tenant1])).rowCount).toBe(3);
  });

  it("another tenant sees nothing of it and cannot touch it, yet can add the same channel with its own token", async () => {
    expect((await (await call(on, admin2Cookie, "GET", "/api/accounts/projects")).json()).projects).toEqual([]);
    for (const [m, p, b] of [
      ["GET", `/api/accounts/projects/${p1.id}`, undefined],
      ["PUT", `/api/accounts/projects/${p1.id}/sources/${p1.slackId}`, { config: { token: SLACK_T2 } }],
      ["DELETE", `/api/accounts/projects/${p1.id}/sources/${p1.slackId}`, undefined],
      ["POST", `/api/accounts/projects/${p1.id}/purge`, undefined],
    ] as const) {
      expect((await call(on, admin2Cookie, m, p, b)).status, `${m} ${p}`).toBe(404);
    }
    expect(await docsOf(tenant1, p1.id, "slack")).toHaveLength(1);

    const created = await call(on, admin2Cookie, "POST", "/api/accounts/projects", { name: "Other", policy: { llmEnrichment: false }, sources: [slackSource(CHANNEL, SLACK_T2)] });
    expect(created.status, await created.clone().text()).toBe(201);
    t2ProjectId = (await created.json()).project.id;
    await tick(on);
    expect(await docsOf(tenant2, t2ProjectId, "slack")).toHaveLength(1);
    expect((await docs(tenant2)).every((d) => d.source_id.startsWith(`${projectInstanceKey(t2ProjectId, "slack")}:`))).toBe(true);
    expect((await docs(tenant1)).some((d) => d.source_id.includes(t2ProjectId))).toBe(false);
    expect((await docs(tenant1)).length).toBe(3);
  });

  it("a revoked token quarantines its source; replacing the credential recovers it, and the new token is the one used", async () => {
    fake.validSlack.delete(SLACK_A);
    fake.validSlack.add(SLACK_B);
    fake.slackChannels.get(CHANNEL)!.push({ ts: "1700200000.000100", text: "post-rotation message", user: "U1" });
    await tick(on);

    expect(await statusOf(on, adminCookie, p1.id, p1.slackId)).toBe("quarantined");
    expect((await syncRow(tenant1, projectInstanceKey(p1.id, "slack"), CHANNEL))?.quarantined).toBe(true);
    expect(await statusOf(on, adminCookie, p1.id, p1.githubId)).toBe("healthy"); // the other sources are untouched
    expect(await docsOf(tenant1, p1.id, "slack")).toHaveLength(1);

    const replaced = await call(on, adminCookie, "PUT", `/api/accounts/projects/${p1.id}/sources/${p1.slackId}`, { config: { token: SLACK_B } });
    expect(replaced.status, await replaced.clone().text()).toBe(200);
    expect((await replaced.json()).source.hasCredential).toBe(true);
    expect((await syncRow(tenant1, projectInstanceKey(p1.id, "slack"), CHANNEL))?.quarantined).toBe(false);

    fake.requests.length = 0;
    await tick(on);
    expect(await statusOf(on, adminCookie, p1.id, p1.slackId)).toBe("healthy");
    expect(await docsOf(tenant1, p1.id, "slack")).toHaveLength(2); // the post-rotation day's digest arrived
    const slackAuth = new Set(fake.requests.filter((r) => r.service === "slack").map((r) => r.authorization));
    expect(slackAuth.has(`Bearer ${SLACK_B}`)).toBe(true);
    expect(slackAuth.has(`Bearer ${SLACK_A}`)).toBe(false); // the revoked token is never sent again (tenant 2 syncs the same channel with its own)
    expect(enricherCalls.n).toBe(0);
  });

  it("deleting a project keeps its indexed data; purging another removes only that project's documents", async () => {
    const created = await call(on, adminCookie, "POST", "/api/accounts/projects", { name: "Ops", policy: { llmEnrichment: false }, sources: [slackSource(CHANNEL_P2, SLACK_P2)] });
    expect(created.status, await created.clone().text()).toBe(201);
    p2Id = (await created.json()).project.id;
    await tick(on);
    expect(await docsOf(tenant1, p2Id, "slack")).toHaveLength(1);

    const deleted = await call(on, adminCookie, "DELETE", `/api/accounts/projects/${p2Id}`);
    expect(deleted.status).toBe(200);
    expect(await docsOf(tenant1, p2Id, "slack")).toHaveLength(1); // data kept
    expect((await setupClient.query("SELECT 1 FROM project WHERE id = $1", [p2Id])).rowCount).toBe(0);
    expect((await setupClient.query("SELECT 1 FROM connector_sync_state WHERE tenant_id = $1 AND connector_instance = $2", [tenant1, projectInstanceKey(p2Id, "slack")])).rowCount).toBe(0);

    const t2Before = (await docs(tenant2)).length;
    const before = (await docs(tenant1)).length;
    const p1Count = (await docs(tenant1)).filter((d) => d.source_id.startsWith(`project-${p1.id}`)).length;
    expect(p1Count).toBe(4); // slack x2, confluence, github
    const purged = await call(on, adminCookie, "POST", `/api/accounts/projects/${p1.id}/purge`);
    expect(purged.status).toBe(200);
    expect(await purged.json()).toEqual({ documentsDeleted: p1Count, sourcesSkipped: 0 });
    const after = await docs(tenant1);
    expect(after).toHaveLength(before - p1Count);
    expect(after.every((d) => d.source_id.startsWith(`${projectInstanceKey(p2Id, "slack")}:`))).toBe(true); // the deleted project's data is not touched
    expect((await docs(tenant2)).length).toBe(t2Before); // nor another tenant's
    expect(await (await call(on, adminCookie, "POST", `/api/accounts/projects/${p1.id}/purge`)).json()).toEqual({ documentsDeleted: 0, sourcesSkipped: 0 });
  });

  it("with the flag off the stored sources are unavailable and inert, and a new one is refused", async () => {
    const off = await buildStack(false);
    expect((await (await call(off, admin2Cookie, "GET", "/api/accounts/session")).json()).credentialedSources).toBeUndefined();
    const { project } = await (await call(off, admin2Cookie, "GET", `/api/accounts/projects/${t2ProjectId}`)).json();
    expect(project.sources[0].runtimeStatus).toBe("unavailable");
    expect(project.sources[0].hasCredential).toBeUndefined();

    fake.slackChannels.get(CHANNEL)!.push({ ts: "1700400000.000100", text: "message the flag-off runtime must not fetch", user: "U1" });
    fake.requests.length = 0;
    const docsBefore = (await docs(tenant2)).length;
    await tick(off);
    expect(fake.requests).toEqual([]); // no request left for any service
    // Not scheduled at all: a scheduled-but-unresolvable source would churn into "no configured instance" quarantine.
    expect((await syncRow(tenant2, projectInstanceKey(t2ProjectId, "slack"), CHANNEL))?.quarantined).toBe(false);
    expect((await docs(tenant2)).length).toBe(docsBefore);

    const refused = await call(off, admin2Cookie, "POST", `/api/accounts/projects/${t2ProjectId}/sources`, slackSource("C0M29OFF0001", SLACK_T2));
    expect(refused.status).toBe(400);
    expect(fake.requests).toEqual([]); // refused before any probe
    expect(await leaks(ALL_SECRETS)).toEqual([]); // the whole run, flag off included
    expect(enricherCalls.n).toBe(0);
  });
});

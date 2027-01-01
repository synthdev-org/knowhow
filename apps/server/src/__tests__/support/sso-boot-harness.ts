// Test-only: boots the host's SSO seam the way main.ts does (loadSsoPlugin -> runMigrations with the plugin's
// migrations -> guardSso -> accounts use cases -> createAccountsServer) against a real, dedicated test Postgres,
// then hands back a real HTTP base URL. The plugin module is injected (nothing is installed under node_modules).
/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: parameter names in the SsoBoot method signatures are not variables; repo typecheck is authoritative */
import type { AddressInfo } from "node:net";

import {
  AcceptInvitation,
  CompleteSsoLogin,
  ConfigureSso,
  createAccountsServer,
  CreateInviteLink,
  CryptoSecureTokenGenerator,
  DisableSso,
  GetInstallStatus,
  GetInviteLinkStatus,
  GetSsoConfig,
  guardAuditAdmin,
  guardSso,
  HashWasmPasswordHasher,
  JoinViaInviteLink,
  Login,
  Logout,
  NOOP_SSO,
  PluginAuditEmitter,
  PgInvitationRepository,
  PgInviteLinkRepository,
  PgSessionStore,
  PgUserRepository,
  PreviewInviteLink,
  ResolveLoginMethod,
  ResolveSession,
  RevokeInviteLink,
  SYSTEM_CLOCK,
  UpdateSsoConfig,
} from "@knowhow/accounts";
import { PgTenantProvisioner } from "@knowhow/tenancy";
import type { SsoPluginDeps, SsoPluginModule } from "@knowhow/tier1-ports";
import { Client as PgClient, Pool } from "pg";

import { runMigrations } from "../../bootstrap/migrate.js";
import { type LoadedSsoPlugin, loadSsoPlugin } from "../../bootstrap/sso-plugin.js";
import { buildDeps } from "./accounts-server-deps.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./schema-reset.js";

const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const open = { tryConsume: () => true };
const REDIRECT_BASE = "https://kb.example.test";

export interface SsoBoot {
  baseURL: URL;
  redirectUri: string;
  /** Everything the plugin was told to log, so a test can assert no secret leaked. */
  logs: string[];
  counters: string[];
  /** What the host's own audit counters were told, as `[name, attributes]` JSON. */
  hostCounters: string[];
  loaded: LoadedSsoPlugin;
  pool: Pool;
  /** An organisation with one password admin; returns the tenant id. */
  seedAdmin(input: { companyKey: string; email: string; password: string }): Promise<string>;
  /** A password member in an existing tenant. */
  seedMember(input: { tenantId: string; email: string; password: string }): Promise<void>;
  /** Password login over real HTTP; returns the session cookie pair (or the failing response). */
  passwordLogin(email: string, password: string): Promise<{ response: Response; cookie: string | undefined }>;
  close(): Promise<void>;
}

export function cookiePairs(response: Response): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    pairs[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return pairs;
}

async function dropEverything(setup: PgClient): Promise<void> {
  await dropModuleSchemas(setup);
  await setup.query("DROP SCHEMA IF EXISTS fixture_sso CASCADE");
  await setup.query(
    "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;",
  );
}

async function resetDatabase(): Promise<PgClient> {
  const setup = new PgClient(PG);
  await setup.connect();
  await acquireSchemaResetLock(setup);
  await dropEverything(setup);
  return setup;
}

function buildAccountsServer(pool: Pool, loaded: LoadedSsoPlugin, hostCounters: string[]) {
  const sso = guardSso(loaded.plugin ?? NOOP_SSO);
  const userRepository = new PgUserRepository(pool, pool);
  const invitationRepository = new PgInvitationRepository(pool, pool);
  const sessionStore = new PgSessionStore(pool, pool);
  const inviteLinkRepository = new PgInviteLinkRepository(pool, pool);
  const passwordHasher = new HashWasmPasswordHasher();
  const secureTokenGenerator = new CryptoSecureTokenGenerator();
  const clock = SYSTEM_CLOCK;
  const sessionTtlMs = 3_600_000;
  const ssoAdmin = { admin: sso.admin };
  // Wired like apps/server/src/main.ts: only when the plugin has an audit facet.
  const counter = (name: string) => ({ add: (v: number, a?: unknown) => void (v > 0 && hostCounters.push(JSON.stringify([name, a]))) });
  const meter = { createCounter: counter, createUpDownCounter: () => ({ add: () => undefined }), createHistogram: () => ({ record: () => undefined }) } as never;
  const audit = loaded.plugin?.audit
    ? { emitter: new PluginAuditEmitter({ sink: loaded.plugin.audit.sink, counter: counter("knowhow.accounts.audit.emit") }), admin: guardAuditAdmin(loaded.plugin.audit.admin) }
    : undefined;

  const server = createAccountsServer(
    buildDeps({
      ...(audit && { audit }),
      meter,
      getInstallStatus: new GetInstallStatus({ userRepository }),
      login: new Login({ userRepository, passwordHasher, sessionStore, secureTokenGenerator, clock, sessionTtlMs, sso: sso.login }),
      logout: new Logout({ sessionStore }),
      resolveSession: new ResolveSession({ sessionStore, clock }),
      acceptInvitation: new AcceptInvitation({ invitationRepository, sessionStore, passwordHasher, secureTokenGenerator, clock, sessionTtlMs, sso: sso.login }),
      inviteLink: {
        getInviteLinkStatus: new GetInviteLinkStatus({ inviteLinkRepository, clock }),
        createInviteLink: new CreateInviteLink({ inviteLinkRepository, secureTokenGenerator, clock, sso: sso.login }),
        revokeInviteLink: new RevokeInviteLink({ inviteLinkRepository }),
        previewInviteLink: new PreviewInviteLink({ inviteLinkRepository, clock, sso: sso.login }),
        joinViaInviteLink: new JoinViaInviteLink({ inviteLinkRepository, clock, sessionStore, passwordHasher, secureTokenGenerator, sessionTtlMs, sso: sso.login }),
      },
      sso: {
        resolveLoginMethod: new ResolveLoginMethod({ sso: sso.login }),
        completeSsoLogin: new CompleteSsoLogin({ sso: sso.login, userRepository, invitationRepository, sessionStore, secureTokenGenerator, clock, sessionTtlMs }),
        getSsoConfig: new GetSsoConfig(ssoAdmin),
        configureSso: new ConfigureSso(ssoAdmin),
        updateSsoConfig: new UpdateSsoConfig(ssoAdmin),
        disableSso: new DisableSso(ssoAdmin),
        redirectBaseUrl: REDIRECT_BASE,
        available: loaded.plugin !== null,
      },
      sessionTtlMs,
      trustedProxyHops: 0,
      // Every request here comes from one loopback address; the bucket behaviour itself is unit-tested.
      rateLimiters: { authIp: open, authEmail: open, ssoConfigTenant: open, joinIp: open, inviteTenant: open, auditTenant: open },
    }),
    { readinessCheck: () => Promise.resolve(true) },
  );
  return { server, userRepository, passwordHasher };
}

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve the cross-package type, so it reads it as any
export async function bootWithSso(options: { module: SsoPluginModule | null }): Promise<SsoBoot> {
  const pool = new Pool(PG);
  const setup = await resetDatabase();

  const logs: string[] = [];
  const counters: string[] = [];
  const hostCounters: string[] = [];
  const record = (m: string, f?: Record<string, unknown>) => void logs.push(JSON.stringify([m, f]));
  const ssoDeps: SsoPluginDeps = {
    db: pool,
    isAllowedHost: () => Promise.resolve(false),
    env: { KNOWHOW_SSO_ENCRYPTION_KEY: "boot-test-secret-key-value" },
    now: () => new Date(),
    log: { info: record, warn: record, error: record },
    counter: (name, labels) => void counters.push(JSON.stringify([name, labels])),
  };
  const mod = options.module;
  const loaded = await loadSsoPlugin({ pluginName: mod ? "@fixture/sso" : null }, ssoDeps, () => Promise.resolve(mod));
  await runMigrations(setup, loaded.migrations.length > 0 ? [{ module: "enterprise-sso", migrations: loaded.migrations }] : []);

  const { server, userRepository, passwordHasher } = buildAccountsServer(pool, loaded, hostCounters);
  await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
  const baseURL = new URL(`http://127.0.0.1:${(server.server.address() as AddressInfo).port}/`);
  const provisioner = new PgTenantProvisioner(pool, pool);

  async function csrf(): Promise<Record<string, string>> {
    const response = await fetch(new URL("/api/accounts/csrf", baseURL));
    const { csrfToken } = (await response.json()) as { csrfToken: string };
    return { cookie: `knowhow_csrf=${cookiePairs(response).knowhow_csrf}`, "x-csrf-token": csrfToken };
  }

  return {
    baseURL,
    redirectUri: `${REDIRECT_BASE}/api/accounts/sso/callback`,
    logs,
    counters,
    hostCounters,
    loaded,
    pool,
    async seedAdmin({ companyKey, email, password }) {
      const { tenant } = await provisioner.provision({ key: companyKey, name: companyKey });
      await userRepository.insert({ tenantId: tenant.id, email, passwordHash: await passwordHasher.hash(password), role: "admin" });
      return tenant.id;
    },
    async seedMember({ tenantId, email, password }) {
      await userRepository.insert({ tenantId, email, passwordHash: await passwordHasher.hash(password), role: "member" });
    },
    async passwordLogin(email, password) {
      const response = await fetch(new URL("/api/accounts/login", baseURL), {
        method: "POST",
        headers: { "content-type": "application/json", ...(await csrf()) },
        body: JSON.stringify({ email, password }),
      });
      const session = cookiePairs(response).knowhow_session as string | undefined;
      return { response, cookie: session === undefined ? undefined : `knowhow_session=${session}` };
    },
    async close() {
      await teardownStep("accounts server", () => server.close());
      await teardownStep("drop schemas and tables", () => dropEverything(setup));
      await teardownStep("release lock", () => releaseSchemaResetLock(setup));
      await teardownStep("pool", () => pool.end());
      await teardownStep("setup client", () => setup.end());
    },
  };
}

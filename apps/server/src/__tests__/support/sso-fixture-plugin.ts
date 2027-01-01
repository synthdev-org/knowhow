// Test-only: a tiny in-memory SSO plugin that implements the real SsoPluginModule contract, so a boot test can prove
// the host seam (loader, migrations, ports, cookies, JIT handshake, enforcement) with no real IdP and no
// @knowhow/enterprise. Stands in for the enterprise package only at the module boundary; everything behind it is the host's.
/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-redundant-type-constituents -- the SsoPlugin ports are Promise-returning by contract; this in-memory fixture has nothing to await. Codacy runs without TS type info, so it also misreads the imported types as any */
import { createHash, randomBytes } from "node:crypto";

import { SSO_PLUGIN_API_VERSION, type AuditPlugin, type SsoOidcConfig, type StoredAuditEvent, type SsoPlugin, type SsoPluginDeps, type SsoPluginModule } from "@knowhow/tier1-ports";

export const FIXTURE_GOOD_CODE = "fixture-good-code";
export const FIXTURE_IDP = "https://idp.fixture.test";
/** Creates a schema of its own that points at an open-module table, like the real plugin's migrations. */
export const FIXTURE_MIGRATION_SQL = `
  CREATE SCHEMA IF NOT EXISTS fixture_sso;
  CREATE TABLE fixture_sso.marker (tenant_id UUID PRIMARY KEY REFERENCES tenancy.tenant(id) ON DELETE CASCADE);
`;

/** In-memory stand-in for the enterprise audit facet; the test owns the object so it can read what was recorded and make the sink misbehave. */
export interface FixtureAudit {
  events: StoredAuditEvent[];
  /** How `sink.record` behaves: stores the event, throws, or never settles. */
  recordMode: "ok" | "throw" | "hang";
  retentionDays: number | null;
  ticks: number;
}

export const createFixtureAudit = (): FixtureAudit => ({ events: [], recordMode: "ok", retentionDays: null, ticks: 0 });

function fixtureAuditFacet(audit: FixtureAudit, now: () => string): AuditPlugin {
  const view = { url: "https://siem.fixture.test/in", enabled: true, hasSecret: true, hasBearerToken: false, createdAt: now(), updatedAt: now() };
  return {
    sink: {
      async record({ tenantId, events }) {
        if (audit.recordMode === "throw") throw new Error("sink exploded");
        if (audit.recordMode === "hang") return new Promise(() => undefined);
        for (const e of events) audit.events.push({ ...e, tenantId, recordedAt: now() });
        return { ok: true };
      },
    },
    admin: {
      async list({ tenantId, cursor, limit }) {
        const mine = audit.events.filter((e) => e.tenantId === tenantId);
        const start = cursor === undefined ? 0 : Number(cursor);
        if (!Number.isInteger(start) || start < 0) return { ok: false, reason: "invalid_cursor" };
        const page = mine.slice(start, start + limit);
        return { ok: true, events: page, ...(start + limit < mine.length ? { nextCursor: String(start + limit) } : {}) };
      },
      async getSiem() {
        return { ok: true, config: view };
      },
      async putSiem() {
        return { ok: true, config: view };
      },
      async deleteSiem() {
        return { ok: true };
      },
      async testSiem() {
        return { ok: true, status: 204 };
      },
      async getRetention() {
        return { ok: true, days: audit.retentionDays, isDefault: audit.retentionDays === null };
      },
      async putRetention({ days }) {
        audit.retentionDays = days;
        return { ok: true, days };
      },
      async status() {
        return { ok: true, status: { backlog: 0, parkedRanges: 0 } };
      },
    },
    async tick() {
      audit.ticks += 1;
    },
  };
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

interface Attempt {
  tenantId: string;
  email: string;
  bindingHash: string;
}

/** `options.audit` adds the in-memory audit facet; without it the plugin has none (the host must then register nothing). */
export function createFixtureModule(overrides: Partial<SsoPluginModule> = {}, options: { audit?: FixtureAudit } = {}): SsoPluginModule {
  return {
    pluginApiVersion: SSO_PLUGIN_API_VERSION,
    manifest: { name: "@fixture/sso", version: "0.0.1" },
    migrations: [{ name: "0001_fixture.sql", sql: FIXTURE_MIGRATION_SQL }],
    async createSsoPlugin(deps: SsoPluginDeps): Promise<SsoPlugin> {
      const configs = new Map<string, SsoOidcConfig>();
      const attempts = new Map<string, Attempt>();
      const identities = new Map<string, string>();
      const now = () => deps.now().toISOString();

      const configForEmail = (email: string): SsoOidcConfig | undefined => {
        const parts = email.trim().toLowerCase().split("@");
        // Exact single-@ domain match: attacker@acme.test.evil.test must not match acme.test.
        if (parts.length !== 2) return undefined;
        return [...configs.values()].find((c) => c.status === "active" && c.allowedEmailDomain === parts[1]);
      };

      return {
        ...(options.audit && { audit: fixtureAuditFacet(options.audit, now) }),
        login: {
          async resolveLoginMethod({ email, redirectUri }) {
            const config = configForEmail(email);
            if (!config) return { method: "password" };
            const state = randomBytes(16).toString("hex");
            const secret = randomBytes(16).toString("hex");
            attempts.set(sha256Hex(state), { tenantId: config.tenantId, email: email.trim().toLowerCase(), bindingHash: sha256Hex(secret) });
            return {
              method: "sso",
              startUrl: `${FIXTURE_IDP}/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
              passwordAllowed: !config.ssoEnforced,
              browserBinding: { stateHash: sha256Hex(state), secret },
            };
          },
          async completeLogin({ state, authorizationCode, browserBinding }) {
            const attempt = attempts.get(sha256Hex(state));
            if (!attempt) return { ok: false, reason: "invalid_or_expired_attempt" };
            if (browserBinding === null || sha256Hex(browserBinding) !== attempt.bindingHash) return { ok: false, reason: "binding_mismatch" };
            attempts.delete(sha256Hex(state));
            if (authorizationCode !== FIXTURE_GOOD_CODE) return { ok: false, reason: "unauthenticated" };
            const subject = `sub-${attempt.email}`;
            const userId = identities.get(`${attempt.tenantId}|${FIXTURE_IDP}|${subject}`);
            if (userId) return { ok: true, resolution: "existing_identity", tenantId: attempt.tenantId, userId };
            return { ok: true, resolution: "needs_resolution", tenantId: attempt.tenantId, email: attempt.email, issuer: FIXTURE_IDP, subject };
          },
          async linkIdentity({ tenantId, issuer, subject, userId }) {
            const key = `${tenantId}|${issuer}|${subject}`;
            const existing = identities.get(key);
            if (existing !== undefined && existing !== userId) return { ok: false, reason: "conflict" };
            identities.set(key, userId);
            const config = configs.get(tenantId);
            if (config) config.hasBeenUsedSuccessfully = true;
            return { ok: true };
          },
          async abandonLogin({ state }) {
            attempts.delete(sha256Hex(state));
            return { ok: true };
          },
          async isSsoEnforced(tenantId) {
            const c = configs.get(tenantId);
            return c !== undefined && c.status === "active" && c.ssoEnforced;
          },
          async isSsoConfigured(tenantId) {
            return configs.get(tenantId)?.status === "active";
          },
          async isDomainClaimedByOtherTenant({ tenantId, domain }) {
            return [...configs.values()].some((c) => c.status === "active" && c.allowedEmailDomain === domain.toLowerCase() && c.tenantId !== tenantId);
          },
        },
        admin: {
          async configure(input) {
            if (configs.has(input.tenantId)) return { ok: false, reason: "already_exists" };
            const domain = input.allowedEmailDomain.trim().toLowerCase();
            if ([...configs.values()].some((c) => c.status === "active" && c.allowedEmailDomain === domain)) return { ok: false, reason: "domain_taken" };
            const config: SsoOidcConfig = {
              id: `cfg-${input.tenantId}`, tenantId: input.tenantId, issuer: input.issuer, clientId: input.clientId, allowedEmailDomain: domain, ...(input.groupsClaim === undefined ? {} : { groupsClaim: input.groupsClaim }),
              ssoEnforced: false, status: "active", hasBeenUsedSuccessfully: false, createdAt: now(), updatedAt: now(),
            };
            configs.set(input.tenantId, config);
            return { ok: true, config: { ...config } };
          },
          async update(input) {
            const config = configs.get(input.tenantId);
            if (!config) return { ok: false, reason: "not_found" };
            if (input.ssoEnforced === true && !config.hasBeenUsedSuccessfully) return { ok: false, reason: "enforcement_not_allowed" };
            Object.assign(config, { issuer: input.issuer, clientId: input.clientId, allowedEmailDomain: input.allowedEmailDomain.trim().toLowerCase(), groupsClaim: input.groupsClaim, ssoEnforced: input.ssoEnforced ?? config.ssoEnforced, updatedAt: now() });
            return { ok: true, config: { ...config } };
          },
          async getConfig(tenantId) {
            const c = configs.get(tenantId);
            return { ok: true, config: c ? { ...c } : null };
          },
          async disable(tenantId) {
            const c = configs.get(tenantId);
            if (!c) return { ok: false, reason: "not_found" };
            c.status = "disabled";
            return { ok: true };
          },
        },
      };
    },
    ...overrides,
  };
}

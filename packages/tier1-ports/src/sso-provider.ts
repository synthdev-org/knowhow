// Plain DTOs and interfaces only: no logic, no dependency on any other package, no licence fields.
// Every port method resolves and never throws; the host maps a throw or a timeout (3000 ms; 12000 ms for the IdP-calling completeLogin, configure and update) to the
// fail-closed value (login-method => password, completeLogin => idp_unavailable, linkIdentity =>
// unavailable, isSsoEnforced/isSsoConfigured/isDomainClaimedByOtherTenant => the host refuses the request with a 503 sso_unavailable, config ops => unavailable).
import type { AuditPlugin } from "./audit-export.js";
import type { GroupDirectoryPort } from "./group-directory.js";
import type { SSO_PLUGIN_API_VERSION } from "./index.js";

export type SsoLoginMethod =
  | { method: "password" }
  | {
      method: "sso";
      startUrl: string;
      passwordAllowed: boolean;
      /**
       * The host sets an HttpOnly Lax cookie `knowhow_sso_<stateHash.slice(0,16)>=secret`, Max-Age 600, Path /api/accounts.
       * `stateHash` MUST be the lowercase hex SHA-256 of the `state` value that ends up in the callback URL: the host
       * derives the same cookie name from the callback's `state` to read the secret back.
       */
      browserBinding: { stateHash: string; secret: string };
    };

export type SsoCompleteFailure =
  | "invalid_or_expired_attempt"
  | "binding_mismatch"
  | "unauthenticated"
  | "domain_not_allowed"
  | "email_not_verified"
  | "idp_unavailable";

export type SsoCompleteResult =
  | { ok: true; resolution: "existing_identity"; tenantId: string; userId: string }
  // The host decides link-existing-user vs insert; the plugin never writes accounts.user.
  | { ok: true; resolution: "needs_resolution"; tenantId: string; email: string; issuer: string; subject: string }
  | { ok: false; reason: SsoCompleteFailure };

/**
 * Consumer 1: accounts login and invite flows.
 * MUST: the domain match is an exact single-`@` label match (`attacker@acme.com.evil.com` must not match `acme.com`);
 * every outbound IdP/JWKS URL passes `SsoPluginDeps.isAllowedHost`, with no redirects (`redirect: "manual"`) and a 1 MiB body cap;
 * a client secret is never logged or returned. `completeLogin` never returns a session.
 */
export interface SsoLoginPort {
  /** Creates the login attempt (state, nonce, PKCE) when SSO applies to the email's domain. `redirectUri` is host-supplied. */
  resolveLoginMethod(input: { email: string; redirectUri: string }): Promise<SsoLoginMethod>;
  completeLogin(input: { state: string; authorizationCode: string; redirectUri: string; browserBinding: string | null }): Promise<SsoCompleteResult>;
  /** Idempotent: the same (tenantId, issuer, subject, userId) twice is ok. A different user for an existing (tenantId, issuer, subject) is `ok: false`. */
  linkIdentity(input: { tenantId: string; userId: string; issuer: string; subject: string }): Promise<{ ok: true } | { ok: false; reason: "conflict" | "unavailable" }>;
  /** The IdP returned an error on callback: deletes the attempt. Best effort. */
  abandonLogin(input: { state: string; browserBinding: string | null }): Promise<{ ok: true } | { ok: false; reason: "unavailable" }>;
  /** Host failure: the request is refused (503 sso_unavailable), so an outage never lifts enforcement. */
  isSsoEnforced(tenantId: string): Promise<boolean>;
  /** An active config exists. Host failure: the request is refused (503 sso_unavailable). */
  isSsoConfigured(tenantId: string): Promise<boolean>;
  /** Host failure: the call is refused (503 sso_unavailable), so an outage never frees a claimed domain. */
  isDomainClaimedByOtherTenant(input: { tenantId: string; domain: string }): Promise<boolean>;
}

/** Consumer 2: accounts management-plane use cases. CASL is already checked by the host; the port has no role or session. */
export interface SsoAdminPort {
  configure(input: ConfigureSsoOidcInput): Promise<SsoConfigResult>;
  update(input: UpdateSsoOidcInput): Promise<SsoConfigResult>;
  getConfig(tenantId: string): Promise<{ ok: true; config: SsoOidcConfig | null } | { ok: false; reason: "unavailable" }>;
  disable(tenantId: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "unavailable"; detail?: string }>;
}

export interface ConfigureSsoOidcInput {
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
  /**
   * Optional name of the ID-token claim that lists the user's directory groups (1-64 chars of A-Z a-z 0-9 _ . : / -).
   * Only the directory port reads it. Omitted on `update` means cleared (update is a full replace). Additive: no API version bump.
   */
  groupsClaim?: string;
}

export interface UpdateSsoOidcInput extends ConfigureSsoOidcInput {
  ssoEnforced?: boolean;
}

/** Never carries the client secret. */
export interface SsoOidcConfig {
  id: string;
  tenantId: string;
  issuer: string;
  clientId: string;
  allowedEmailDomain: string;
  /** Absent when no groups claim is configured. */
  groupsClaim?: string;
  ssoEnforced: boolean;
  status: "active" | "disabled";
  hasBeenUsedSuccessfully: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SsoConfigResult =
  | { ok: true; config: SsoOidcConfig }
  | {
      ok: false;
      reason: "already_exists" | "not_found" | "discovery_failed" | "enforcement_not_allowed" | "domain_taken" | "invalid_domain" | "unavailable";
      detail?: string;
    };

/** What the plugin module hands the host. */
export interface SsoPlugin {
  login: SsoLoginPort;
  admin: SsoAdminPort;
  /** Optional (no API version bump): directory-to-group mapping. Absent means the fail-closed no-op default. */
  directory?: GroupDirectoryPort;
  /** Optional (no API version bump): audit event recording, export and retention. Absent means nothing is recorded. */
  audit?: AuditPlugin;
  purgeExpiredAttempts?(): Promise<void>;
}

/** What the host hands the plugin: composition-root injection into trusted in-process code, not a cross-module port. */
export interface SsoPluginDeps {
  /** The host's default pool, structurally typed. The plugin does BEGIN + `select set_config('app.tenant_id', $1, true)` itself. */
  db: { connect(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(): void }> };
  /** SSRF predicate, backed by `@knowhow/net-guards` and injected by the host. */
  isAllowedHost(url: URL): Promise<boolean>;
  /** Only keys starting `KNOWHOW_SSO_` (including `KNOWHOW_SSO_ENCRYPTION_KEY`). */
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  log: {
    info(msg: string, f?: Record<string, unknown>): void;
    warn(msg: string, f?: Record<string, unknown>): void;
    error(msg: string, f?: Record<string, unknown>): void;
  };
  /**
   * The host maps this to OTel. It never receives secrets. The host exposes it as `knowhow.sso.plugin.<name>` (a trailing `_total` is dropped);
   * `name` must match /^[a-z][a-z0-9_]{0,63}$/, and the host caps instruments (64), label keys (8), label value length (64) and series per counter (100).
   */
  counter(name: string, labels?: Record<string, string>): void;
}

/** The required named exports of a plugin module (the handshake). */
export interface SsoPluginModule {
  /** Literal type 1: a compile-time check in the plugin, a runtime check in the host. */
  pluginApiVersion: typeof SSO_PLUGIN_API_VERSION;
  manifest: { name: string; version: string };
  /** The plugin's schema `enterprise_sso`, as data with no filesystem paths. */
  migrations: readonly { name: string; sql: string }[];
  createSsoPlugin(deps: SsoPluginDeps): Promise<SsoPlugin>;
}

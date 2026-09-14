// packages/tier1-ports/src/sso-provider.ts — plain data + one port interface, zero logic,
// zero dependency on any other @knowhow/* package (Design principle 2).

/** Mirrors accounts/domain/oidc-config.ts's OidcConfig field-for-field, minus the client
 *  secret (never carried in any form here either — same structural R5 guarantee). */
export interface SsoOidcConfig {
  id: string;
  tenantId: string;
  issuer: string;
  clientId: string;
  allowedEmailDomain: string;
  ssoEnforced: boolean;
  status: "active" | "disabled";
  hasBeenUsedSuccessfully: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Mirrors ConfigureOidcInput minus actingRole (Design principle 3 — no authorization
 *  parameter crosses this port). clientSecret crosses as plaintext, same "encrypted by the
 *  callee before storage" contract spec-sso.md's NewOidcConfig already documents — safe here
 *  because it flows INTO the trusted in-process plugin, never back out (NFR Security). */
export interface ConfigureSsoOidcInput {
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
}

/** Mirrors UpdateOidcConfigInput. ssoEnforced stays optional — omitted leaves the stored
 *  value unchanged, identical contract to today's UpdateOidcConfigInput. */
export interface UpdateSsoOidcInput extends ConfigureSsoOidcInput {
  ssoEnforced?: boolean;
}

export type SsoConfigFailureReason =
  | "already_exists"          // ConfigureOidc-equivalent, R3
  | "not_found"                // UpdateOidcConfig-equivalent on a tenant with no config yet
  | "discovery_failed"         // R4
  | "enforcement_not_allowed"  // R11
  | "unavailable";             // plugin absent or broken — the fail-closed default (Design principle 6)

export type SsoConfigResult =
  | { ok: true; config: SsoOidcConfig }
  | { ok: false; reason: SsoConfigFailureReason; detail?: string };

export type SsoDisableResult =
  | { ok: true }
  | { ok: false; reason: "not_found" | "unavailable"; detail?: string };

export type SsoGetConfigResult =
  | { ok: true; config: SsoOidcConfig | null }  // null = "tenant has never configured OIDC" (R7's own "not an error" contract)
  | { ok: false; reason: "unavailable" };

export interface ResolveSsoLoginMethodInput {
  email: string;
}

/** The `sso` branch carries `tenantId` back (mirroring `CompleteSsoLoginResult`'s own shape) so
 *  `accounts/app`'s `ResolveLoginMethod` use case has a tenant to run the managed-mode per-tenant
 *  license gate against (ADR 0009 Gate 2 "managed" / PL5) BEFORE returning an `sso` answer — this
 *  port method's `input` carries only an email, so without this the caller has no tenant to gate
 *  on at all. `tenantId` is stripped back out by `ResolveLoginMethod` before this crosses back out
 *  over HTTP (`accounts/app`'s own `ResolveLoginMethodResult` keeps its original
 *  `{method:'password'}` / `{method:'sso', startUrl}` public shape unchanged — this widening is
 *  internal to the port only). */
export type ResolveSsoLoginMethodResult = { method: "password" } | { method: "sso"; startUrl: string; tenantId: string };

export interface CompleteSsoLoginInput {
  state: string;
  authorizationCode: string;
  redirectUri: string;
}

/** Unlike CompleteOidcLoginResult, a success never carries a minted session — session issuance
 *  stays exclusively accounts/-owned (spec-sso.md Design Principle 2; this spec doesn't
 *  introduce a second session-minting path). "existing_identity" is immediately actionable by
 *  the caller (look up the user, mint a session); "needs_provisioning" requires the caller to
 *  create the user FIRST and then call linkProvisionedUser (Design principle 4). */
export type CompleteSsoLoginResult =
  | { ok: true; resolution: "existing_identity"; tenantId: string; userId: string }
  | { ok: true; resolution: "needs_provisioning"; tenantId: string; email: string; subject: string }
  | { ok: false; reason: "invalid_or_expired_attempt" | "unauthenticated" | "domain_not_allowed" | "email_not_verified" | "idp_unavailable" };

export interface LinkProvisionedUserInput {
  tenantId: string;
  /** The accounts.user.id the caller just created — assigned by accounts/, never by the plugin. */
  userId: string;
  subject: string;
}

export type LinkProvisionedUserResult = { ok: true } | { ok: false; reason: "unavailable" };

/**
 * The extension port. Exactly one real implementation is ever loaded (knowhow-enterprise's),
 * satisfied structurally, same "one port, many pluggable adapters" shape as OidcClient/
 * OidcConfigRepository — here the "adapter" is an entire separately-versioned package rather
 * than a class in this repo. See NoOpSsoProvider (below) for the fail-closed default every
 * method must degrade to when no real adapter is loaded.
 */
export interface SsoProvider {
  /** R7-equivalent. The login page's single round trip — composes the protocol-internal
   *  "start login" step itself; callers never need a separate startLogin call. Never throws;
   *  never resolves to anything other than the two documented shapes (Design principle 5/6). */
  resolveLoginMethod(input: ResolveSsoLoginMethodInput): Promise<ResolveSsoLoginMethodResult>;

  /** R12-equivalent — Login's own password-path enforcement check. No actingRole (an internal
   *  capability check, not a CASL-gated read). MUST resolve to false, never throw, whenever SSO
   *  isn't configured, the plugin is absent, or the plugin call itself fails — this is the one
   *  method whose fail-closed behavior most directly protects every password-login user
   *  (Security review). */
  isSsoEnforced(tenantId: string): Promise<boolean>;

  /** R9/R10-equivalent. See CompleteSsoLoginResult's own doc comment for why a success is a
   *  decision, not a completed login. Contractually REQUIRED: before returning
   *  `{ok: true, resolution: 'needs_provisioning', ...}`, the implementer MUST perform the same
   *  EXACT single-`@`-label domain match the deleted in-repo `email-domain.ts`
   *  (`emailDomainMatches`) enforced against `SsoOidcConfig.allowedEmailDomain` — a suffix/
   *  `endsWith`/`LIKE` match is NOT sufficient and reopens the JIT-provisioning domain-spoofing
   *  case that helper's own tests were written to close (e.g. `attacker@acme.com.evil.com` must
   *  NOT match an `acme.com` allowlist). A mismatch resolves to `{ok: false, reason:
   *  'domain_not_allowed'}`, never a provisioning success. */
  completeLogin(input: CompleteSsoLoginInput): Promise<CompleteSsoLoginResult>;

  /** The second half of the JIT-provisioning handshake (Design principle 4) — called by
   *  accounts/app ONLY after it has itself inserted the accounts.user row following a
   *  "needs_provisioning" resolution above. */
  linkProvisionedUser(input: LinkProvisionedUserInput): Promise<LinkProvisionedUserResult>;

  /** R3/R4/R6-equivalent (ConfigureOidc). Contractually REQUIRED, not left to implementer
   *  discretion: before performing OIDC discovery/token/JWKS calls against `input.issuer`, the
   *  implementer MUST apply the same SSRF/host-validation defense the deleted in-repo
   *  `issuer-host-guard.ts` enforced on every outbound request this port's calls replace — host
   *  allowlisting, no-redirect policy, and discovery-endpoint/JWKS-uri origin re-checks. A
   *  `discovery_failed` result on an internal/link-local/loopback issuer is the expected outcome,
   *  not an optional hardening; this repo carries no guard of its own once the call crosses this
   *  port, so an implementation that skips it reopens the exact internal-network SSRF the
   *  deleted guard existed to close. */
  configure(input: ConfigureSsoOidcInput): Promise<SsoConfigResult>;

  /** R3/R4/R6/R11-equivalent (UpdateOidcConfig). Same mandatory SSRF/host-validation requirement
   *  as `configure` above applies to `input.issuer` here too. */
  update(input: UpdateSsoOidcInput): Promise<SsoConfigResult>;

  /** R5/R6-equivalent (GetOidcConfig). */
  getConfig(tenantId: string): Promise<SsoGetConfigResult>;

  /** R6/R13-equivalent (DisableOidc). */
  disable(tenantId: string): Promise<SsoDisableResult>;
}

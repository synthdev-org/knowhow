# SSO — Technical PRD

Status: decided, implemented (2026-08-11); amended 2026-12-16 (implemented; real-IdP gate not yet run — see
"Amendment (2026-12-16)") · Owner: Andy Beak · Last updated: 2026-12-16

This spec gives `accounts/` a pluggable authentication-method seam and, as its first and only
concrete consumer of that seam in v1, per-tenant OIDC single sign-on for human login. It
implements *within* boundaries other specs have already fixed — it does not re-decide them:

- `spec-accounts.md` fixes `accounts/` as the module owning human authentication and
  management-plane authorization, `Login`/`Session`/`accounts.user` as its existing shape, and
  Design Principle 1 ("management-plane authorization only; query-time access is untouched") —
  this spec does not touch `identity/`'s `Principal`/`accessLevel` model or any `mcp-server`/
  `wiki` code path.
- `spec-identity.md` fixes the pattern this spec mirrors — one resolution port, many pluggable
  credential adapters, each adding a new variant + resolver + one wiring line — but for *machine*
  callers. This spec applies the identical shape to *human* login, scoped inside `accounts/`
  rather than merged into `identity/`'s `IdentityResolver`, because `accounts.user`/
  `accounts.session` are `accounts/`-owned tables and routing human-session resolution through
  `identity/` would mean `identity/` reading another module's schema (architecture rule 11).
- `docs/adr/0004-rbac-library-casl.md` fixes CASL as the authorization library backing
  `accounts/`'s role checks; this spec adds one new CASL subject (`OidcConfig`) following the
  same pattern as every prior amendment (`ApiKey`, `WebhookContainer`, `ConnectorHealth`, ...).
- the former roadmap (removed 2026-10-17)'s "OAuth/SSO for human login" row (deferred in `spec-accounts.md` Non-goals,
  "mirrors `spec-identity.md`'s own OAuth deferral") is the item this spec promotes out of the
  backlog and into a concrete design.

## Problem

Today, `accounts/`'s `Login` use case hardcodes one authentication method: email + password.
There is no seam for a second method the way `identity/` has one for machine credentials
(`api_key | wiki_request | webhook_token`, with `oauth` designed-for). Two consequences:

1. **Enterprise buyers cannot connect their own identity provider.** A B2B security review
   commonly asks "does this product support SSO," and for a company whose IT policy mandates
   centralized identity (deprovisioning on termination, MFA enforced at the IdP, no
   password-reuse risk), a password-only product is a disqualifier regardless of how good the
   product otherwise is. This is a real, recurring blocker to closing larger tenants, not a
   speculative nice-to-have (confirmed driver for this spec).
2. **Adding SSO today would mean rewriting `Login` in place**, the same "two parallel systems
   or a risky rewrite" problem `spec-identity.md`'s Problem section named for machine
   credentials — except here there's no existing seam to extend, so the first SSO
   implementation would have to *create* the extension point and *use* it in the same change,
   with no working password-only baseline to fall back on if something in the new path breaks.

This spec fixes both: a real `AuthenticationMethod` seam (so a second, third method is a new
adapter, not a rewrite) built and proven correct by immediately shipping OIDC as v1's SSO
protocol against it.

## Position and dependencies

No new module. This capability lives entirely inside `accounts/` — human authentication is
already exclusively `accounts/`'s concern (`spec-accounts.md` Design Principle 1), and nothing
outside `accounts/` needs to consume it (same "depended on by nothing else" positioning
`spec-accounts.md` already has). `accounts/` gains one new external dependency of its own: an
HTTP client capable of OIDC discovery/token-exchange/JWKS-fetch calls — infrastructure, wired at
the composition root behind a domain-owned port (`OidcClient`, below), never called directly
from `accounts/domain` (architecture rule 2).

```
accounts/
  domain/
    authentication-method.ts   NEW — AuthCredential union, AuthenticationMethod port,
                                AuthOutcome; PasswordAuthenticationMethod (wraps existing
                                verify logic, unchanged behavior) and OidcAuthenticationMethod
                                (JIT-provisioning decision, calls out to OidcClient)
    oidc-client.ts              NEW — OidcClient driven port (discovery, PKCE/state helpers,
                                code exchange, ID-token verification against cached JWKS)
    oidc-config.ts               NEW — OidcConfig value object (issuer, clientId, allowed
                                email domain, ssoEnforced, status) — client secret NEVER
                                appears on this type; see "Client secret handling"
    oidc-identity.ts             NEW — OidcIdentity value object (tenant_id, user_id, subject)
    user.ts                      AMENDED — passwordHash: string | null (was string)
  app/
    login.ts                     UNCHANGED public shape; internally delegates to
                                PasswordAuthenticationMethod then the shared mintSession helper
    complete-oidc-login.ts       NEW — the SSO-callback use case (exchange code -> resolve or
                                JIT-provision user -> mintSession)
    start-oidc-login.ts          NEW — resolves email domain -> tenant's OidcConfig -> builds
                                the IdP authorize URL (PKCE + state)
    resolve-login-method.ts      NEW — "email-first" lookup: given an email, returns
                                { method: 'password' } or { method: 'sso', startUrl }
    configure-oidc.ts,
    update-oidc-config.ts,
    disable-oidc.ts              NEW — admin-gated CRUD over accounts.oidc_config (mirrors
                                CreateWebhookContainer/UpdateWebhookContainer/
                                DisableWebhookContainer's shape exactly)
    session-issuer.ts (internal helper, not a use case) — mintSession(user): {token, session},
                                factored out of Login/AcceptInvitation's duplicated token-mint
                                logic so every AuthenticationMethod terminates in one path
  adapters/
    postgres/                    oidc_config / oidc_identity repositories — same schema-owning
                                rules as every other accounts/ table
    crypto/                      OidcClientSecretCipher (AES-256-GCM) — see "Client secret
                                handling"
    http/                        OidcClient implementation (fetch-based: discovery doc, token
                                endpoint, JWKS); new routes — see "HTTP transport additions"
```

## Design principles

1. **The seam is `AuthenticationMethod`; `Login`'s public contract does not change.** Mirrors
   `spec-identity.md` Design Principle 1 exactly ("one port, many credential adapters — this is
   the extensibility axis"), scoped to `accounts/`. Adding a third method later (e.g. SAML) is
   one new `AuthCredential` variant + one new `AuthenticationMethod` implementation + one
   composition-root wiring line — no change to `PasswordAuthenticationMethod`,
   `OidcAuthenticationMethod`, or any existing route.
2. **Every method terminates in the same session.** SSO does not introduce a second session
   format. `mintSession` — the one path that creates an `accounts.session` row — is shared by
   every `AuthenticationMethod`, unchanged from today's opaque-bearer-token, hashed-at-rest
   design (`spec-accounts.md` Design Principle 4). No JWTs are introduced into knowhow's own
   session model; an IdP's ID token is verified once at callback time and then discarded — this
   mirrors `spec-identity.md`'s own Non-goal ("Session management / token issuance formats...
   richer session machinery arrives, if at all, with the OAuth adapter" — it does not arrive
   here either).
3. **A tenant, not a user, owns its OIDC configuration; v1 is one active config per tenant.**
   Enterprise SSO means "we connect our own IdP" (bring-your-own-IdP, confirmed in scoping) —
   `accounts.oidc_config` is keyed `UNIQUE(tenant_id)`. A tenant with no config simply never sees
   an SSO option; nothing here is opt-out at the individual-user level.
4. **JIT provisioning is gated by a verified, admin-configured domain — never a bare claim.**
   Trusting an IdP's `email` claim alone to create an `accounts.user` row would let anyone whose
   IdP happens to assert a matching-looking email join a tenant. Two independent checks gate
   auto-provisioning: the IdP's own `email_verified` claim must be `true`, and the email's domain
   must match `oidc_config.allowed_email_domain` (admin-configured, not inferred). Both are
   requirements, not NFR color — see Requirements.
5. **Enabling SSO is additive by default; enforcement is a deliberate, guarded, separate step.**
   Configuring OIDC never silently disables password login (confirmed in scoping: admin-
   controlled toggle, not automatic). Flipping `sso_enforced` is gated by its own safety
   invariant — see Requirement R11 — the same "don't let an admin action strand the tenant"
   discipline `spec-accounts.md`'s `LastAdminError` already establishes for role changes.
6. **The client secret is the one deliberate exception to "always hash, never store
   recoverable."** Every other credential in this system (`identity.api_key`, `accounts.session`,
   `accounts.password_reset`, ...) is one-way hashed because the system only ever needs to
   *compare* a presented value, never reproduce it. An OIDC client secret is different: it must
   be replayed verbatim to the IdP's token endpoint on every code exchange, so it must be
   symmetrically **encrypted**, not hashed. This is called out explicitly, once, rather than
   left looking like an inconsistency — see "Client secret handling."

## Domain model

```typescript
// accounts/domain/authentication-method.ts — plain data + port only (architecture rule 4).

type AuthMethodKind = 'password' | 'oidc'

type AuthCredential =
  | { kind: 'password'; email: string; password: string }
  | {
      kind: 'oidc'
      tenantId: string        // resolved by StartOidcLogin before the redirect; carried
                                // through state, never re-derived from caller input at callback
      authorizationCode: string
      redirectUri: string      // must exactly match what was sent to the IdP (open-redirect guard)
      pkceVerifier: string
    }

type AuthOutcome =
  | { ok: true; user: User }
  | { ok: false; reason: 'unauthenticated' }              // password: unknown/suspended/wrong password
  | { ok: false; reason: 'sso_required' }                  // password path, tenant has sso_enforced=true
  | { ok: false; reason: 'domain_not_allowed' }             // oidc path, JIT gate failed
  | { ok: false; reason: 'email_not_verified' }             // oidc path, JIT gate failed
  | { ok: false; reason: 'idp_unavailable' }                // oidc path, discovery/token/JWKS call failed

// The seam. Each kind has exactly one implementation; accounts/app dispatches by
// credential.kind (a small, closed switch — new kinds are additive, per Design Principle 1).
interface AuthenticationMethod<K extends AuthMethodKind> {
  readonly kind: K
  authenticate(credential: Extract<AuthCredential, { kind: K }>): Promise<AuthOutcome>
}
```

```typescript
// accounts/domain/oidc-config.ts — plain data only.

interface OidcConfig {
  id: string
  tenantId: string
  issuer: string                 // OIDC issuer URL; discovery doc at {issuer}/.well-known/openid-configuration
  clientId: string
  allowedEmailDomain: string      // e.g. "acme.com" — JIT-provisioning gate (Design Principle 4)
  ssoEnforced: boolean            // Requirement R11's guarded toggle
  status: 'active' | 'disabled'
  hasBeenUsedSuccessfully: boolean  // set true on the first successful CompleteOidcLogin;
                                     // R11's precondition for enabling ssoEnforced
  createdAt: string
  updatedAt: string
}

// Client secret NEVER appears on OidcConfig — see "Client secret handling." Write-only inputs
// carry it separately (ConfigureOidcInput.clientSecret: string), exactly like WebhookTokenIssuer
// returning a raw token once and never again.
interface NewOidcConfig {
  tenantId: string
  issuer: string
  clientId: string
  clientSecret: string           // plaintext in, encrypted by the adapter before storage
  allowedEmailDomain: string
}
```

```typescript
// accounts/domain/oidc-identity.ts — plain data only.

/** Links an accounts.user to the IdP-asserted subject that authenticates it. */
interface OidcIdentity {
  id: string
  tenantId: string
  userId: string
  subject: string    // the IdP's `sub` claim
  createdAt: string
}
```

```typescript
// accounts/domain/oidc-client.ts — driven port (accounts/app calls out); one adapter
// (adapters/http, fetch-based). Architecture rule 3: domain owns the interface.

interface AuthorizeUrlInput {
  issuer: string
  clientId: string
  redirectUri: string
  state: string
  pkceChallenge: string
}

interface TokenExchangeInput {
  issuer: string
  clientId: string
  clientSecret: string          // decrypted by the caller just before this call, never persisted
                                  // in that form (Client secret handling)
  authorizationCode: string
  redirectUri: string
  pkceVerifier: string
}

interface VerifiedIdToken {
  subject: string                // `sub`
  email: string
  emailVerified: boolean
}

type TokenExchangeResult =
  | { ok: true; idToken: VerifiedIdToken }
  | { ok: false; reason: 'idp_unavailable' | 'invalid_grant' | 'invalid_client' | 'invalid_signature' | 'nonce_mismatch' }

interface OidcClient {
  buildAuthorizeUrl(input: AuthorizeUrlInput): string
  /** Exchanges the code, then verifies the returned ID token's signature against the issuer's
   * cached JWKS before returning claims — never returns an unverified claim set. */
  exchangeCode(input: TokenExchangeInput): Promise<TokenExchangeResult>
}
```

**Naming/DTO conventions** follow `spec-accounts.md`'s established split (`tenantID` on bare
positional params, `tenantId` on named DTO fields) and architecture rule 10 (only plain data
crosses every port above — no HTTP types, no `Request`/`Response` objects, nothing that wouldn't
survive JSON-serialization).

## Requirements

Atomic, individually testable. Each maps to a phase in "Phases / Units" below.

**R1 (Unit 1).** `Login.execute({email, password})` produces byte-identical `LoginResult`
outcomes to today's implementation for every existing scenario (unknown email, suspended user,
wrong password, success) — internally delegating to `PasswordAuthenticationMethod` and the
shared `mintSession` helper, but with zero observable behavior change. *Acceptance:* the full
existing `Login`/`AcceptInvitation` test suite passes unmodified against the refactored code.

**R2 (Unit 1).** `AcceptInvitation` and `Login` share one `mintSession` implementation (today
they duplicate token generation + hashing + `sessionStore.insert`). *Acceptance:* a unit test
proves both call sites produce sessions via the same function reference/module, not two copies
of the same logic.

**R3 (Unit 2).** A tenant admin can create exactly one active OIDC configuration for their
tenant (`ConfigureOidc`): issuer, client ID, client secret, allowed email domain. A second
`ConfigureOidc` call for a tenant that already has an active config is rejected with a typed
error (update the existing one instead). *Acceptance:* `ConfigureOidc` succeeds once, a second
call for the same tenant fails typed, `UpdateOidcConfig` succeeds any number of times.

**R4 (Unit 2).** `ConfigureOidc`/`UpdateOidcConfig` validate the issuer by fetching its
`/.well-known/openid-configuration` discovery document before saving — an unreachable or
malformed issuer is rejected with a typed error, never silently saved. *Acceptance:* a faked
`OidcClient` returning a discovery failure causes `ConfigureOidc` to reject without writing a
row.

**R5 (Unit 2).** The client secret is never returned by any read path (`GetOidcConfig`,
`ListOidcConfig`-if-it-exists) — same "shown once, unrecoverable" contract as
`ApiKeyIssuer`/`WebhookTokenIssuer`. *Acceptance:* a unit test asserts the DTO type returned by
every read use case has no field capable of holding the secret.

**R6 (Unit 2).** All four OIDC-config use cases (`ConfigureOidc`, `UpdateOidcConfig`,
`DisableOidc`, and the read) are gated by a new CASL subject: `manage OidcConfig` admin-only,
`read OidcConfig` any active member — same visibility-tier split as `TenantSettings`/
`ConnectorHealth`. *Acceptance:* a `member`-role actor is rejected (`Forbidden`) on all three
mutations and permitted on the read.

**R7 (Unit 3).** Given an email whose domain matches a tenant's active, non-disabled
`OidcConfig`, `ResolveLoginMethod(email)` returns `{method: 'sso', startUrl}`; any other email
returns `{method: 'password'}`. The `sso` answer also carries `passwordAllowed`, `true` only while
the config's `ssoEnforced` is `false`. It only drives what the login page offers; `Login` (R12)
remains the authority. *Acceptance:* covers domain match / no config / disabled config
/ no domain match, each asserted independently.

**R8 (Unit 3).** `StartOidcLogin` builds an authorize URL containing a fresh PKCE challenge
(RFC 7636 S256: `code_verifier` is 43–128 characters drawn from the unreserved URL-safe charset,
generated by a CSPRNG) and a fresh `state` value (CSPRNG-sourced, ≥128 bits of entropy,
base64url-encoded), and persists the verifier/state pair server-side (short-lived, single-use)
keyed for later lookup at callback time — never trusting a client-supplied verifier. *Acceptance:*
two consecutive calls produce different `state`/challenge pairs; generated `state` and
`code_verifier` values meet their stated length/entropy bounds; a callback presenting an
unrecognized or already-consumed `state` is rejected.

**R9 (Unit 3).** `CompleteOidcLogin` exchanges the authorization code, verifies the ID token's
signature against the issuer's JWKS, and only then reads its claims. A token that fails
signature verification, or a code-exchange call that fails for any reason, is rejected — the
outcome is never partially trusted. *Acceptance:* faked `OidcClient` returning
`invalid_signature`/`idp_unavailable`/`invalid_grant` each produce the corresponding `AuthOutcome`
and mint no session.

**R10 (Unit 3, JIT provisioning).** On a valid ID token whose `sub` has no matching
`OidcIdentity`: if `emailVerified` is `false` → `email_not_verified`; else if the email's domain
does not match the tenant's `allowedEmailDomain` → `domain_not_allowed`; else create the
`accounts.user` row (role `member`, `passwordHash: null`) and the linking `OidcIdentity` row,
then mint a session. A `sub` that already has a matching `OidcIdentity` never re-provisions —
it authenticates the existing user directly. *Acceptance:* four scenarios, each independently
asserted: JIT-created-and-authenticated, existing-identity-authenticated,
domain-mismatch-rejected, unverified-email-rejected.

**R11 (Unit 3, the enforcement guard).** `UpdateOidcConfig` rejects an attempt to set
`ssoEnforced: true` unless `hasBeenUsedSuccessfully` is already `true` for that tenant's config
— i.e., at least one real SSO login has already succeeded. `hasBeenUsedSuccessfully` flips to
`true` as a side effect of `CompleteOidcLogin`'s first success. *Acceptance:* enabling
enforcement before any successful SSO login is rejected typed; after one successful
`CompleteOidcLogin`, the same call succeeds.

**R12 (Unit 3).** `Login.execute` (the password path) rejects with `{ok:false, reason:
'sso_required'}` — a distinct outcome from `unauthenticated` — when the resolved user's tenant
has an active `OidcConfig` with `ssoEnforced: true`. This check runs *after* password
verification would otherwise have started (same timing-equalization discipline `Login` already
applies, so a probe cannot distinguish "SSO-enforced tenant" from "wrong password" by response
latency). *Acceptance:* a correct password for an SSO-enforced tenant's user still returns
`sso_required`, not a successful login; timing is asserted equalized against the existing
`unauthenticated` path within the same tolerance the current dummy-verify test already uses.

Accepting an invitation mints a password session, so the same rule refuses it (403
`sso_required`); the invitation stays pending for the first SSO sign-in.

**R13 (Unit 3).** `DisableOidc` (or setting `status: 'disabled'`) immediately makes
`ResolveLoginMethod` stop routing that tenant's emails to SSO and makes `Login`'s password path
stop honoring `ssoEnforced` for that tenant (password login resumes working for every user,
including any JIT-provisioned SSO-only user — see R14). *Acceptance:* disabling a config with
`ssoEnforced: true` set restores password-login reachability for a user who has never had a
password.

**R14 (Unit 3, the password-null edge case).** A JIT-provisioned user (`passwordHash: null`)
who attempts password login always gets `{ok:false, reason:'unauthenticated'}` — never a crash,
never a distinguishable-from-normal-failure response — whether or not their tenant's SSO is
currently enforced or disabled. Recovery path: an admin uses the existing password-reset flow
(`RequestPasswordReset`/`ResetPassword`, unchanged) to give that user a password, e.g. after
disabling SSO. *Acceptance:* a unit test asserts `PasswordAuthenticationMethod` treats
`passwordHash === null` as an immediate `unauthenticated` (paying the same dummy-verify cost as
every other rejection branch, per the existing timing discipline) rather than calling
`PasswordHasher.verify(password, null)`.

## Client secret handling

The one deliberate exception to this codebase's "always hash, never store recoverable" rule
(Design Principle 6). `accounts.oidc_config.client_secret_ciphertext` holds AES-256-GCM
ciphertext (random 96-bit nonce per encryption, stored alongside the ciphertext; GCM's
authentication tag rejects tampering) under a single symmetric key supplied at the composition
root (`ACCOUNTS_OIDC_ENCRYPTION_KEY`), decrypted only in the narrow window between reading the
row and calling `OidcClient.exchangeCode` — never logged, never included in any DTO that crosses
`accounts/`'s own barrel. Key rotation is **not** designed in this spec (an ops runbook item, the
same deferral `spec-identity.md` already made for its own credential rotation — see Open
questions).

## Non-functional requirements

**Performance**
- `ResolveLoginMethod` (R7) is a single indexed lookup and must respond within 300ms p95 — it sits
  on the login page's critical path before any password field even renders.
- `CompleteOidcLogin`'s callback path (code exchange + JWKS verify + JIT-provisioning write) must
  complete within 3s p95 under normal IdP latency — bounded by, not equal to, the 5s external-call
  timeout below; a callback consistently near that ceiling is itself worth investigating, not just
  tolerated.
- `ConfigureOidc`/`UpdateOidcConfig`'s own write path, excluding the discovery-document round
  trip (inherently third-party-latency-bound, not something this spec can budget), completes
  within 500ms p95.

**Scale**
- `oidc_config` is `UNIQUE(tenant_id)` (R3), so normal use is one small key set per active-SSO
  tenant. The IdP picks the `jwks_uri`, though, so the JWKS cache is capped at 256 entries
  (oldest dropped first): a tenant's IdP cannot grow it without bound.
- Concurrent in-flight login attempts are bounded the same way any other login traffic already
  is: by the rate limiters below, not by a separate SSO-specific ceiling — this spec introduces
  no new capacity dimension the existing login path doesn't already have.
- No expected-tenant/login-volume target is set here beyond that — this reuses `spec-accounts.md`'s
  existing login-path capacity assumptions verbatim rather than introducing a new one for SSO
  specifically, since the callback path replaces (not adds to) one `Login` call per successful
  authentication.

**Security**
- PKCE (S256) and `state` are mandatory on every OIDC flow, never optional (R8).
- The redirect URI is exact-match validated against a value fixed at composition-root config
  (`ACCOUNTS_OIDC_REDIRECT_BASE_URL` + the fixed `/api/accounts/sso/callback` path) — never
  caller-supplied, closing the open-redirect/IdP-mixup class of attack.
- JWKS is fetched from the issuer's discovery document and cached per-issuer with a TTL; a
  signature that doesn't verify against the cached key set triggers exactly one refetch (key
  rotation on the IdP's side) before failing — never an unbounded retry loop.
- `email_verified` and domain-match are both required for JIT provisioning (R10); neither alone
  is sufficient (Design Principle 4).
- Existing per-IP/per-email rate limiters (`AuthRateLimiters`, `auth-handlers.ts`) extend to the
  new `sso/start`/`sso/callback`/`login-method` routes, reusing the exact existing bucket
  configs unchanged: `AUTH_IP_LIMIT` (capacity 10, refill 0.2/s — one token per 5s) and
  `AUTH_EMAIL_LIMIT` (capacity 5, refill 1/60 per s — one token per minute), both from
  `rate-limiter.ts`, same as `/login`/`/register` today.
- Client secret: see "Client secret handling" above.

**Reliability**
- Every call to the external IdP (discovery, token exchange, JWKS fetch) carries a bounded
  timeout (5s) and maps failure to the typed `idp_unavailable` outcome — never an unhandled
  hang, never a raw 500 (architecture rule 12, "port calls must be handled like remote calls").
- No automatic retry of a consumed authorization code (single-use by the OIDC spec itself;
  retrying would only ever fail `invalid_grant`). Discovery-document/JWKS fetches may be
  retried/cached per normal HTTP-client practice.
- `CompleteOidcLogin`'s JIT-provisioning write (`accounts.user` + `OidcIdentity` insert) is one
  Postgres transaction, so a partial provision (user row without its identity link) cannot occur.

**Observability**
- New counters: `knowhow.accounts.sso.login.failures` (labeled by `reason`, mirroring the
  existing `knowhow.accounts.login.failures` shape) and
  `knowhow.accounts.sso.jit_provisioned` (incremented once per new user created via R10).
  `login.failures` also carries `invalid_client` (token endpoint 401, or 400 naming it), `secret_unreadable` (stored
  secret does not decrypt) and `idp_error` (the IdP redirected back with `error`,
  counted once, and only for the browser's own pending attempt).
  `knowhow.accounts.sso.enforcement_disabled{cause}` counts enforcement turned off:
  `requested`, `config_changed` (needs a retest) or `disabled`.
- `knowhow.accounts.sso.login.successes` counts every completed SSO sign-in, so
  `login.failures` has a denominator.
- `knowhow.accounts.sso.callback.errors` counts callbacks that failed on our side (database,
  provisioning or session failure). A secret that does not decrypt counts here and as
  `login.failures{reason=secret_unreadable}`.
- `knowhow.accounts.sso.token_exchange.failures{cause}` says why an exchange failed:
  `host_not_allowed` (also an issuer or token host name that does not resolve), `token_unreachable`
  (network or timeout), `token_http_status`,
  `token_bad_response`, `jwks_unavailable`, `claim_invalid` (`exp`, `nbf`, `aud`, `iss`, `sub`),
  `alg_not_allowed` or `signature`. `login.failures` keeps `idp_unavailable` and
  `invalid_signature`. Discovery failures, `invalid_client`, `invalid_grant` and `nonce_mismatch`
  are counted elsewhere and not here. Each counted failure also logs a warning with `issuer`
  and `cause`.
- Structured `console.info` on every OIDC-config mutation (who — resolved admin `userId`, never
  caller-claimed — configured/updated/disabled which tenant's SSO), matching this module's
  existing `console.info("accounts: ...")` convention — an admin-audit trail for a
  security-sensitive setting, not just a debug log.
- **Alerting** (deployment-configured, not code — same posture `spec-webhook-connector.md` and
  `spec-connector-health.md` already established for this repo's operational thresholds):
  operators are expected to alert on a sustained rise in
  `knowhow.accounts.sso.login.failures{reason=idp_unavailable}` (an IdP-side outage a tenant
  admin can't self-diagnose from the login page) and on
  `knowhow.accounts.sso.login.failures{reason=domain_not_allowed|email_not_verified}` trending
  upward for a single tenant (a likely misconfigured `allowed_email_domain` or an IdP not
  asserting `email_verified` — both admin-actionable via the existing Admin settings panel,
  see "UX & Design").

**Privacy/compliance**
- The IdP asserts three new pieces of personal data into this system: `subject`
  (`oidc_identity.subject`), `email`, and `email_verified` — the same category of personal data
  `accounts.user.email` already is. This introduces no new retention/erasure mechanism and claims
  no exception from whatever policy already governs `accounts.user`: there is none today —
  `RemoveMember` suspends (`spec-accounts.md`'s `status: 'active'|'suspended'`), it does not
  hard-delete `accounts.user` or any linked row, and this spec doesn't change that posture. This
  mirrors `spec-webhook-connector.md`'s equivalent finding for connector-ingested content ("no
  connector-specific retention or deletion mechanism ... claims no exception from that policy").
- `accounts.oidc_identity.user_id` gets an explicit `ON DELETE CASCADE` (see schema below) so the
  identity-link row cannot outlive its user record if that no-hard-delete posture ever changes,
  even though no code path deletes `accounts.user` today.
- No data-residency claim is made or needed beyond what `spec-tenancy.md` already establishes —
  OIDC identity data lives in `accounts.oidc_identity`/`accounts.oidc_config`, same Postgres
  instance and same RLS boundary as every other `accounts.*` table; it never leaves that boundary.

**Rollout & release safety**
- Fully additive: no existing column is dropped; `accounts.user.password_hash` moves from
  `NOT NULL` to nullable, which is backward-compatible for every existing row (all hold a real
  hash already). No existing route's request/response shape changes.
- Gated by a deployment-level switch. SSO is off until one of `ACCOUNTS_SSO_ENABLED`,
  `ACCOUNTS_OIDC_ENCRYPTION_KEY` or `ACCOUNTS_OIDC_REDIRECT_BASE_URL` is set;
  `ACCOUNTS_SSO_ENABLED=false` keeps it off regardless. When off, the new
  routes 404 and the OIDC-config use cases are not wired at the composition root at all, letting
  a self-hosted operator opt out entirely without a code change.
- Existing management-plane E2E (`spec-accounts.md`'s registration → invite → accept → login →
  `403` flow) must pass completely unmodified — R1's acceptance criterion is exactly this.

## UX & Design

Consumer: `packages/admin` (existing Vite/React SPA, `docs/adr/0005`), reusing the KnowHow
design system (`_synthesisui/ds/knowhow/v3/GUIDE.md`) per this repo's CLAUDE.md mandate — no new
component primitives are needed; every screen below is composed from existing `ds-*` components.

**Login page (email-first, domain-routed — per scoping decision).**
1. *Primary flow:* user types email → "Continue" (`ds-button`) → client calls
   `GET /api/accounts/login-method?email=...` (R7) → if `{method:'password'}`, the password
   field reveals in place (progressive disclosure, one extra round trip, familiar pattern from
   Slack/Notion/GitHub SSO) → normal password submit, unchanged from today.
2. *SSO flow:* if `{method:'sso', startUrl, passwordAllowed:false}` (SSO required), show a brief
   "Redirecting to your organization's sign-in..." transient state (`ds-skeleton` or a spinner within
   the existing form card), then `window.location = startUrl`. No password option is offered.
   If `passwordAllowed` is `true`, do not redirect: show two buttons, "Continue with single sign-on"
   (primary, focused, then the redirect above) and "Use password instead" (reveals the password
   field), plus a quieter "Use a different email" that returns to the email step, and on the password field
   a "Use single sign-on instead" that returns to the choice. The password step always offers
   "Use a different email". If the SSO offer is gone by the time it is
   chosen, the password field appears with the `idp_unavailable` alert. So a wrong client secret or a broken provider cannot keep a password holder out, and no
   timer races the user.
3. *Error states:*
   - IdP unreachable/misconfigured at callback (`idp_unavailable`): a distinct `ds-alert`
     (tone: `danger`) reading "Your organization's sign-in service is unavailable — try again,
     or contact your workspace admin," never the generic invalid-credentials copy — this is an
     infrastructure problem, not a wrong-password problem, and telling them apart is the whole
     point of a JIT-provisioning-adjacent error taxonomy.
   - `domain_not_allowed` / `email_not_verified`: "This sign-in service isn't set up for your
     email address — contact your workspace admin," never a raw claim dump.
   - `sso_required` on the password path (R12, defense-in-depth against a client that skips
     step 1): same "redirecting..." UX as a fresh SSO attempt, not an error at all — the user
     just gets routed to where they should have started. Only when the re-check answers
     `passwordAllowed:false`; otherwise a 401 is an ordinary wrong password.
   - *Offline / slow network / client-side request failure:* distinct from `idp_unavailable`
     above, which is a server-observed IdP failure surfaced at callback time — this is the
     client's own call to `GET /api/accounts/login-method` or `POST /api/accounts/sso/start`
     failing before the flow even starts (no connectivity, DNS failure, request timeout). Same
     `ds-alert` (tone: `danger`) treatment, copy "Couldn't reach the server — check your
     connection and try again," with a manual retry action — no auto-retry loop, matching this
     SPA's existing zero-polling precedent (`spec-connector-health.md`).
4. *Empty/first-use:* no different from today — a tenant with no `OidcConfig` never sees
   anything SSO-related; `ResolveLoginMethod` always returns `{method:'password'}` for it.
5. *Performance as UX:* the "Continue" round trip to `/login-method` targets the same
   perceived-performance bar the existing login form already meets, within the 300ms p95 budget
   set in "Non-functional requirements"; if a response takes longer than 400ms, `ds-button`
   enters its existing loading state (spinner replacing the label) rather than leaving the button
   static with no feedback.
6. *Accessibility (WCAG 2.1 AA, stated as a requirement, not inherited by claim):* both flows are
   completable keyboard-only, with no mouse-only interaction; focus moves programmatically to the
   newly revealed password field when the progressive-disclosure step fires, and to the `ds-alert`
   region when an error/redirect state renders; the "Redirecting to your organization's sign-in…"
   transient state is announced via `aria-live="polite"` so a screen-reader user isn't left
   silently waiting; color contrast and semantic structure follow `ds-field`/`ds-input`/
   `ds-button`/`ds-alert`'s existing tokens unchanged — this spec introduces no new custom markup
   that would need separate a11y verification.
7. *Responsive/multi-device:* the login form's existing single-column layout needs no structural
   change below the 768px breakpoint `spec-connector-health.md` establishes as this design
   system's concrete mobile/tablet cutoff (the KnowHow `GUIDE.md` defines no breakpoint token of
   its own) — no new fixed-width element is introduced by either the progressive-disclosure
   reveal or the SSO redirect state, and "Continue"/`ds-button` targets meet that same spec's
   44×44px minimum touch-target size.

**Admin settings — new "Single Sign-On" panel (admin-only, gated by `manage OidcConfig`).**
- *Initial load:* the panel shows `ds-skeleton` placeholders while fetching the tenant's existing
  `OidcConfig` (matching `ConflictsPanel`'s existing loading pattern, per
  `spec-connector-health.md`), replaced by the real form (or the empty "no SSO configured yet"
  state) within the 500ms p95 write-path budget's read equivalent; a load failure gets the same
  `ds-alert` (tone: `danger`) + manual "Retry" `ds-button` treatment as every other admin-panel
  load failure — no auto-retry/polling.
- A form (`ds-field` + `ds-input`) for issuer URL, client ID, client secret (masked input,
  write-only — once saved, the field always redisplays empty/placeholder, never the value,
  mirroring the API-key "shown once" pattern), and allowed email domain.
- A "Test connection" action that calls `ConfigureOidc`/`UpdateOidcConfig` (R4's discovery-doc
  validation IS the test — no separate dry-run endpoint needed) and surfaces its typed failure
  inline. While the call is in flight, the button shows its `ds-button` loading state and
  disables (no double-submit); on success, a `ds-toast` confirms the save (e.g. "SSO
  configuration saved") — matching `ConflictsPanel`'s existing dismiss/revert `ds-toast` pattern
  — and the panel's `ds-badge`/switch state (below) refreshes in place.
- A "Require SSO for this tenant" `ds-switch`, disabled (with a `ds-tooltip` explaining why)
  until `hasBeenUsedSuccessfully` is `true` (R11) — the UI surfaces the same guard the backend
  enforces, so an admin sees *why* the toggle is inert rather than discovering it via a failed
  API call.
- A `ds-badge` (tone: `success`/`neutral`) reflecting `status`/`hasBeenUsedSuccessfully` at a
  glance, consistent with how `packages/admin`'s existing Connectors screen surfaces health
  state (`spec-connector-health.md`).
- *Permission-denied:* a `member` who navigates directly to the SSO settings URL gets the same
  403-driven permission-denied treatment `spec-connector-health.md` already established for this
  SPA's other admin-only screens — the nav never renders a link to the panel for that role (a UX
  convenience), and the panel itself never renders its mutating controls for a non-admin session;
  R6's server-side CASL gate is the actual enforcement boundary, this is defense-in-depth, not a
  new pattern.
- *Responsive:* the form stacks to one column below the 768px breakpoint (same cutoff as the
  login page, above), matching every other `packages/admin` form's existing behavior — no new
  layout mechanism introduced.

## Stakeholders & sign-off

Owner: Andy Beak (product + engineering, solo on this repo). Sign-off: Andy Beak. No separate
design/QA/legal function exists on this project today; the "acceptance criteria" stated per
requirement above are the checkable definition of done, verified via the automated test suite
(Testing / Key Scenarios below) rather than a manual sign-off step.

## Phases / Units

**Unit 1 — Pluggable authentication-method seam (refactor, no behavior change).**
Introduces `AuthenticationMethod`, `PasswordAuthenticationMethod`, and the shared `mintSession`
helper; refactors `Login`/`AcceptInvitation` onto it. Requirements: R1, R2. Risk: low — pure
refactor, fully characterized by the existing test suite (R1's acceptance criterion is that
suite passing unmodified). No dependency on any other unit. Ships first so the seam is proven
correct before anything OIDC-specific is layered on it.

**Unit 2 — Per-tenant OIDC configuration (management plane only, no login flow yet).**
`accounts.oidc_config` schema, `ConfigureOidc`/`UpdateOidcConfig`/`DisableOidc`/read use cases,
the `OidcConfig` CASL subject, the client-secret encryption adapter, the admin UI panel.
Requirements: R3–R6. Risk: medium — new schema, new external HTTP dependency at config-save
time (discovery-doc validation), but no change to the login path itself (an admin can configure
OIDC and nothing observable happens to end users yet). Depends on Unit 1 only in the sense that
it lands in the same module after it; no functional dependency.

**Unit 3 — OIDC login flow (the SSO feature itself).**
`accounts.oidc_identity` schema, `OidcAuthenticationMethod`, `OidcClient` adapter (discovery,
PKCE, code exchange, JWKS verification), `StartOidcLogin`/`CompleteOidcLogin`/
`ResolveLoginMethod` use cases, the email-first login-page UX, R12's password-path enforcement
check, R11's guard. Requirements: R7–R14. Risk: **highest** — the only unit touching the
authentication of every existing password user (R12/R14's interaction with `Login`), the only
unit with a genuinely new, security-critical external trust boundary (a third-party IdP's
signed assertions), and the unit an unproven third-party OIDC library/JWKS-verification approach
lives in (engineering should validate the chosen OIDC/JWT library against a real IdP — e.g. a
free-tier Okta or Auth0 dev tenant — before this unit is considered done, not just against the
mock IdP the automated test suite uses; made a checked pre-ship gate rather than prose-only in
"Testing / Key Scenarios" → Acceptance scenario 2). Depends on Units 1 and 2 both landing first.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s mandatory pyramid (unit majority, few targeted integration,
fewest E2E). This section has two layers: user-observable acceptance scenarios (what "done"
means, including the highest-risk item Unit 3 itself flags and the UX edge cases named above —
neither survives into the engineering breakdown below on its own), and the engineering test
breakdown that implements them.

### Acceptance scenarios

| # | Scenario (Given/When/Then) | Covers | Level |
|---|---|---|---|
| 1 | Given a tenant has configured OIDC, when a new employee completes the SSO redirect/callback round trip for the first time, then JIT provisioning creates the user (`role: member`), links the `OidcIdentity`, and mints a session — the primary happy path. | R7–R10, R2 | E2E |
| 2 | Given Unit 3's chosen OIDC/JWT library has only been exercised against the test suite's mock IdP, when Unit 3 is considered ready to ship, then engineering has separately completed one manual validation run against a real third-party IdP (e.g. a free-tier Okta or Auth0 dev tenant) confirming discovery/token-exchange/JWKS-verification succeed outside the mock provider's assumptions — the "Phases / Units" risk note made testable rather than left as prose. | Unit 3's stated highest risk | Manual (pre-ship gate — a real third-party IdP isn't a repeatable CI dependency, so this can't be a CI-automated test) |
| 3 | Given a `member`-role user, when they navigate directly to the admin SSO settings URL, then they see this SPA's existing permission-denied treatment, never the configuration form. | R6, UX "Permission-denied" | Integration (CASL ability-rule table) + manual UI spot-check (no new component/pattern to unit-test beyond the existing rule table) |
| 4 | Given the login page's `GET /login-method` call fails client-side (offline, DNS failure, timeout — not a server error), when the user clicks "Continue", then a distinct "couldn't reach the server" `ds-alert` renders with a manual retry action — never the generic `idp_unavailable` copy. | UX "Offline / slow network / client-side request failure" | Unit (component-level) |
| 5 | Given a keyboard-only or screen-reader user, when they complete either the password or SSO login flow, then focus moves programmatically to the revealed password field or the alert/redirect region with no mouse interaction required, and the "Redirecting…" transient state is announced via `aria-live="polite"`. | UX "Accessibility" | Manual a11y spot-check — this SPA has no automated accessibility-testing harness today, the same posture `spec-connector-health.md` already established for its own contrast/touch-target checks |
| 6 | Given an admin saves a valid OIDC configuration, when the save succeeds, then a `ds-toast` confirms it and the panel's badge/switch state refreshes in place — no silent success with no feedback. | UX "Test connection" success state | Unit (component-level) |
| 7 | Given a viewport at or below the 768px breakpoint, when the login page or the admin SSO panel renders, then both collapse to their existing single-column layout with no overflow or clipped controls, and every actionable control (`Continue`, the email/SSO-panel buttons) meets the 44×44px touch-target minimum. | UX "Responsive/multi-device" (both surfaces) | Component-level in real Chromium at a 768px viewport (`packages/admin/src/screens/touch-targets.browser.tsx`; jsdom has no layout) |

Scenarios 2 and 5 are deliberately manual, not a pyramid violation — `rule-testing.md`'s pyramid
governs what's automated; verifying a real third-party IdP's actual behavior or actual
assistive-technology behavior has no automated substitute in this codebase today, so stating them
as an explicit pre-ship gate (rather than silently dropping them) is the correct handling, not a
gap in the pyramid itself.

**Unit (majority):**
- `PasswordAuthenticationMethod`: every existing `Login` scenario (unknown email, suspended,
  wrong password, success, and now `passwordHash: null` → R14) against faked
  `UserRepository`/`PasswordHasher`, asserting identical outcomes and identical dummy-verify
  timing-equalization behavior to today.
- `OidcAuthenticationMethod`: all of R9/R10/R12's branches against a faked `OidcClient` and
  faked repositories — invalid signature, IdP unavailable, invalid grant, JIT-create-success,
  existing-identity-success, domain-mismatch, unverified-email, sso-enforced-blocks-password.
- `ResolveLoginMethod` (R7): domain-match / no-config / disabled-config / no-match, each
  independently asserted.
- `ConfigureOidc`/`UpdateOidcConfig`/`DisableOidc`: discovery-validation-failure rejection (R4),
  duplicate-active-config rejection (R3), the `manage`/`read OidcConfig` CASL split (R6), and
  R11's enforcement-guard both branches (blocked before first success, allowed after).
- `OidcClientSecretCipher`: encrypt-then-decrypt round-trip, and that a tampered ciphertext
  (flipped byte) fails the GCM auth tag check rather than returning garbage plaintext.
- `mintSession` (R2): a single unit test proving both `Login` and `AcceptInvitation` produce
  sessions via the one shared implementation (not duplicated logic) — e.g. a spy/count
  assertion on the shared module, acceptable here per rule-testing rule 2's "interaction itself
  is the contract" exception, since R2's entire claim is about call-site consolidation, not
  business behavior.
- CASL `authorization.ts`: `manage OidcConfig` (admin-only) / `read OidcConfig` (any active
  member) added to the existing ability-rule table test.
- `LoginScreen` (`packages/admin`, Vitest + Testing Library, extending the existing
  `LoginScreen.test.tsx`): a client-side (mocked-fetch) network failure on `/login-method` renders
  the distinct "couldn't reach the server" `ds-alert` copy, not the `idp_unavailable` copy;
  keyboard-only tab order reaches and submits both the email step and the revealed password step.
- The new SSO admin panel component (`packages/admin`, same pattern as
  `ConnectorsScreen.test.tsx`): a successful `ConfigureOidc`/`UpdateOidcConfig` call renders the
  confirmation `ds-toast` and refreshes the badge/switch state in place; a `member`-role render
  (mocked ability context) never renders the mutating form controls.

**Integration (few, one per adapter, real dependencies per rule-testing rule 7):**
- `accounts/adapters/postgres`'s new `oidc_config`/`oidc_identity` repositories against real
  Postgres: RLS blocks cross-tenant reads on the management path; the nullable-`password_hash`
  migration doesn't break any existing row; the `UNIQUE(tenant_id)` constraint on `oidc_config`
  actually rejects a second active config.
- `accounts/adapters/http`'s `OidcClient` against a real (locally-run) mock OIDC provider — a
  small HTTP server serving a real discovery document, token endpoint, and JWKS, not a mocked
  library — proving the adapter's discovery/exchange/JWKS-verification calls honor the
  `OidcClient` port's contract end to end, including a deliberately-wrong-signature case.

**E2E (fewest — one, extending the existing management-plane E2E rather than a parallel suite):**
Real HTTP calls, real Postgres, real migrations, the same mock OIDC provider as the integration
test, extending `spec-accounts.md`'s existing flow: register a company → admin configures OIDC
(against the mock IdP) → a new employee email completes the SSO redirect/callback round trip →
confirms JIT provisioning created the user (`role: member`) and the session cookie authenticates
a subsequent request → admin flips `ssoEnforced` (succeeds now that R11's guard is satisfied) →
confirms a direct password-login attempt for that tenant is now refused with the same plain 401
as a wrong password (`sso_required` is never sent over the wire; see "UX & Design").

## Data ownership and schema

Same instance, same `accounts` schema, same pinned-to-default-pool reasoning `spec-accounts.md`
already established for every other `accounts.*` table (every entry path — email, invite token,
session token, and now OIDC state/subject — is a lookup that *yields* the tenant, so none of it
can be routed by an answer it hasn't produced yet).

```sql
ALTER TABLE accounts.user ALTER COLUMN password_hash DROP NOT NULL;
-- No CHECK enforcing "password_hash IS NOT NULL OR an oidc_identity row exists" — that's a
-- cross-table invariant Postgres CHECK constraints can't express; enforced at the app layer by
-- R14 (PasswordAuthenticationMethod treats NULL as an ordinary unauthenticated rejection, never
-- a crash) instead.

CREATE TABLE accounts.oidc_config (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  UUID NOT NULL UNIQUE REFERENCES tenancy.tenant(id),
  issuer                     TEXT NOT NULL,
  client_id                  TEXT NOT NULL,
  client_secret_ciphertext   BYTEA NOT NULL,   -- AES-256-GCM; see "Client secret handling"
  allowed_email_domain       TEXT NOT NULL,
  sso_enforced               BOOLEAN NOT NULL DEFAULT false,
  has_been_used_successfully BOOLEAN NOT NULL DEFAULT false,   -- R11's guard flag
  status                     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.oidc_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_config FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.oidc_config
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.oidc_identity (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenancy.tenant(id),
  user_id     UUID NOT NULL REFERENCES accounts.user(id) ON DELETE CASCADE,
  subject     TEXT NOT NULL,        -- the IdP's `sub` claim
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, subject)
);
ALTER TABLE accounts.oidc_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.oidc_identity FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.oidc_identity
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

### The bootstrapping exception, again

`ResolveLoginMethod` (R7) and `CompleteOidcLogin`'s by-`subject` lookup (R10) are both
lookup-before-tenant-context paths, the identical shape `spec-accounts.md` already solved for
email/invitation/session/reset-token resolution: `accounts.resolve_oidc_config_by_domain(domain
TEXT)` and `accounts.resolve_oidc_identity_by_subject(tenant_id UUID, subject TEXT)` are
`SECURITY DEFINER` functions doing the single-row lookup, same no-direct-`SELECT`-for-the-
resolution-role treatment as every other bootstrapping resolver in this system. (The subject
lookup is scoped to a known `tenant_id` — carried through `state` from `StartOidcLogin`, R8 —
because the IdP redirect already tells the callback which tenant's config initiated the flow;
only the domain lookup is genuinely tenant-context-free.)

### Implementation addendum (2026-08-11)

Folded in from `docs/plans/plan-sso-delivery.md`'s "Assumptions this plan makes" section once
implementation confirmed each was correct — small, unambiguous fills of gaps this spec's own text
left implicit, not new product/architecture decisions. The plan itself remains in `docs/plans/`
per this repo's updated plan-retention convention (see `docs/documentation_index.md`'s "System
overview") rather than being deleted on completion.

- **`accounts.oidc_login_attempt` (schema gap in "Data ownership and schema").** R8 requires
  persisting the PKCE verifier/`state` pair "server-side (short-lived, single-use) keyed for later
  lookup at callback time," but this spec's own SQL block only showed `oidc_config`/
  `oidc_identity`. The shipped table:

  ```sql
  CREATE TABLE accounts.oidc_login_attempt (
    state_hash   BYTEA PRIMARY KEY,        -- SHA-256 of the state value; the lookup key
    tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
    pkce_verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    consumed_at  TIMESTAMPTZ NULL,          -- single-use marker; mirrors accounts.session.revoked_at
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ```

  Resolved via a third `SECURITY DEFINER` function, `accounts.resolve_oidc_login_attempt(state_hash
  BYTEA)`, alongside `resolve_oidc_config_by_domain`/`resolve_oidc_identity_by_subject` (see "The
  bootstrapping exception, again"). Because this table is reachable from a fully unauthenticated
  `POST /sso/start` for any tenant with SSO configured, a periodic purge sweep for expired/
  abandoned rows runs inside `accounts/` (its own hand-rolled interval loop, matching the
  per-module scheduler convention `reconciliation/`/`indexing/` already established — never a
  shared scheduler class reused across a module boundary) — a deliberate deviation from
  `password_reset`/`invitation`'s existing no-cleanup posture, closing the resource-exhaustion
  vector this table would otherwise leave open.
- **`OidcClient.discover(issuer)` (port gap in the Domain model).** R4 requires validating the
  issuer's discovery document before saving an `OidcConfig`, but this spec's own `OidcClient`
  interface only declared `buildAuthorizeUrl`/`exchangeCode`. A third method,
  `discover(issuer: string): Promise<DiscoveryResult>`, was added to the same port (architecture
  rule 14 — same consumer relationship, more surface on an existing narrow port).
- **`isAllowedIssuerHost` — an SSRF guard this spec's NFR "Security" section didn't name.** The
  admin-supplied `issuer` URL drives outbound HTTP requests (discovery, token exchange, JWKS
  fetch) the *server* makes, which a malicious or compromised admin session could otherwise point
  at internal infrastructure (cloud metadata endpoints, internal service ports). Closed by an
  injectable host-allow predicate on the `OidcClient` HTTP adapter, re-checked independently before
  every outbound call (never cached from `discover()` time): reject any scheme other than `https`;
  reject RFC1918/loopback/link-local/multicast ranges, resolved via DNS, not string-matched; and
  treat any 3xx response as a hard failure (`redirect: "manual"`) rather than following it, since a
  same-origin-checked `token_endpoint`/`jwks_uri` could otherwise redirect to an internal address
  in a single request. Accepted residual gap: an attacker controlling the issuer's own DNS could
  still serve a public IP to the pre-connect check and a private IP to the actual connection via a
  near-zero-TTL DNS-rebinding attack; closing that fully would need IP-pinning the resolved address
  to the actual socket, not built in v1.
- **The domain-match algorithm for R10's JIT gate, now fixed (Design Principle 4 left it
  unstated).** Exact, case-insensitive equality on the substring after the last `@` — never a
  suffix/substring/`endsWith`/SQL-`LIKE` check. A naive suffix check would let
  `attacker@acme.com.evil.com` JIT-provision into an `acme.com` tenant, defeating the one gate
  Design Principle 4 exists to enforce. Implemented as: strict `local@domain` parse (reject
  multiple/zero `@` characters), lowercase both sides, compare by exact string equality.
- **`oidc_config.allowed_email_domain` is `CITEXT`**, matching `accounts.user.email`'s existing
  case-insensitive column type in the same schema, so the domain-match comparison above is
  genuinely case-insensitive at the storage layer, not only in application code.

## Composition root wiring

Under `accounts/`'s existing `ACCOUNTS_*` namespace (architecture rule 13):

- `ACCOUNTS_SSO_ENABLED` — the rollout kill switch. Unset, SSO is off until the encryption key or
  redirect base URL below is set; `false` always turns it off. When off, none of this spec's
  routes or use cases are wired. When on, both variables below are required at startup.
- `ACCOUNTS_OIDC_ENCRYPTION_KEY` — the AES-256-GCM key backing `OidcClientSecretCipher`. Key
  rotation is out of scope (Open questions).
- `ACCOUNTS_OIDC_REDIRECT_BASE_URL` — fixes the exact callback URL registered with every
  tenant's IdP; never derived from a request header (open-redirect guard, NFR "Security").
- `OidcClient` → the `adapters/http` fetch-based implementation, with its 5s timeout and JWKS
  cache TTL also under this namespace.
- `ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK` — default off; only `true` enables. Lets an IdP resolve to
  a private or loopback address (https still required, link-local still blocked), for every tenant,
  so single-company installs only. For an IdP with a private CA, also set `NODE_EXTRA_CA_CERTS` to
  a PEM bundle mounted into the server container.
- No change to any other module's config namespace; no new cross-module dependency (this spec
  adds zero edges to `spec-modules.md`'s dependency graph — everything new lives inside
  `accounts/`).

## Required amendments to other specs — APPLIED

Same convention as `spec-tenancy.md`/`spec-identity.md`/`spec-accounts.md`: applied to the target
documents, recorded here as the record of what changed.

1. **`spec-accounts.md`** — `User.passwordHash` becomes `string | null`; `Login`'s public
   `LoginResult` gains the `sso_required` reason (additive to the existing union); the domain
   model section gains a forward-reference to this spec for the `AuthenticationMethod` seam
   `Login` now dispatches through internally. No change to `spec-accounts.md`'s Non-goals text
   itself — "OAuth/SSO for human login" is superseded by this spec being that promoted item,
   same convention `spec-webhook-connector.md` used when it turned `spec-connectors.md`'s
   deferred webhook non-goal into a concrete spec.
2. **`docs/documentation_index.md`** — added a `spec-sso.md` row to the Document index table and
   the System overview paragraph.
3. **the former roadmap (removed 2026-10-17)** — moved the "OAuth/SSO for human login" row from "Deferred feature
   backlog" to "Shipped" per the file's own promotion convention, linking to this spec.

## Amendment (2026-12-16): fixes before SSO is used with a real IdP

Approved by the user (Andy Beak) on 2026-12-16: decisions P1-P10 as written in
the since-removed tenant-SSO fix plan (see git history). **Implemented** by its Phases 1-4; its
real-IdP gate (Phase 5) has not run. Where this section and an earlier one differ, this section is
the decision.

| # | Decision | Changes |
|---|---|---|
| P1 | **Linking.** On first SSO sign-in, link an existing user only if the provider says the email is verified, its domain is the tenant's configured domain, the user is in that tenant and is not suspended, and, for Google, `hd` matches. Afterwards match on issuer + subject only. Residual risk: a reassigned mailbox inherits the account; a tenant admin who controls the IdP can sign in as any user of their own tenant in that domain. | R10, `OidcIdentity` (gains the issuer), `VerifiedIdToken` |
| P2 | **Domains.** One active config per domain; public mail domains are refused; DNS TXT ownership proof comes later. Residual risk: the first claimant wins, so a stranger can squat an unclaimed company domain and receive its users at their IdP. | R3, R7, R10 |
| P3 | **Real-IdP gate.** Google Workspace, else a free Okta tenant. | Acceptance scenario 2 |
| P4 | **Existing duplicate domain claims.** The migration disables every config that shares a domain. Password login keeps working, but users provisioned by SSO have no password and are locked out until an admin saves a config again. | R13, R14, schema |
| P5 | **Cross-origin endpoints.** No same-origin rule. Instead the discovery `issuer` must equal the configured issuer, and the authorize, token and JWKS endpoints must each pass the https + public-host guard. No redirects. | R4, `OidcClient`, implementation addendum |
| P6 | **Second subject.** Refuse to link a user who already has another `sub` for the same issuer (`sign_in_failed`, logged). Recovery is manual: delete the `oidc_identity` row. | R10 |
| P7 | **Internal IdPs.** `ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK`, default `false`, instance-wide. https stays required; link-local (cloud metadata) stays blocked. With it on, any tenant admin can make the server call internal hosts, so it is for single-company installs only. | Implementation addendum (SSRF guard), composition root wiring |
| P8 | **Changing issuer, client id, client secret or allowed email domain** (domain compared ignoring case) clears "used successfully" and turns enforcement off. The secret is compared after decryption: the same one retyped changes nothing, and `UpdateOidcConfig` then keeps the stored ciphertext. The repository treats any other ciphertext as a new secret, and `markUsedSuccessfully` requires the ciphertext the sign-in exchanged with. Domain and secret added 2026-12-16. `PUT /oidc-config` may omit the client secret to keep the stored one, only with an unchanged issuer and client id; the enforcement switch does so, so it can never overwrite the secret. Another spelling of the stored issuer (scheme or host case, trailing slash) is not a change: the stored string is kept, because identities match it exactly. A sign-in marks the config tested only if the ID token email is in the allowed domain; an already linked identity can otherwise sign in without proving it. | R11 |
| P9 | **Saving a disabled config** re-enables it, with enforcement off. | R3, R11, R13 |
| P10 | **IdP discovery fails at login start.** Not enforced: offer the password form. Enforced: show "sign-in service unavailable". | R7, `OidcClient.buildAuthorizeUrl` (takes the discovered authorization endpoint), UX error states |

**Linking as built (Phase 4, migration 0009).** `oidc_identity` carries `issuer`, the configured
issuer string verbatim, with `UNIQUE (tenant_id, issuer, subject)` and
`UNIQUE (tenant_id, user_id, issuer)`. A sign-in matching (tenant, issuer, subject) passes no gate
beyond the user being active. Otherwise `decideOidcSignIn` links, provisions or refuses. The ID
token must carry a valid signature, `sub` and `nonce`; a missing or non-boolean `email_verified`
means not verified, and `email` is needed only here. A Google issuer (`accounts.google.com`) also
needs `hd` equal to the domain. P6 is enforced by the second constraint. Another tenant's user and a
suspended user get the same `sign_in_failed`. Metrics: `knowhow.accounts.sso.linked`, and
`login.failures` reasons `user_not_eligible`, `second_subject`, `hd_mismatch`. Where
`accounts_resolution` grants are applied by hand:
`GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_identity_by_subject(UUID, TEXT, TEXT)` and
`GRANT EXECUTE ON FUNCTION accounts.resolve_oidc_login_attempt_bound(BYTEA)` (migration 0008).

**Invited role on provisioning (approved by the user 2026-12-16; changes R10).** When
`decideOidcSignIn` says to provision (so the verified-email, domain and Google `hd` gates passed) and
the newest invitation the same tenant holds for that email (case-insensitive) is pending and unexpired,
the user is created with the invitation's role, that invitation is marked accepted and any older
pending one is revoked, in the provisioning transaction. Invite, revoke and accept for one email
serialize on an advisory lock, so a concurrent revoke or accept either wins first (no grant from it)
or finds it already accepted: `InvitationRepository.updateStatus` changes only pending rows. With no such invitation the role is `member`, as before.
An invitation whose sender is no longer an active admin counts as no invitation (`spec-accounts.md`).

**First-run flow note (2026-12-17, `spec-accounts.md`'s first-run amendment, Q8).** The onboarding
wizard saves the OIDC config but never sets enforcement; "Require SSO" still blocks the admin's own
password, as built, and `ACCOUNTS_SSO_ENABLED=false` stays the recovery. Also (Q11): the first SSO
link of an account that joined by the shared invite link clears its password and revokes its sessions.


## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | What's driving this spec? | A confirmed enterprise/SSO business need (buyers whose IT policy requires centralized identity), not a speculative architecture-only refactor |
| 2 | Does this spec ship a working SSO method, or only the seam? | Both — the seam (Unit 1) is proven correct by immediately building OIDC (Units 2–3) against it, mirroring how `spec-identity.md`'s pattern was validated by three real adapters, not zero |
| 3 | Which protocol? | OIDC — JSON/JWT-based, has a discovery endpoint, supported by every mainstream enterprise IdP (Okta, Azure AD, Google Workspace, Auth0). SAML explicitly deferred (Non-goals) |
| 4 | Shared knowhow-run IdP, or per-tenant bring-your-own? | Per-tenant bring-your-own-IdP — this is what "enterprise SSO" means to a B2B buyer; a shared-provider model wouldn't satisfy the actual driver (decision 1) |
| 5 | First-time SSO login for an unknown email — reject, or auto-provision? | JIT-provision, gated by verified email + admin-configured allowed domain (Design Principle 4) — the alternative (invite-only even for SSO) would leave the invite-every-teammate friction SSO is partly meant to remove |
| 6 | Does configuring SSO disable passwords for that tenant? | No — additive by default; an explicit, guarded `ssoEnforced` toggle (R11) is the enforcement lever, not a side effect of configuration |
| 7 | How does the login page know which IdP to use? | Email-first, domain-routed (R7) — familiar pattern (Slack/Notion/GitHub), no separate URL for employees to remember |
| 8 | Does the pluggable seam live in `identity/` (unifying with machine credentials) or inside `accounts/`? | Inside `accounts/` — `accounts.user`/`accounts.session` are `accounts/`-owned tables; routing human-session resolution through `identity/` would mean `identity/` reading another module's schema (rule 11). The two modules keep the identical *pattern* (one port, many adapters), not a shared *interface* — forcing the latter would be the same false-symmetry mistake `spec-identity.md` explicitly avoided for the wiki `accessLevel` case |

**Revision log**
- 2026-12-16: SSO provisioning honours a pending invitation's role (approved by the user).
- 2026-12-16: Added "Amendment (2026-12-16)" (P1-P10 of the since-removed tenant-SSO fix plan,
  approved by the user; implemented in the plan's Phases 1-4). Corrected "default `true`" for
  `ACCOUNTS_SSO_ENABLED`: SSO is off until configured.
- 2026-08-17: The 2026-08-11 "keep completed delivery plans" convention below was reversed by the
  repo owner: `docs/plans/plan-sso-delivery.md` was removed again, this time for good — once a
  plan's decisions are fully captured in its spec (this document already is), the plan is
  redundant and gets deleted, the repo owner's own manual call each time, not an automatic rule
  either way. See `docs/documentation_index.md`'s "Plan retention" section for the current
  convention.
- 2026-08-11 (later): This repo's plan-retention convention changed to keep completed delivery
  plans in `docs/plans/` for auditing rather than deleting them on completion (removal is now a
  manual decision by the repo owner — see `docs/documentation_index.md`'s "System overview").
  `docs/plans/plan-sso-delivery.md` was restored from git history accordingly; the entry directly
  below, which describes it as deleted, reflects the (now-superseded) convention in force at the
  time it was written. **Superseded by the 2026-08-17 entry above** — the plan was removed again.
- 2026-08-11: Status flipped from "draft" to "decided, implemented" — all five phases of
  `docs/plans/plan-sso-delivery.md` (deleted at the time per this repo's then-current
  completed-plan convention) landed and were independently verified. Folded in an "Implementation
  addendum" documenting the plan's
  own flagged schema/port gaps: `accounts.oidc_login_attempt` (plus its purge sweep),
  `OidcClient.discover`, the `isAllowedIssuerHost` SSRF guard, the exact domain-match algorithm,
  and `allowed_email_domain`'s `CITEXT` type. "Required amendments to other specs" marked APPLIED.
- 2026-08-10: Revised after `prd-review` (Missing on NFRs, Weak on UX and testable-behavior
  handoff) — added quantified performance targets, a Privacy/compliance subsection (IdP-asserted
  personal data's retention/erasure posture, `oidc_identity.user_id ON DELETE CASCADE`), an
  Alerting subsection under Observability; tightened R8's "unpredictable" state/PKCE language to
  concrete RFC 7636/entropy bounds; added the login page's offline/client-side-failure state,
  performance-as-UX budget, and explicit WCAG 2.1 AA/focus-management/`aria-live`/768px-breakpoint
  requirements (replacing an inheritance claim); added the admin panel's initial-load state,
  in-flight/success-toast states for config save, a permission-denied flow, and a responsive note;
  added an "Acceptance scenarios" table to Testing / Key Scenarios (Given/When/Then, each mapped
  to a requirement/unit and a pyramid level) covering the primary happy path, Unit 3's own
  highest-risk flag (real-IdP validation, made a checked pre-ship gate instead of prose-only), and
  the new UX edge cases, plus matching frontend component-level unit test coverage.

## Open questions

- **Client secret key rotation.** The schema and encryption scheme support rotation (re-encrypt
  every `oidc_config` row under a new key), but the operational runbook — rotation cadence,
  dual-key decrypt-during-transition — is not written here, mirroring `spec-identity.md`'s
  identical deferral for its own credential-rotation runbook.
- **SCIM / IdP-side deprovisioning sync.** A user removed from the IdP keeps their
  `accounts.user` row (and can still be manually removed by an admin via the existing
  `RemoveMember`) — there is no automatic sync when an IdP-side account is disabled. Surfaced
  explicitly here, per the same "state the limitation normatively rather than let it look like
  an oversight" discipline `spec-webhook-connector.md` used for its own explicit-delete-only
  gap.
- **Multiple concurrent IdPs per tenant.** V1 is one active `OidcConfig` per tenant
  (`UNIQUE(tenant_id)`). A tenant that acquires a company with a different IdP, or wants a
  staging/production IdP split, is not supported without disabling and reconfiguring — revisit
  if a real multi-IdP need appears.
- **OIDC/JWT library choice.** Not fixed here (an implementation detail, not an architecture
  decision) — Unit 3's risk note already calls out validating whatever library is chosen against
  a real IdP, not only the mock provider the test suite uses.

## Non-goals

- **SAML.** OIDC only in v1 (Decision log #3); a SAML adapter would be a new
  `AuthenticationMethod` implementation later, following the exact pattern this spec establishes
  — the extension test is satisfied by construction, same as `identity/`'s deferred OAuth
  adapter.
- **A shared/social-login provider model** (e.g. "Sign in with Google" available to every
  tenant without per-tenant configuration) — rejected during scoping in favor of bring-your-own-
  IdP, the actual enterprise-SSO expectation.
- **Claim/group-based role assignment.** JIT-provisioned users land as `role: 'member'`, unless a pending invitation names a role (amendment above)
  (Decision log #5's option text); mapping an IdP group/claim to `admin` automatically is not
  built — role elevation stays the existing manual `ChangeRole` action.
- **Merging this seam into `identity/`'s `IdentityResolver`.** Deliberately rejected (Decision
  log #8) — the two modules resolve genuinely different authority questions (query-time content
  access vs. management-plane human identity) and forcing one shared interface across a
  data-ownership boundary would violate architecture rule 11.
- **Promoting CASL's `defineAbilityFor` to a port.** This spec adds one new subject
  (`OidcConfig`) to the existing plain-function ability table; it does not introduce a second
  authorization engine or a reason to make authorization pluggable, per
  `docs/rules/architecture.md`'s "don't cargo-cult DDD" guidance (a port needs a plausible second
  implementation, and there isn't one yet).

## Prior art

Reuses three patterns already load-bearing in this repo rather than inventing new ones: the
one-port-many-adapters extensibility shape `spec-identity.md` established for machine
credentials, applied here to human login inside `accounts/`'s own boundary; the
hashed-credential-plus-`SECURITY DEFINER`-bootstrapping shape both `spec-identity.md` and
`spec-accounts.md` already use, extended with the one deliberate exception (encryption instead
of hashing) a replayable client secret requires; and the "shown once, unrecoverable" write-only
secret pattern `identity/`'s `ApiKeyIssuer`/`WebhookTokenIssuer` already established, applied to
the OIDC client secret.

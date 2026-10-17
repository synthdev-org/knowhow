# OAuth/OIDC Adapter for Machine Credentials — Technical PRD

**Status:** Decided, implemented (2026-08-14) · **Owner:** Andy Beak · **Last updated:** 2026-08-14

Promotes the the former roadmap (removed 2026-10-17) deferred item "OAuth/OIDC adapter for machine credentials" into a
concrete design, resolving `spec-identity.md`'s "(c) OAuth/OIDC adapter — designed-for, **not
built in v1**" Non-goal and its "Concrete external IdP/SSO integration" Open Question. Not to be
confused with `spec-sso.md`'s already-built per-tenant OIDC **human login** — that gives
`accounts/` a browser-redirect login flow; this gives `identity/` a bearer-token verification
path for **machine** callers of `mcp-server/`. The two share no code (`identity/` is a
dependency-free leaf per `spec-modules.md`; `accounts/` depends on `identity/`, never the
reverse) but do share an architectural pattern, cited throughout below.

## Problem

Today the only way for an external system — a CI pipeline, a partner integration, an internal
automation — to call knowhow's MCP server programmatically is a static, long-lived opaque API key
(`identity.api_key`, the `ApiKeyResolver` adapter). For a tenant whose security team already runs
an enterprise IdP (Okta, Azure AD, Auth0, Keycloak) to govern machine identities, this is a real
gap:

1. **No centralized credential lifecycle.** Rotating or revoking a machine's access to knowhow
   requires visiting knowhow's own admin UI — it can't be done from the IdP the tenant's security
   team already uses to govern every other machine identity in their org, and doesn't show up in
   that IdP's own audit trail.
2. **No short-lived tokens.** An API key is valid until someone manually revokes it. A leaked key
   has an unbounded blast-radius window. OAuth access tokens are short-lived by construction
   (typically minutes-to-hours), so a leak self-heals on expiry even if nobody notices.
3. **A bespoke onboarding step per integration.** Every machine client has to learn knowhow's own
   API-key issuance flow as a one-off, instead of reusing the OAuth client-credentials flow it
   likely already speaks to every other API it calls.

This matters to the end user — the tenant's admin/security team, and the engineer operating the
machine client — because it's the difference between "one more static secret to track and rotate
by hand" and "governed the same way as everything else we already run through our IdP."
`spec-identity.md` already fixed the extension *shape* for this (a new `Credential` variant + one
new resolver + one wiring line — "the extension test is satisfied by construction") but explicitly
deferred every behavioral decision. This PRD makes those decisions.

## Goals

- **A tenant admin can register an external IdP-issued OAuth client as a valid knowhow
  credential, and a machine client's own IdP-minted access token then just works** — no
  knowhow-specific secret is ever minted, stored, or transmitted by knowhow itself.
  - *Success metric*: an admin registers a client (issuer + client ID + access tier); a real
    access token minted by that issuer for that client, presented as
    `Authorization: Bearer <token>` to `mcp-server/`, resolves to a `Principal` and a subsequent
    `knowhow_search` call succeeds — proven by a real end-to-end scenario (Testing / Key
    Scenarios), not just unit coverage.
- **Credential lifecycle parity with the existing API-key experience.** An admin can list and
  revoke OAuth client registrations with the same immediacy and UI conventions the API Keys
  screen already established — this isn't a second-class citizen relative to API keys.
  - *Success metric*: revoking a registration rejects that client's next request within one
    resolve cycle (no caching of registration status beyond the single request being resolved).
- **No added per-request latency to the existing MCP hot path.** `identity/` resolves a
  credential on every single MCP call; this is the reason local JWKS validation is chosen over
  token introspection (see Decisions).
  - *Success metric*: steady-state token verification (JWKS already cached) adds no network call
    to the resolve path.

## Non-goals

- **Human/browser login via OAuth.** Already built (`spec-sso.md`, `accounts/`'s
  `AuthenticationMethod` seam). Completely separate mechanism, not touched here.
- **`wiki/`'s API surface.** `wiki/`'s HTTP edge (`packages/wiki/src/adapters/http/edge.ts`,
  `resolveWikiRequest`) has exactly one linear credential path today — it unconditionally builds
  a `wiki_request` credential from a per-tenant shared ingress secret, with no existing branch
  point for an alternate credential kind. Adding OAuth there means adding new
  credential-selection branching inside `wiki/`'s own edge module, a real architecture change,
  not "one more wiring line" — and nothing in this PRD or `spec-wiki.md` (a human-facing browsing
  surface, "not a new ingestion path") establishes an actual need for machine access to wiki
  specifically. Deferred as a documented future extension if a real need appears.
- **Token introspection support.** v1 supports local JWKS validation only. Revisit only if an IdP
  that can't be verified locally (e.g. opaque-token-only) becomes a real requirement.
- **Populating `Principal.scopes` from the token's `scope` claim.** `scopes` stays unpopulated in
  v1, matching `spec-identity.md`'s existing deferral ("no v1 adapter populates this... revisit if
  a real requirement appears") — no such requirement has been named for this feature. The field
  remains reserved for a future adapter.
- **knowhow storing or managing an OAuth client secret.** knowhow acts purely as an OAuth
  **resource server** validating bearer tokens the machine client already obtained, out of band,
  from its own IdP. It is never itself an OAuth client performing a token exchange — unlike
  `spec-sso.md`'s `oidc_config`, which *does* store an encrypted client secret because `accounts/`
  performs the `authorization_code` exchange itself. This PRD's registration table stores no
  secret at all.
- **Configurable/pluggable claim-to-tenant mapping strategies.** v1 supports exactly one mapping:
  lookup by registered `(issuer, client_id)`. No per-tenant custom claim-mapping scheme.
- **Rate-limiting or quota on the OAuth-authenticated MCP path beyond what already applies to
  every MCP caller.** No new rate-limit concept is introduced by this PRD.

## Scope, in priority order

| Priority | Item |
|---|---|
| Must | `oauth` `Credential` variant uncommented; `OAuthResolver` implementing `IdentityResolver` |
| Must | `identity.oauth_client` registration table + `OAuthClientStore` resolve-time lookup port |
| Must | JWKS-based token verification, reusing the SSRF-guarded discovery *pattern* from `accounts/`'s `HttpOidcClient` (via `@knowhow/net-guards`, not by importing `accounts/` code — see Decision 1) |
| Must | `mcp-server/`'s HTTP edge extended to route a Bearer token to the `oauth` or `api_key` resolver by token shape |
| Must | `accounts/` management-plane trio (`RegisterOAuthClient`/`ListOAuthClients`/`RevokeOAuthClient`) + `manage, "OAuthClient"` CASL ability |
| Must | `packages/admin` "OAuth Clients" screen (register/list/revoke), mirroring the API Keys screen |
| Should | `last_used_at` tracking on `oauth_client` rows (same rotation-cutover signal `webhook_token` already carries) |
| Could | Per-registration `notes`/label free-text field for admin bookkeeping (no functional role) |

Cut under time pressure, in this order (least user-visible-impact first): the Should/Could rows
above, then (if truly forced) the admin UI screen in favor of a DB-only registration path for a
short interim — never the resolver/verification path or the revoke action, since a working revoke
path is the minimum bar for this to be safely operable at all.

## Decisions

### 1. Reuse by pattern, not by import — `identity/` stays a dependency-free leaf

`spec-modules.md` fixes `identity/` as "a second shared leaf, depending only on `tenancy/`."
`packages/accounts` already depends on `@knowhow/identity` (`accounts` → `identity`), so
`identity/` importing anything from `@knowhow/accounts` — including its `OidcClient`/
`HttpOidcClient` — would create a circular workspace dependency. The reusable part of
`accounts/`'s SSO work is its **discovery algorithm**: SSRF-guarded fetch of
`{issuer}/.well-known/openid-configuration` → reject-all-redirects → same-origin endpoint
validation → typed discovery document → `jose`'s `createRemoteJWKSet` for auto-caching,
auto-refreshing JWKS lookups. `identity/` gets its own adapter
(`identity/adapters/http/oidc-discovery-client.ts`) implementing this same algorithm from
scratch, adding `@knowhow/net-guards` and `jose` as direct dependencies — exactly the pattern
`wiki/` and `accounts/` already both follow for `@knowhow/net-guards` (extracted specifically so
multiple modules could depend on the same SSRF primitive without depending on each other,
CLAUDE.md's `net-guards/` entry). `@knowhow/crypto` is **not** needed (see Decision 2) —
this is the one place this PRD diverges from the SSO precedent, not converges with it.

### 2. Resource-server design: no client secret ever stored

Because knowhow only **verifies** tokens the machine client already obtained from its own IdP
(client-credentials grant happens entirely between the machine client and its IdP, out of band),
knowhow never needs a client secret — only public information: the issuer and the client's
public identifier (`client_id`/`aud`). `identity.oauth_client` therefore stores no ciphertext
column, unlike `knowhow-enterprise`'s `tier1_sso.oidc_config` (formerly `accounts.oidc_config`
before its Phase 3–4 extraction), which does store an AES-256-GCM `client_secret_ciphertext`
via `@knowhow/crypto`. This removes an entire class of risk (a leaked
`client_secret_ciphertext` compromising every registered tenant) that doesn't apply to this
design, and removes `@knowhow/crypto` from `identity/`'s dependency list entirely.

### 3. Token validation: local JWKS verification, not introspection

`identity/` resolves a credential on **every** MCP request — unlike SSO's one-time login
validation. Token introspection would add a network round-trip (and a new failure mode: the
IdP's introspection endpoint being slow or down) to every single API call. Local JWKS validation
(`jose`'s `createRemoteJWKSet`, same library already a workspace dependency via `accounts`/
`licensing`) verifies signatures against a cached public-key set, refreshed automatically on a
`kid` cache-miss — steady state adds zero network calls. Discovery happens **once**, eagerly, at
registration time (Decision 6) to fail fast on a broken/unreachable issuer, and the resulting
JWKS client is cached per-issuer at the composition root for the process lifetime.

### 4. Registration model: multiple clients per tenant, tier owned per-registration

Mirrors the API-key model (a tenant can hold many keys, each with its own `accessLevel`), not
SSO's `oidc_config` (`UNIQUE(tenant_id)`, one IdP per tenant). A tenant may have several distinct
machine integrations (a CI pipeline, a partner integration) needing different content-sensitivity
tiers — one shared tier per tenant would force the least-privileged integration's tier onto every
other one, or the most-privileged tier onto all of them. `identity.oauth_client` has no
`UNIQUE(tenant_id)` constraint; `accessLevel` is a required column on each row, set by the admin
at registration time exactly like `IssueApiKeyInput.accessLevel` today.

### 5. Tenant/subject resolution: lookup by registered `(issuer, client_id)`, never a trusted claim

**The safety property this buys**: `identity/` only ever fetches JWKS from — and only ever trusts
tokens whose `iss` claim matches — an issuer URL an admin explicitly registered (and which passed
the SSRF guard at registration time, Decision 6). It never fetches JWKS from an arbitrary `iss`
value read out of an untrusted incoming token. Concretely, `OAuthResolver.resolve()`:

1. `credential.kind !== "oauth"` → `unauthenticated` (defensive wiring-bug guard, same shape as
   every existing resolver).
2. Decode the token's `iss` and `aud`/`azp` claims **without verifying the signature yet** (`jose`'s
   `decodeJwt`) — used purely as a lookup key at this point, not yet trusted.
3. `OAuthClientStore.findByIssuerAndClientId(iss, aud)` — a miss, or a row with
   `status !== "active"`, → `unauthenticated`. This is the point where an unregistered issuer is
   rejected *before* any JWKS fetch is attempted.
4. Verify the token's signature against the **registered** issuer's cached JWKS (never a JWKS URL
   derived from the token itself), checking `exp`/`nbf`, exact `iss` match, `aud`/`azp` match
   against `registration.clientId`, and an algorithm allowlist (`RS256`/`ES256`, `jose` defaults —
   explicitly reject `alg: none` and any unsigned token). Any failure → `unauthenticated`.
5. `subject = ` the now-verified token's `sub` claim (mirrors `accounts/`'s
   `VerifiedIdToken.subject` precedent).
6. `TenantResolver.resolve(registration.tenantId)` usability gate (composed in via constructor
   injection, the same shared `tenantResolver` instance every other resolver uses) →
   `tenant_unusable` if not usable.
7. → `{ ok: true, principal: { tenantId, accessLevel: registration.accessLevel, subject } }`.

No new `Resolved` failure mode is introduced — every rejection above maps to the existing
`unauthenticated`/`tenant_unusable` taxonomy (`spec-identity.md` decision log row 4).

### 6. `identity/domain` port split (architecture rule 14 — narrow, per-consumer ports)

Two new domain-owned ports, mirroring the existing `ApiKeyStore` vs. `ApiKeyIssuer`/`Lister`/
`Revoker` split (distinct consumer relationships: resolve-time lookup vs. management-plane CRUD):

- `OAuthTokenVerifier` (`verify(token, issuer): Promise<VerifiedToken | null>`) — consumed only by
  `OAuthResolver`. Implemented by `JwksOAuthTokenVerifier`, an `identity/adapters/http` class
  wrapping the discovery-and-JWKS-cache logic from Decision 1/3.
- `OAuthClientStore` (`findByIssuerAndClientId(issuer, clientId): Promise<OAuthClientRecord | null>`)
  — consumed only by `OAuthResolver`. Implemented by `PgOAuthClientStore`.
- `OAuthClientRegistrar` (`register(input): Promise<OAuthClientRecord>` — runs discovery eagerly,
  see Decision 3), `OAuthClientLister` (`list({ tenantId })`), `OAuthClientRevoker`
  (`revoke({ tenantId, id })`, idempotent) — consumed only by `accounts/`'s management-plane
  wrappers, mirroring `ApiKeyIssuer`/`ApiKeyLister`/`ApiKeyRevoker` exactly (three separate
  interfaces/files, not one combined interface).

`identity.oauth_client` columns: `id`, `tenant_id` (FK `tenancy.tenant`, **no** `UNIQUE` — see
Decision 4), `issuer` (text), `client_id` (text), `access_level`, `status`
(`'active'|'revoked'`), `created_at`, `updated_at`, `last_used_at` (nullable, Should-priority —
see Scope). `UNIQUE(issuer, client_id)` **globally** (not per-tenant) — prevents two tenants
registering the same `(issuer, client_id)` pair, which would otherwise make step 3 above
ambiguous and create a cross-tenant confusion risk. Same `SECURITY DEFINER` resolution-path
pattern as `identity.api_key`/`identity.webhook_token` (`spec-identity.md` decision log row 8) —
lookup-by-`(issuer, client_id)` must work before `app.tenant_id` is set, exactly like the
existing hash-lookup paths.

### 7. `mcp-server/`'s edge routes a Bearer token to the correct resolver by shape

`mcp-server/`'s existing edge (`packages/mcp-server/src/adapters/http/edge.ts:21-35`) normalizes
`Authorization: Bearer <token>` into `{ kind: "api_key", token }` unconditionally. Existing API
keys are `randomBytes(...).toString("base64url")` (`pg-api-key-issuer.ts:44`) — a single unbroken
base64url string with **no `.` characters possible**, since `.` isn't in the base64url alphabet.
A JWT is always exactly three dot-separated base64url segments. This makes "does the token split
into exactly 3 non-empty dot-separated segments" a safe, unambiguous heuristic — not a guess —
for routing to `{ kind: "oauth", token }` vs. `{ kind: "api_key", token }`, requiring no change to
existing API-key tokens and no ambiguity between the two. The composition root wires a small
`DispatchingIdentityResolver` (`resolve()` switches on `credential.kind`, delegating to the
already-existing `apiKeyResolver` or the new `oauthResolver`) as `mcp-server/`'s single injected
`IdentityResolver` — no change to the frozen `IdentityResolver`/`Credential` port shapes
themselves, just composition at the edge, exactly what the tagged union was designed to allow.

### 8. Management-plane CRUD parity (mirrors the API-key precedent exactly)

`accounts/app` gains `RegisterAccountOAuthClient`/`ListAccountOAuthClients`/
`RevokeAccountOAuthClient` — thin `assertCan(ability, "manage", "OAuthClient")`-then-delegate
wrappers over the three ports from Decision 6, same shape as `IssueAccountApiKey`/
`ListAccountApiKeys`/`RevokeAccountApiKey` (`packages/accounts/src/app/issue-api-key.ts:31` et
al.). New CASL ability `can("manage", "OAuthClient")`, admin-only, added alongside the existing
`manage, "ApiKey"`/`"WebhookContainer"`/`"WebhookToken"`/`"OidcConfig"` block in
`packages/accounts/src/domain/authorization.ts` — that block's own header comment already frames
every durable credential/management-plane object identically, which is the direct precedent for
treating `OAuthClient` the same way. New routes on `accounts-http-server.ts`:
`GET/POST /api/accounts/oauth-clients`, `DELETE /api/accounts/oauth-clients/:id` — same shape as
the existing `/api/accounts/api-keys` trio.

### 9. Registration requires proof-of-possession — closing a squatting gap `UNIQUE` alone doesn't

`UNIQUE(issuer, client_id)` (Decision 4) enforces *first-registrant-wins*, but does not verify
the first registrant actually controls that client. Client IDs in a client-credentials flow are
typically not secret, so any tenant admin (trivially self-service via `spec-licensing.md`'s trial
signup) who learns or guesses a target's `(issuer, client_id)` could otherwise register it first;
a subsequent genuinely-signed token minted by the real IdP for that client would then resolve to
the *squatter's* tenant, not the legitimate one — `OAuthResolver.resolve()` has no way to
distinguish a rightful registration from a squatted one once one exists.

**Decision:** registration requires the admin to additionally submit a real, currently-valid
access token minted by the target issuer for the target client (obtained by the admin out of
band, via their own machine client's normal client-credentials exchange against their IdP — the
same kind of token the machine client will present to knowhow later). `OAuthClientRegistrar`
verifies this token — reusing the exact same `OAuthTokenVerifier` capability Decision 6 already
builds for resolve-time checks, not a new verification path — against the submitted issuer/client
ID before persisting the row. A registration attempt whose proof token fails verification (bad
signature, wrong issuer/audience, expired) is rejected with the same
unreachable-issuer-style typed failure UX & Design already specifies for other registration
failures. The proof token itself is **never stored** — verified once, in-request, then discarded,
consistent with Decision 2/8's "no client secret ever stored" (this is not a secret; it's an
ephemeral bearer credential proving a fact at one point in time, the same treatment "raw bearer
tokens are never logged" already gives every other token this feature touches).

This raises the bar from "knows a public identifier" to "can currently obtain a valid token for
that client" — the same standard of proof the resolve-time path itself requires of every real
caller, applied once, earlier, at registration. It doesn't eliminate every theoretical registration-
integrity question (e.g. a client with an overly permissive `client_credentials` grant a
malicious insider could invoke) — see Non-goals.

## Non-Functional Requirements

**Performance:** steady-state token verification (JWKS already cached for the registered issuer)
adds signature verification only — no network call — to the MCP resolve path, target <50ms added
server CPU time. The *first* request for a newly-registered issuer whose JWKS wasn't yet fetched
at registration time (e.g. a transient failure during eager registration-time discovery, followed
by a retry that succeeded) may incur one JWKS fetch (typically <500ms); this is an acceptable,
rare cold-start cost, not a steady-state one.

**Scale:** no scale target beyond what the existing `api_key`/`webhook_token` resolvers already
handle at — this feature adds one more resolve-time DB lookup and, for a small minority of
requests, a cached-in-memory JWKS check of the same shape as `jose`'s existing use in `accounts/`.
Concretely: `identity.oauth_client` row count per tenant is expected to track machine-integration
count, the same order of magnitude as `identity.api_key` rows per tenant today (tens, not
thousands) — no pagination is required in the admin list view at that volume (consistent with
`spec-connector-health.md`'s precedent of stating an explicit "no pagination below N" threshold
rather than leaving it unstated); the in-process JWKS cache (`jose`'s `createRemoteJWKSet`) is
one entry per distinct registered issuer, not per client or per request, so its memory footprint
scales with issuer count, not token volume.

**Security:**
- Every claim check in Decision 5 (signature, `exp`/`nbf`, exact `iss`, exact `aud`/`azp`
  match, algorithm allowlist rejecting `alg: none`) is mandatory — a token missing or failing any
  one of them is `unauthenticated`, never a partial/best-effort accept.
- JWKS is fetched only from issuer URLs an admin has registered, which pass the same SSRF guard
  (`@knowhow/net-guards`'s `isAllowedHostInProduction`) already protecting SSO's admin-supplied
  issuer URL and wiki's Confluence export base URL — https-only, DNS-resolved, rejects
  RFC1918/CGNAT/loopback/link-local/multicast, fails closed on resolution error.
- `UNIQUE(issuer, client_id)` (Decision 6) prevents two tenants from *simultaneously* holding the
  same registration, but — as Decision 9 addresses — does not by itself prove the first
  registrant had any right to register it; Decision 9's proof-of-possession requirement is the
  actual mitigation for registration squatting/hijack, not this constraint alone.
- Raw bearer tokens and full JWT payloads are **never logged** — only claim-derived non-secret
  identifiers on a resolution failure, matching the existing resolver logging convention; the
  pre-verification branch (an unregistered `(issuer, client_id)` lookup miss) logs the token's
  still-unverified, fully attacker-controlled `iss`/`aud` claims **length-capped**, since an
  anonymous caller could otherwise use unbounded claim values as a log-injection/log-volume
  vector with no registration required — the post-verification branch logs the trusted,
  admin-registered `issuer`/`clientId` values instead, no cap needed.
- Registration-time discovery (Decision 3) reuses the exact same "reject all redirects,
  same-origin endpoint validation" hardening as `accounts/`'s `HttpOidcClient`, not a weaker
  reimplementation.

**Reliability:** a JWKS fetch (registration-time discovery, or a rare resolve-time cache-miss
refetch) is bounded by an explicit 5-second timeout via an `AbortController` — the same pattern
`accounts/`'s `HttpOidcClient` already uses for its own discovery/JWKS calls — with **no retry**
at this layer (a timed-out or failed fetch is a single, immediate `unauthenticated`/registration
failure; the caller — the machine client's own retry logic, or the admin re-submitting the
registration form — is what retries, not `identity/` itself, consistent with rule-testing's "no
sleep-based waits" spirit and architecture rule 12's "safe to retry" framing rather than
`identity/` silently retrying on someone else's behalf). If a registered issuer's JWKS endpoint is
unreachable at resolve time (not registration time), resolution fails as `unauthenticated` —
never an unhandled exception/crash, per architecture rule 12 ("port calls must be handled like
remote calls"). This is logged as a resolution failure (Observability below), distinguishable
from a genuinely invalid token by its log detail, but presented identically (`unauthenticated`)
to the caller — knowhow does not leak "your token might be fine but our IdP connection is down"
to an unauthenticated caller.

**Observability:** a failed resolution logs a structured `console.error("identity: oauth
resolution failed", { issuer, clientId, reason })` (never the raw token) — same convention as
existing resolvers. Admin CRUD actions (register/revoke) log a structured `console.info`
after mutation, matching `connectors/webhook`'s and connector-health's existing
after-mutation-logging convention. **Amended (2026-08-14, plan-review finding during
`docs/plans/plan-oidc-machine-credentials.md`):** two real OTel counters,
`identity_oauth_resolution_failures_total` and `identity_oauth_registration_total`, are wired as
part of this feature — the claim below is narrowed to what's still true rather than left
contradicted by the shipped code. No alert *rules or thresholds* on those counters exist, for the
same reason `spec-connector-health.md` gave for the identical decision: "No project-wide HTTP
request logging, log aggregation, or alerting exists today (verified...) — introducing that
infrastructure is out of scope and would be its own cross-cutting PRD." This PRD's structured logs
plus these two counters are the checkable substitute available today (no new audit-log module
either, same precedent) — a real gap relative to a mature production system's alerting, but a
pre-existing one this PRD doesn't introduce and isn't the right place to close.

**Privacy/compliance:** no new category of personal data. `issuer`/`client_id` are operational
metadata about a registered machine integration, not personal data, under the same tenant-RLS
boundary every other `identity`/`accounts` table already uses. Verified claims (`sub`, `iss`,
`aud`) are processed in-memory per-request and never persisted.

**Rollout & release safety:** gated behind a new kill switch, `IDENTITY_OAUTH_ENABLED`, matching
the established per-feature kill-switch convention (`CONNECTORS_WEBHOOK_ENABLED`,
`SEARCH_RERANK_ENABLED`, `WIKI_ANSWER_SYNTHESIS_ENABLED`). Purely additive when on — the existing
`api_key` path is unchanged (Decision 7's shape-based routing leaves every existing API-key token
routed exactly as it is today; this is proven by an explicit backward-compatibility test, see
Phasing Unit 2's acceptance criterion) — and inert when off or when no tenant has registered a
client (no attack surface is exposed by a resolver nothing ever routes to). Rollback is flipping
the flag off; no migration/dual-write concern since `identity.oauth_client` is a wholly new table
with no existing consumer. Before flipping the flag on by default in production, validate against
at least one real external IdP (mirroring `spec-sso.md`'s own "manual real-IdP validation gate"
precedent) — recorded as an Open item for validation below, not blocking the plan/build itself.

## UX & Design

New "OAuth Clients" screen in `packages/admin`, structurally mirroring the existing API Keys
screen (`packages/admin/src/screens/api-keys/ApiKeysScreen.tsx`) with one deliberate divergence:
**there is no shown-once-secret modal**, because knowhow never mints a secret (Decision 2) — this
is a *register* flow, not an *issue* flow.

**Flows:**
- *Initial load*: `Skeleton`/loading `Text` while fetching, matching every existing admin
  screen's convention.
- *Happy path*: admin navigates to "OAuth Clients" (new `NAV_ITEMS` entry in
  `packages/admin/src/shell/AppShell.tsx`) → sees a `Table` (columns: Issuer, Client ID, Access
  level, Status, Last used, Actions) → clicks "Register client" → `RegisterOAuthClientModal`
  (`Modal`/`ModalOverlay`/`ModalPanel role="dialog"`) with `Field`/`FieldLabel` + `Input` for
  **Issuer URL** and **Client ID**, `Field`/`FieldLabel` + `Textarea` for **Access token**
  (Decision 9's proof-of-possession requirement — a real, currently-valid token the admin obtains
  out of band from their own machine client's normal client-credentials exchange against the
  issuer; helper text under the field explains this plainly: "Paste a token your client currently
  gets from this issuer — we verify it, then discard it. It's never stored."), `Field`/
  `FieldLabel` + `Select` for **Access level** (`ACCESS_LEVELS`, same constant the API Keys screen
  already uses) → submits → the "Register client" submit button immediately disables and its
  label swaps to "Registering…" (mirroring `IssueApiKeyModal`'s existing "Issue key" →
  "Issuing…" toggle) for the duration of the request — a required state, not optional, since the
  server runs eager discovery (Decision 3) AND proof-token verification (Decision 9) synchronously
  as part of the request and NFR "Performance" allows up to ~500ms for a cold JWKS fetch, long
  enough that an unindicated wait would read as a stuck/broken form → on success, the created row
  (no secret to hide — the pasted token itself is discarded server-side immediately after
  verification, per Decision 9) is appended directly to the table and the modal closes with a
  success `Toast` — no second "shown-once" modal state, since nothing knowhow-issued needs
  revealing (unlike `IssueApiKeyModal`, whose shown-once state exists to reveal a secret *knowhow*
  minted — this flow never mints one).
- *Register-submit network failure/timeout* (offline, dropped connection, or the request itself
  exceeds a 10-second client-side timeout — double the ~5s server-side JWKS-fetch bound in NFR
  "Reliability," to absorb normal network latency without racing the server's own timeout): the
  submit button re-enables, label reverts to "Register client," and the same inline
  `Alert tone="danger"` used for the discovery-failure case (below) appears with network-failure
  copy ("Couldn't reach the server — check your connection and try again") — no partial/ambiguous
  state, no auto-retry, same manual-retry convention as every other mutating action on this
  screen.
- *First use / empty*: `EmptyState`/`EmptyStateTitle`/`EmptyStateDescription`, matching
  `ApiKeysScreen`'s pattern, pointing at "Register client."
- *Registration-time discovery failure* (unreachable issuer, SSRF-blocked private/internal host,
  malformed `.well-known/openid-configuration`): inline `Alert tone="danger"` **inside the modal**
  naming the specific failure (e.g. "Could not reach the issuer's discovery document" vs. "That
  host isn't allowed"), not a generic error — the admin needs to know whether to fix a typo or
  that their internal IdP genuinely isn't reachable from knowhow. Submit button re-enables for
  another attempt; no auto-retry.
- *Registration-time proof-token verification failure* (Decision 9 — the pasted token's signature
  doesn't verify, or its `iss`/`aud` don't match the Issuer URL/Client ID fields, or it's
  expired): a distinct inline `Alert tone="danger"` ("That token doesn't match this issuer/client,
  or has expired — paste a fresh one"), never conflated with the discovery-failure copy above,
  since the admin's fix is different (get a new token vs. fix the issuer URL). Submit button
  re-enables; no auto-retry.
- *Duplicate `(issuer, client_id)` registration*: a `409`-shaped conflict, surfaced inline in the
  modal ("This client is already registered" — for this tenant or another; the message doesn't
  disclose *which* tenant, to avoid cross-tenant enumeration), not a generic failure.
- *Revoke flow*: identical inline two-step confirm pattern to `ApiKeysScreen` (no modal) — click
  "Revoke" → "Confirm revoke"/"Cancel" → optimistic row patch to `status: "revoked"` → per-row
  inline error + "Retry" on failure, keyed by row id.
- *Error loading the list*: `Alert tone="danger"` + manual "Retry" `Button`, no auto-retry, no
  polling — matches every existing admin screen.
- *Permission-denied*: a `member` never sees "Register client"/"Revoke" controls; a request that
  somehow reaches the mutating endpoints anyway gets a server-side 403 from the CASL gate
  (defense-in-depth, not the primary flow).

**Accessibility:** WCAG 2.1 AA is the explicit conformance target — stated here rather than left
implicit, since (matching `spec-connector-health.md`'s own finding) no such requirement is
documented anywhere in the KnowHow design system's `GUIDE.md` today. Concretely: `Badge` status
always carries text, not color alone; every `Badge` tone used for registration status meets
4.5:1 contrast for normal text / 3:1 for large text/UI components; `Modal` is `aria-modal="true"`
with a labelled dialog and traps/returns focus on close (same locally-implemented requirement
`spec-connector-health.md` placed on its own `Modal` usage, since `@knowhow/ui`'s `Modal` doesn't
implement focus-trap itself); form fields use `Field`/`FieldLabel` associations; focus-visible
outlines are not suppressed on any interactive control, including the submit button's disabled/
loading state (label + disabled state remain legible, not just visually dimmed).

**Responsive:** the table uses the same horizontal-scroll behavior as every other admin table.
The `RegisterOAuthClientModal` follows `@knowhow/ui`'s standard `Modal` responsive behavior (no
bespoke mobile variant introduced); below the 768px breakpoint `spec-connector-health.md`
established for this admin app, every tappable control in this screen — "Register client,"
"Revoke"/"Confirm revoke"/"Cancel," the modal's "Register"/"Cancel" footer buttons — meets the
same 44×44px minimum touch-target size that PRD set as this app's mobile-web baseline, rather
than restating a new one.

**Performance as UX:** the register-submit button's loading state (above) is the concrete
perceived-performance requirement for this screen's one slow, synchronous call — it must appear
within 100ms of click (matching `spec-connector-health.md`'s existing precedent for this app's
button-loading-state responsiveness) so the up-to-~500ms discovery wait always reads as "working,"
never "stuck." Every other interaction on this screen (list load, revoke) is already covered by
NFR "Performance"'s general targets and the Flows above.

**Consistency with KnowHow design system:** reuses, with zero new components:
`Table`/`TableHead`/`TableRow`/`TableCellHead`/`TableCell`, `Badge`, `Button`, `EmptyState`/
`EmptyStateTitle`/`EmptyStateDescription`, `Field`/`FieldLabel`, `Input`, `Select`/`SelectChevron`,
`Modal`/`ModalOverlay`/`ModalPanel`/`ModalHeader`/`ModalBody`/`ModalFooter`, `Alert`, `Stack`,
`Heading`, `Text`.

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owners of `identity/`, `mcp-server/`, `accounts/`, `packages/admin` —
  each gains new ports/use-cases/routes/UI per the Decisions above and must review against
  `docs/rules/architecture.md` before implementation, in particular Decision 1's leaf-dependency
  constraint and Decision 6's port-narrowness.
- **Design sign-off:** no dedicated design function on this project (matches every other spec's
  precedent) — the UX & Design section's design-system conformance is the design bar, reviewed by
  the same engineering sign-off.
- **QA sign-off:** no dedicated QA role — `docs/rules/rule-testing.md`'s pyramid plus this PRD's
  Testing / Key Scenarios section is the checkable substitute; CI passing is the gate.
- **Legal sign-off:** not applicable — no new category of personal data (Privacy/compliance,
  above).
- **Acceptance criterion, feature-level:** an admin registers an OAuth client (issuer + client ID
  + a currently-valid proof-of-possession access token + access tier) for their tenant; a real
  access token minted by that issuer for that client, presented as `Authorization: Bearer <token>`
  to `mcp-server/`, resolves to a `Principal` carrying the registered `tenantId`/`accessLevel` and
  the token's `sub` as `subject`, and a subsequent `knowhow_search` call succeeds; revoking the
  registration causes that same still-unexpired token to be rejected (`unauthenticated`) on its
  very next use; a registration attempt whose proof token doesn't verify against the given
  issuer/client ID is rejected before any row is persisted.

## Phasing / Build Units

1. **`identity/` core: schema, ports, `OAuthResolver`, discovery/JWKS adapter** (Decisions
   1–6, 9) — no dependency. **Risk: high** — this is the first place `identity/` trusts a
   cryptographic verification of a token it didn't itself issue; correctness of Decision 5's
   ordering (lookup-before-fetch, registered-issuer-only JWKS fetch) is security-load-bearing,
   not a routine implementation detail.
   - **Unit acceptance criterion:** unit tests cover valid, expired, wrong-issuer, wrong-audience,
     unregistered-`(issuer, client_id)`, and revoked-registration cases, each resolving exactly as
     Decision 5 specifies; registration's proof-token verification (Decision 9) is covered
     separately — a valid proof token allows persistence, an invalid/mismatched/expired one
     rejects before any row is written; an integration test against a real local HTTP
     discovery/JWKS server (mirroring `accounts/`'s existing pattern for testing `HttpOidcClient`)
     proves the full discovery → JWKS fetch → signature verification chain works against real
     HTTP, not mocks.
2. **`mcp-server/`'s edge routing + composition-root `DispatchingIdentityResolver`** (Decision 7)
   — depends on Unit 1. **Risk: medium** — touches the existing, already-in-production API-key
   auth path; a routing bug here could lock out every existing API-key caller.
   - **Unit acceptance criterion:** a JWT-shaped Bearer token routes to `OAuthResolver`; every
     existing sample API-key token (base64url, no dots) still routes to `ApiKeyResolver`
     unchanged — an explicit regression test proves zero behavioral change to the pre-existing
     path, gated behind `IDENTITY_OAUTH_ENABLED`.
3. **`accounts/` management-plane trio + CASL ability + HTTP routes** (Decision 8) — depends on
   Unit 1 (needs `OAuthClientRegistrar`/`Lister`/`Revoker`). **Risk: low** — follows an
   established, three-times-proven pattern (API key, webhook token, `oidc_config` all did this
   exact wrapper shape already).
   - **Unit acceptance criterion:** an admin can register (issuer + client ID + a valid proof
     token + tier)/list/revoke via the HTTP API; a registration submitted with an invalid or
     mismatched proof token is rejected with no row persisted; a `member`-role request to any of
     the three routes is rejected server-side.
4. **`packages/admin` OAuth Clients screen + nav entry** (UX & Design) — depends on Unit 3.
   **Risk: low** — a close structural mirror of the already-built API Keys screen.
   - **Unit acceptance criterion:** the full register/list/revoke flow works end-to-end in the
     browser per the UX & Design flows above, including the registration-time discovery-failure
     and duplicate-registration error paths.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, minimal e2e. Each
scenario is tagged with the Build Unit it gates.

**Unit (majority):**
- `OAuthResolver.resolve()`: valid token → correct `Principal` (Unit 1); expired token →
  `unauthenticated` (Unit 1); wrong `iss` → `unauthenticated` (Unit 1); wrong `aud`/`azp` →
  `unauthenticated` (Unit 1); unregistered `(issuer, client_id)` → `unauthenticated`, **and no
  JWKS fetch is attempted** (asserted via a spy on the verifier, proving Decision 5's
  lookup-before-fetch ordering) (Unit 1); `status: "revoked"` registration → `unauthenticated`
  (Unit 1); valid token but `TenantResolver` reports not-usable → `tenant_unusable` (Unit 1);
  `credential.kind !== "oauth"` → `unauthenticated` wiring-bug guard (Unit 1); `alg: none`/
  unsigned token → rejected (Unit 1).
- Bearer-token shape routing (Decision 7): a pure function classifying sample base64url API-key
  tokens (zero dots) as `api_key` and sample three-segment JWTs as `oauth` — including an
  adversarial case, a base64url string that happens to contain literal `.` characters if one were
  hand-crafted with fewer/more than 3 segments, confirming the "exactly 3 non-empty segments"
  check (not just "contains a dot") is what's actually implemented (Unit 2).
- `DispatchingIdentityResolver.resolve()` with both underlying resolvers faked at the port
  (rule-testing.md rule 4 — fakes at ports, not at owned types): an `api_key`-kind credential is
  delegated to the faked `apiKeyResolver` and its exact `Resolved` result is returned unchanged;
  an `oauth`-kind credential is delegated to the faked `oauthResolver` likewise — this is the
  concrete backward-compatibility proof the Rollout & Release Safety NFR and Unit 2's acceptance
  criterion both promise, made explicit here rather than left implicit in the shape-classifier
  test above (Unit 2).
- `OAuthClientRegistrar.register()` (Decision 9): a valid proof token matching the given
  issuer/client ID succeeds and persists a row; an invalid signature, a token whose `iss`/`aud`
  don't match the submitted fields, or an expired token each reject with a distinct typed failure
  and **no row is written** — reusing the same `OAuthTokenVerifier` Unit 1 already builds, so this
  is a composition test, not new verification logic (Units 1, 3).
- `OAuthClientStore`/`OAuthClientRegistrar`/`Lister`/`Revoker` behavior against a fake: register
  enforces the `(issuer, client_id)` conflict; list is tenant-scoped; revoke is idempotent (a
  second revoke on an already-revoked row succeeds without error) (Units 1, 3).
- CASL: `manage, "OAuthClient"` — admin allowed, member denied (Unit 3).
- Discovery client: the SSRF guard (`isAllowedHostInProduction`) is invoked and enforced before
  any real network call is attempted, verified via a fake `fetch` (Unit 1). A separate case
  covers the *other* named discovery-failure variant from UX & Design — a syntactically-allowed
  issuer URL whose discovery request times out or returns a non-2xx/malformed
  `.well-known/openid-configuration` body — surfacing the distinct "could not reach the issuer"
  registration failure rather than the SSRF-guard's "that host isn't allowed" one, proving the two
  failure copy variants the UX section requires actually correspond to two distinct, independently
  triggerable code paths (Unit 1).

**Integration (few):**
- `PgOAuthClientStore` against a real Postgres instance — RLS enforced, `UNIQUE(issuer,
  client_id)` constraint enforced at the DB level (Unit 1).
- The discovery/JWKS adapter against a real local HTTP server serving a genuine
  `.well-known/openid-configuration` document and JWKS — proves the discovery → cache → verify
  chain end-to-end against real HTTP, not a mock (Unit 1).
- `accounts/adapters/http` route-level test for the three new endpoints (register/list/revoke),
  real HTTP against a real Postgres-backed `accounts/`/`identity/` wiring (Unit 3).

**E2E (fewest — only the two that genuinely require every real layer together):**
- Real admin registration via `accounts/`'s HTTP API → a real signed JWT (from a locally-served
  test JWKS fixture, mirroring the pattern already used for SSO's own real-IdP validation) →
  presented as `Authorization: Bearer` to `mcp-server/`'s real HTTP edge → a real `knowhow_search`
  call succeeds (Units 1–4, proves the feature-level acceptance criterion end-to-end).
- Revocation takes effect: the same still-unexpired token is rejected on its next call
  immediately after the admin revokes the registration (Units 1, 3–4).

## Required amendments to other specs

- **`spec-identity.md`**: uncomment the `oauth` `Credential` variant (`credential.ts:45`); add
  "(c) OAuth adapter" as a **built** concrete implementation (superseding "designed-for, not
  built"), documenting Decision 5's resolution algorithm; update decision log row 9 ("OAuth/OIDC
  in v1?" → "Yes, machine credentials only — see `spec-oidc-machine-credentials.md`"); resolve
  the "Concrete external IdP/SSO integration" Open Question, pointing at this PRD; Non-goals
  updated to reflect what remains actually deferred (wiki support, token introspection, `scopes`
  population — all still real Non-goals of *this* PRD, not fully closed by it); document the new
  `identity.oauth_client` table and its `SECURITY DEFINER` resolution path alongside the existing
  three credential-store schemas.
- **`spec-mcp-server.md`**: document Decision 7's dual Bearer-token routing (JWT-shaped → oauth,
  else → api_key) as part of "how requests actually reach `mcp-server/`."
- **`spec-accounts.md`**: new dependency-surface entry (the `OAuthClientRegistrar`/`Lister`/
  `Revoker` wrappers), new CASL ability, new HTTP routes — same amendment shape already applied
  for the API-key and webhook-token trios.
- **`spec-modules.md`**: no dependency-graph edge needed. **Confirmed** (closing the item
  previously flagged below as pending validation): `tools/module-graph.json` — the actual
  machine-readable source of truth `boundary-lint-rules.cjs`'s dependency-cruiser rules and
  `tools/build-bundle.mjs`'s self-hosted-bundle check both read — lists only `packages/*` module
  edges (`"identity": ["tenancy"]` today) and contains no entry at all for `net-guards`/`crypto`/
  `framing`/`lazy-load`, despite `wiki`/`accounts`/`connectors-webhook` already depending on one
  or more of them. `identity/` adding `@knowhow/net-guards` and `jose` as direct `package.json`
  dependencies requires no `module-graph.json` change, matching every existing non-module-leaf
  consumer.

## Open items for validation

- **Real external IdP validation before default-on in production** (assumption pending
  validation, mirrors `spec-sso.md`'s own "manual real-IdP validation gate"): this PRD's
  automated tests use a local test JWKS fixture; validate against at least one real IdP (e.g.
  Okta, Auth0, or Keycloak) before flipping `IDENTITY_OAUTH_ENABLED` on by default in production,
  the same manual gate SSO's delivery required.
- **`last_used_at` update mechanics** (Should-priority, deferred as a routine implementation
  call): whether it's updated synchronously on every resolve or via a sampled/async path is left
  to the implementer — not a product decision, since either satisfies the "rotation-cutover
  signal" purpose this field exists for.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Reuse SSO's `OidcClient` by import? | No — `identity/` is a dependency-free leaf; reuse the discovery *algorithm*, not the code, via `@knowhow/net-guards` + `jose` directly |
| 2 | Token validation approach | Local JWKS verification, not introspection — avoids a per-MCP-request network round-trip |
| 3 | Registrations per tenant | Multiple, each with its own `accessLevel` — mirrors the API-key model, not SSO's one-per-tenant `oidc_config` |
| 4 | Tenant/subject resolution | Lookup by registered `(issuer, client_id)`, never a trusted `tenant_id` claim from the token itself |
| 5 | `Principal.scopes` population | Not populated in v1 — no stated requirement; stays reserved per `spec-identity.md`'s existing deferral |
| 6 | Transport scope | MCP server only — `wiki/`'s edge has no branch point for an alternate credential and no stated need |
| 7 | Management UI | Full CRUD parity via `accounts/` + `packages/admin` in v1 — without it, a tenant admin has no way to actually use the feature |
| 8 | Client secret storage | None — knowhow is a resource server only, never itself an OAuth client; removes `@knowhow/crypto` from scope entirely |
| 9 | Bearer-token routing at `mcp-server/`'s edge | JWT-shape heuristic (exactly 3 dot-separated segments) — safe because existing API-key tokens are base64url with no `.` possible |
| 10 | Registration-integrity: does `UNIQUE(issuer, client_id)` alone prevent squatting? | No — added as a `plan-review` finding, not caught during drafting. Registration now requires a proof-of-possession token, verified via the same `OAuthTokenVerifier` Decision 6 already builds, never stored |

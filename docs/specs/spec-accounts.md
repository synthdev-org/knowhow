# Accounts — Technical PRD

**Status: accepted (2026-07-27).** This spec defines `accounts/`, the new module that gives a
company (`tenancy.tenant`) actual human users — registration, login, invitations, and an
admin/member role that gates **management-plane actions only**: inviting/removing teammates,
issuing/revoking API keys, and editing tenant settings. It does **not** touch query-time
authorization — `identity/`'s `Principal { tenantId, accessLevel, subject }` and every
`knowhow_search`/`knowhow_fetch`/`knowhow_related`/wiki code path are untouched by this spec.
That split was a deliberate scoping call (see "Decision log" #1) made before this document was
drafted, to keep the blast radius of a new module contained.

The acceptance pass (2026-07-27) reconciled the proposed draft against the implemented codebase
and closed every open question — see "Decision log" #9–#15 and "Required amendments to other
specs — APPLIED." The two most consequential corrections: `accounts/` reuses `tenancy/`'s
*existing* `TenantProvisioner` port (amended to be idempotent) rather than a new `CreateTenant`
one, and the `accounts` schema is **pinned to the default pool** like `identity/`'s credential
store, because every entry path into this module is a lookup-that-yields-the-tenant.

It implements *within* boundaries other specs have already fixed — it does not re-decide them:

- `spec-modules.md` fixes the shared-module pattern (`tenancy/`, `identity/`) this module follows,
  the data-ownership rule, and the composition-root wiring list. Adding `accounts/` to its module
  list/graph is amendment 3 below (applied).
- `spec-tenancy.md` fixes tenant identity as `tenancy/`'s canonical concern (`tenancy.tenant`:
  `id`, `key`, `name`, `status`, `db_target`) and fixes that every tenant-scoped table gets
  `tenant_id` + RLS. `accounts/` is a new consumer of `TenantResolver` and the first
  *production* caller of the existing `TenantProvisioner`/`ProvisionTenant` management use case
  (originally built so the M2 system E2E could seed a tenant through a public entry point) —
  which this spec amends to be idempotent on `key` (see "Required amendments").
- `spec-identity.md` fixes `identity/` as the owner of query-time `Principal` resolution
  (API-key and wiki-ingress credentials) and explicitly separates that from any human-user model.
  `accounts/` is the first real management-surface caller of the credential-management use cases
  that spec's Non-goals anticipated: `issue` already exists (`ApiKeyIssuer`/`IssueApiKey`);
  `list`/`revoke` are added as sibling narrow ports (see "Required amendments").
- `docs/adr/0004-rbac-library-casl.md` fixes CASL (`@casl/ability`) as the authorization library
  backing the admin/member checks this spec defines.

**Amended by `spec-webhook-connector.md` (decided, 2026-08-03):** `accounts/` gains a third
dependency, `connectors/webhook/` — management-plane CRUD over webhook containers (create/
update/disable) via a new `WebhookContainerAdmin` port — plus three new thin-wrapper use cases
over `identity/`'s new `WebhookTokenIssuer`/`WebhookTokenLister`/`WebhookTokenRevoker` ports,
gated by the same admin-only CASL rules as the existing API-key trio. See "Position and
dependencies," "Authorization model," and Decision log #18–19 below — all updated in place, for
this module was accepted but not yet implemented.

**Amended by `spec-reconciliation.md` (decided, 2026-08-06):** `accounts/` gains a fourth
dependency, `indexing/`'s new `ConflictAdmin` port (a separate, narrower port from
`reconciliation/`'s own `ReconciliationSource`, per architecture rule 14) — three new thin-wrapper
use cases, `ListConflicts` (read, open to any active member — same tier as `ListMembers`),
`DismissConflict` and `RevertResolution` (writes, admin-only). See "Position and dependencies,"
"Authorization model," and the HTTP endpoint table below — all updated in place.

**Amended by `spec-connector-health.md` (decided, applied 2026-08-08):** `accounts/app` gains
five new management-plane wrapper use cases — two read (`GetConnectorHealth`, `GetWebhookHealth`)
and three admin-only mutating (`RetryAccountConnectorSync`, `ClearAccountConnectorQuarantine`,
`RedeliverAccountParkedEvents`) — thin authorize-then-delegate wrappers over
`connectors/runtime/app`'s and `connectors/webhook/app`'s new health/remediation ports, gated by a
new `ConnectorHealth` CASL subject (`read` both roles, `manage` admin-only). `accounts` gains a
fifth dependency, `connectors/runtime/` (`connectors/webhook/` is already a dependency). See
"Authorization model," the HTTP endpoint table below, and Decision log #24–25 — all updated in
place.

**Amended (2026-12-25): SSO removed from this repo.** Per-tenant OIDC single sign-on (`spec-sso.md`, deleted; recoverable from git history, commit `297a3b2`) is an enterprise plugin that lives outside this repository. Login here is email + password only. Everything below that mentions SSO, `sso_required`, `sso_enforced`, OIDC login, the `oidc` method, `ACCOUNTS_SSO_ENABLED` or the SSO onboarding wizard describes behaviour that no longer exists in this repo. What changed in code: `AuthenticationMethod` stays as a password-only seam; `Login`/`AcceptInvitation` have no `sso_required` outcome; the invite link always requires an allowed email domain (SSO-configured tenants were the only exception); the first-run setup wizard (`/admin/setup`) is gone, a claim goes straight to `/admin`. The `accounts.oidc_config`, `oidc_identity` and `oidc_login_attempt` tables and their migrations stay in place, unused (migrations are append-only). `accounts.user.password_hash` stays nullable and `joined_by_link` stays, for the same reason. The machine-credential OIDC in `identity/` (`spec-oidc-machine-credentials.md`) is unaffected.

**Amended (2026-12-25, SSO plugin seam):** SSO returns as an optional enterprise plugin behind two ports (`docs/specs/spec-tier1-sso-extraction-port.md`, `docs/adr/0009`). `accounts/` re-gains `LoginResult`/`AcceptInvitationResult` `sso_required` (from `SsoLoginPort.isSsoEnforced`, checked only after the password verified), invite-link preview `method: "sso"`, join `sso_required` (`isSsoConfigured`, checked before the join) and join `joined_sign_in_required` (the same check re-run after the member row commits; HTTP 202, account created, no session), the invite-link domain-claim check (`isDomainClaimedByOtherTenant`), the routes `GET /login-method`, `GET /sso/callback`, `GET/POST/PUT /sso-config` and `POST /sso-config/disable` (always mounted; no-op answers without a plugin), the CASL subject `SsoConfig` (read: admin and member, manage: admin), `InvitationRepository.provisionSsoUser`, and the `CompleteSsoLogin` use case (just-in-time user creation, identity link, `mintSession`). `accounts.user` still has exactly one writer. The `accounts.oidc_*` tables stay unused.

**Amended by `spec-sso.md` (removed; see git history) (decided, implemented 2026-08-11):** `Login`'s public contract gains a
pluggable `AuthenticationMethod` seam it now dispatches through internally (email+password remains
the only method this spec itself defines — see `spec-sso.md`'s domain model for the `oidc` method
it adds inside `accounts/`'s own boundary, not `identity/`'s). Two amendments to this spec's own
domain model: `User.passwordHash` becomes `string | null` (a JIT-provisioned SSO user has none),
and `Login`'s `LoginResult` gains an additive `sso_required` failure reason (a correct password for
a tenant whose SSO is enforced). No change to `accounts/`'s own schema, ports, or authorization
model beyond these two — `spec-sso.md` owns its own `oidc_config`/`oidc_identity`/
`oidc_login_attempt` tables and use cases entirely within `accounts/`'s existing module boundary.
See "Domain model" below and Decision log #3, superseded.

**Amended by `docs/plans/plan-complete-wiki.md` (decided, applied 2026-08-12):** `accounts/` gains
a sixth dependency, `wiki/` — management-plane CRUD over a tenant's Confluence export
configuration (create/update/disable) via a new `ConfluenceExportConfigAdmin` port, plus three new
thin-wrapper use cases (`create`/`update`/`disable-wiki-confluence-export-config.ts`) gated by a
new `manage WikiConfluenceExportConfig` CASL rule. Same "accounts/ gains a wrapper over another
module's admin port" shape `spec-connector-health.md`'s amendment above already established for
`connectors/runtime/` and `connectors/webhook/`'s own admin/health ports — `WikiConfluenceExportConfig`
follows the identical admin-only, no-own-logic pattern `WebhookContainer`/`WebhookToken` already use.
The API token never appears in any response (`toConfluenceExportConfigDto` returns `hasApiToken:
boolean`, mirroring `toWebhookContainerDto`'s `hasSigningSecret` convention exactly). See "Position
and dependencies," "Authorization model," and Decision log #26 below — all updated in place.
**Implemented**: `accounts/app`'s three thin wrappers
(`create`/`update`/`disable-wiki-confluence-export-config.ts`), the `manage
WikiConfluenceExportConfig` CASL rule (`accounts/domain/authorization.ts`), and
`accounts/adapters/http/wiki-export-handlers.ts` are all built, alongside `wiki/`'s own
`ConfluenceExportConfigAdmin` implementation and export job (`docs/plans/plan-complete-wiki.md`,
all six phases landed).

**Amended by `spec-oidc-machine-credentials.md` (decided, implemented 2026-08-14):** `accounts/app`
gains `RegisterAccountOAuthClient`/`ListAccountOAuthClients`/`RevokeAccountOAuthClient` — thin
`assertCan(ability, "manage", "OAuthClient")`-then-delegate wrappers over `identity/`'s new
`OAuthClientRegistrar`/`OAuthClientLister`/`OAuthClientRevoker` ports, same shape as the existing
`IssueAccountApiKey`/`ListAccountApiKeys`/`RevokeAccountApiKey` trio. New CASL ability `can('manage',
'OAuthClient')`, admin-only, added alongside the existing `manage`, `'ApiKey'`/`'WebhookContainer'`/
`'WebhookToken'`/`'OidcConfig'`/`'WikiConfluenceExportConfig'` block. New routes on
`accounts-http-server.ts`: `GET/POST /api/accounts/oauth-clients`, `DELETE
/api/accounts/oauth-clients/:id` — same shape as the existing `/api/accounts/api-keys` trio, with
`POST` additionally requiring the proof-of-possession token in the request body
(`spec-oidc-machine-credentials.md` Decision 9), never persisted or echoed back. See "Position and
dependencies," "Authorization model," the HTTP endpoint table below, and Decision log #27 — all
updated in place. **Implemented**: all three thin wrappers, the `manage OAuthClient` CASL rule,
and the three new HTTP routes are built, alongside `identity/`'s `OAuthResolver`/
`JwksOAuthTokenVerifier`/`PgOAuthClientStore` and `packages/admin`'s OAuth Clients screen
(`docs/plans/plan-oidc-machine-credentials.md`, all four phases landed).

**Amended by `spec-llm-usage-dashboard.md` (decided, implemented 2026-08-24):** `accounts/`
gains an eighth dependency, `llm-usage/` — four thin read-only wrapper use cases,
`GetLlmUsageSummary`/`GetLlmTotalCost`/`ListLlmUsageEntries`/`ExportLlmUsageCsv`, each a thin
`assertCan(ability, "read", "LlmUsage")`-then-delegate wrapper over `llm-usage/app`'s
`GetUsageSummary`/`GetTotalCost`/`ListUsageEntries` (`ExportLlmUsageCsv` wraps `ListUsageEntries`
too, cursor-following it internally and formatting each page as CSV — no fifth `llm-usage/app` use
case). Same "accounts/ gains a thin wrapper over another module's read port" shape
`spec-connector-health.md`'s amendment above already established, but simpler: unlike
`ConnectorHealth`, this feature has no mutating half at all — new CASL subject `LlmUsage` carries
only `can('read', 'LlmUsage')` (unconditional, **both** roles — cost visibility is a shared
operational concern, not admin-only), no corresponding `manage` rule exists or is planned. New
routes on `accounts-http-server.ts`: `GET /api/accounts/llm-usage/summary`, `GET
/api/accounts/llm-usage/total-cost`, `GET /api/accounts/llm-usage/entries`, `GET
/api/accounts/llm-usage/entries/export.csv` — the first three unrate-limited (a single bounded
query each — ≤90-day range, ≤50-row page, the latter enforced server-side independent of what any
caller requests); `export.csv` is the one exception, gated by a new tenant-scoped
`LLM_USAGE_EXPORT_TENANT_LIMIT` bucket (capacity 5, refill 1/60s) — a *self-inflicted* repeated-
request resource-exhaustion risk against knowhow's own Postgres, a different threat model from
`CONNECTOR_ACTION_TENANT_LIMIT`'s third-party-load rationale, so a new bucket rather than reuse.
See "Authorization model," the HTTP endpoint table below, and Decision log #29 — all updated in
place. **Implemented**: all four thin wrappers, the `LlmUsage` CASL rule
(`accounts/domain/authorization.ts`), `accounts/adapters/http/llm-usage-handlers.ts`'s four routes,
and `LLM_USAGE_EXPORT_TENANT_LIMIT` (`accounts/adapters/http/rate-limiter.ts`) are all built,
alongside `llm-usage/app`'s new `ListUsageEntries` use case (`spec-llm-observability.md` amendment
item 6) and `packages/admin`'s `/admin/llm-usage` screen (`docs/plans/plan-llm-usage-dashboard.md`,
all seven work packages landed).

**Amended (2026-12-23, `spec-agent-notes.md`, `docs/plans/plan-agent-notes.md` (removed; see git history) Phase 0; proposed, not
built):** `accounts/app` gains four management use cases over `identity/`'s new agent-key trio
(`AgentKeyIssuer`/`AgentKeyLister`/`AgentKeyRevoker`/`AgentKeyRevokeAll`, the existing
`accounts/ -> identity/` edge): `IssueAgentKey`, `ListAgentKeys`, `RevokeAgentKey`,
`RevokeAllAgentKeysForUser`, thin authorize-then-delegate wrappers like `IssueWebhookToken`.
Routes under `/api/accounts/agent-keys`; CASL subject `AgentKey` (members `create/read/revoke`,
admins `manage`, granted through the existing `defineAbilityFor(role)`, which is not widened);
**ownership is enforced in the use case** (a member may list or revoke only rows with
`ownerUserId === actor.userId`; admins list and revoke any); `IssueAgentKey` passes the member's
display name to identity at issue (spec-agent-notes.md D14) and is rate-limited by a per-tenant
issue bucket mirroring `webhookTokenIssueTenant`. `RemoveMember` gains the revoke-all call (see
"The 'last admin' invariant" and Decision log #32), and `packages/admin` gains an "Agent keys"
screen reusing the `ApiKeysScreen` pieces. See "Authorization model," the HTTP endpoint table
below and Decision log #32.

**Amended by `spec-manage-confluence-index.md` (decided, implemented 2026-08-27):** `accounts/app`
gains one new thin wrapper use case, `GetConfluencePageReport`, composing **two** cross-module
ports at the application boundary — `connectors/runtime/app`'s new `ListDocumentStatus` and
`indexing/app`'s new `GetDocumentSummaries` — the first `accounts/app` file to do so (every prior
health/usage wrapper above is single-port). It reuses the existing `read('ConnectorHealth')` CASL
ability rather than introducing a new subject (both roles are already granted it unconditionally,
so behavior is identical either way; revisit only if the two resources' visibility ever needs to
diverge). Merge happens in application code by `sourceId`, omitting (not erroring on) a status row
whose matching document was deleted from `indexing/` between the two reads; if `GetDocumentSummaries`
itself throws or times out, the error propagates to the existing handler-level catch-all rather than
degrading to a partial result — the two ports are handled as if either could fail independently
(architecture rule 12). New route on `accounts-http-server.ts`: `GET /api/accounts/confluence-pages`,
registered immediately after the connector-health block, parsing `cursor`/`limit`/
`needsAttentionOnly`/`search` query params — unrate-limited, same posture as every other read-only
management-plane route (Decision #25's rationale doesn't apply: no third-party load, no
self-inflicted Postgres-exhaustion risk beyond what `ListConnectorHealth`/`ListLlmUsageEntries`
already accept). See "Authorization model," the HTTP endpoint table below, and Decision log #31 —
all updated in place. **Implemented**: `GetConfluencePageReport`, the route, and `indexing/app`'s
`GetDocumentSummaries` (via a new, separate `DocumentSummaryReader` port — not a widening of the
existing `DocumentStore`) are all built, alongside `connectors/runtime`'s `ListDocumentStatus`/
`connector_document_status` and `packages/admin`'s "Confluence Pages" screen
(`docs/plans/plan-manage-confluence-index.md`, WP1–WP4 landed; WP5 explicitly deferred).

**Amended (2026-08-03): the deferred transport is now scoped.** This spec's own Non-goals
deferred "Any HTTP/UI transport... separate, later work"; that work is now scoped by
`docs/plans/plan-management-plane.md` and decided here rather than left implicit further.
`accounts/` gains its first transport adapter, `adapters/http` — a thin REST/JSON layer over
every `accounts/app` use case (including the webhook-container ones just
amended above), authenticated by the opaque `Session` this module's domain already models. See
"HTTP transport (`adapters/http`)" below, `docs/adr/0005-admin-webapp-package.md` for the
consuming webapp's package shape, and Decision log #20–23.

## Problem

Every accepted spec in this repo assumes `tenant_id` and `access_level` arrive already resolved —
`spec-identity.md` built the machinery for that, for *machine* callers (an MCP API key) and a
*fixed-tier* wiki ingress. None of that machinery has any concept of an individual named person who
belongs to a company, can log in, and has more or less authority over that company's account than
a colleague does. Concretely, nothing today can answer:

- "A company signs up — who is its first user, and how do they get in?"
- "That user wants to add three teammates — how do the teammates get an account, and does everyone
  get the same authority?"
- "One of those teammates should be able to issue and revoke `mcp-server` API keys and change the
  company's settings; the others shouldn't — where is that gate?"

`identity/`'s `accessLevel` doesn't answer this — it's a per-credential *content-sensitivity* tier
(`public`/`internal`/.../`confidential`), resolved once per API key, with no notion of the human
behind it. `tenancy/`'s Non-goals explicitly deferred "a UI or API for tenant CRUD... a management
surface is a separate concern for whenever one is needed." This spec is that surface's backend.

## Position and dependencies

**New module `accounts/`**, sitting beside `identity/` in the dependency graph — a leaf like
`identity/`, depending on `tenancy/` for tenant resolution/provisioning, on `identity/` for
credential-management ports, on
`connectors/webhook/` (since `spec-webhook-connector.md`) for webhook-container administration
(`WebhookContainerAdmin`), on `indexing/` (since `spec-reconciliation.md`) for conflict
admin visibility/reversal (`ConflictAdmin`: list/dismiss/revert), on `wiki/` (since
`docs/plans/plan-complete-wiki.md`) for Confluence export configuration administration
(`ConfluenceExportConfigAdmin`: create/update/disable), and — since
`spec-oidc-machine-credentials.md` — an eighth wrapper trio over `identity/`'s new
`OAuthClientRegistrar`/`OAuthClientLister`/`OAuthClientRevoker` ports (no new module dependency —
`identity/` is already a dependency). Still
depended on by nothing else in `spec-modules.md`'s graph (no future consumer needs `accounts/`'s
own port; it's a top-level entry point for whatever transport calls it, matching `identity/`'s
"transports call in" shape rather than a shared-leaf service other domain modules reach
through).

```
                 tenancy/  (ports: TenantResolver; TenantProvisioner — amended
                    ▲       to be idempotent on `key`, see amendments)
                    │ usability + provisioning
                 identity/ ◄────────────────────── accounts/
             (ports: ApiKeyIssuer,                  (app: account-management
              WebhookTokenIssuer — existing;         use cases)
              ApiKeyLister/Revoker,                         │
              WebhookTokenLister/Revoker — new,             │
              see amendments; IdentityResolver              │
              unchanged)                                    ▼
                    ▲                                connectors/webhook/
      (unchanged) mcp-server/, wiki/adapters/http     (port: WebhookContainerAdmin —
                                                        create/update/disable;
                                                        spec-webhook-connector.md)
                                                       indexing/
                                                        (port: ConflictAdmin —
                                                        list/dismiss/revert;
                                                        spec-reconciliation.md)
```

```
accounts/
  domain/     User, Invitation, Session, PasswordReset value objects;
              Role ('admin' | 'member'); the CASL-based authorization rules (pure logic,
              no port — see "Authorization model"); UserRepository, InvitationRepository,
              SessionStore, PasswordResetRepository (driven ports, accounts/app calls out);
              PasswordHasher, SecureTokenGenerator, EmailSender (driven ports, pluggable —
              see "Design principles"). TenantResolver/TenantProvisioner (tenancy/'s public
              ports), ApiKeyIssuer/ApiKeyLister/ApiKeyRevoker and
              WebhookTokenIssuer/WebhookTokenLister/WebhookTokenRevoker, and
              OAuthClientRegistrar/OAuthClientLister/OAuthClientRevoker (identity/'s public
              ports — the webhook-token trio per spec-webhook-connector.md, the OAuth-client trio
              per spec-oidc-machine-credentials.md),
              WebhookContainerAdmin (connectors/webhook's public port, create/update/disable —
              spec-webhook-connector.md), and ConflictAdmin (indexing/'s public port,
              list/dismiss/revert — spec-reconciliation.md) are consumed across the module
              boundary, same as identity/ consumes TenantResolver today.
  app/        RegisterAccount, Login, Logout, InviteMember, AcceptInvitation, ListMembers,
              ChangeRole, RemoveMember, RevokeInvitation, RequestPasswordReset, ResetPassword,
              IssueApiKey/ListApiKeys/RevokeApiKey (thin wrappers that authorize, then call
              identity/'s corresponding port),
              CreateWebhookContainer/UpdateWebhookContainer/DisableWebhookContainer (thin
              wrappers over connectors/webhook's WebhookContainerAdmin port),
              IssueWebhookToken/ListWebhookTokens/RevokeWebhookToken (thin wrappers over
              identity/'s WebhookToken trio) — all six gated the same way as the API-key
              trio, spec-webhook-connector.md — ListConflicts/DismissConflict/
              RevertResolution (thin wrappers over indexing/'s ConflictAdmin port —
              ListConflicts open to any active member like ListMembers;
              DismissConflict/RevertResolution admin-only — spec-reconciliation.md), and
              RegisterAccountOAuthClient/ListAccountOAuthClients/RevokeAccountOAuthClient
              (thin wrappers over identity/'s OAuthClient trio, gated the same way as the
              API-key trio — spec-oidc-machine-credentials.md).
  adapters/
    postgres/ UserRepository, InvitationRepository, SessionStore, PasswordResetRepository
              implementations — owns the `accounts` schema exclusively.
    crypto/   PasswordHasher (argon2id — see "Design principles"), SecureTokenGenerator.
    http/     REST/JSON transport over accounts/app's use cases — see "HTTP transport
              (adapters/http)" below (added by the management-plane transport amendment,
              2026-08-03).
```

A transport adapter is now in scope for this module — see "HTTP transport (`adapters/http`)"
below. (Superseded: the original draft's "No transport adapter is built in this spec" — see
Non-goals, amended.)

## Design principles

1. **Management-plane authorization only; query-time access is untouched.** `accounts/` never
   appears in the `mcp-server`/`wiki` request path and never produces or modifies a
   `query_context`. Its entire job is gating calls like "invite a teammate" and "revoke this API
   key," not "what can this search result show." This is the single most load-bearing scoping
   decision in this spec (Decision log #1) — revisiting it later is a new spec, not an amendment.
2. **Role is binary and coarse on purpose.** `Role = 'admin' | 'member'` — no custom roles, no
   per-permission grants, in v1. CASL is adopted (`docs/adr/0004`) specifically because it doesn't
   foreclose finer-grained rules later, but v1 ships the two-role model only; see Non-goals.
3. **Authorization rules are pure domain logic, not a port.** There is exactly one implementation
   of "what can an admin/member do" — CASL ability definitions living in `accounts/domain`. Per
   `docs/rules/architecture.md`'s "apply DDD, don't cargo-cult it": a port/adapter pair is for
   swappable infrastructure or multiple real implementations; there is no plausible second
   "authorization engine" here, so this is a plain function (`defineAbilityFor(role)`), unit-tested
   directly, not hidden behind an interface.
4. **Credentials are stored hashed, sessions are opaque and revocable — reusing `identity/`'s
   pattern, not inventing a new one.** Passwords are hashed (never stored/logged in plaintext,
   same rule `identity.api_key.key_hash` already established); sessions are opaque bearer tokens,
   hashed at rest, looked up by hash — **not JWTs** (see Decision log #4 for why revocability, not
   statelessness, is the deciding property here).
5. **Every cross-module write is idempotent-safe to retry (architecture rule 12).**
   `RegisterAccount` spans two modules' data (a `tenancy.tenant` row and an `accounts.user` row)
   with no shared transaction (rule 9 forbids that). It is designed so a retry after a partial
   failure completes the operation rather than duplicating it — see "Registration and the
   two-module write."
6. **`accounts/` does not duplicate `identity/`'s or `tenancy/`'s enforcement.** Tenant status
   (`active`/`suspended`/`offboarding`) is checked by composing `tenancy/`'s `TenantResolver`,
   exactly as `identity/` already does — never re-implemented or cached locally.

## Domain model

```typescript
// accounts/domain — plain data only, no HTTP/framework/DB types (architecture rule 4).

type Role = 'admin' | 'member'

interface User {
  id: string                // accounts.user.id
  tenantId: string          // tenancy.tenant.id — one tenant per user (Decision log #2)
  email: string             // globally unique across ALL tenants — see "Login and the
                             // bootstrapping subtlety" for why this can't be per-tenant-unique
  passwordHash: string | null // never crosses accounts/'s own boundary in plaintext; null for a
                             // JIT-provisioned SSO user with no password of their own — see
                             // spec-sso.md's AuthenticationMethod seam and R14
  role: Role
  status: 'active' | 'suspended'   // no 'invited' status — a user row exists only once an
                                    // invitation is accepted with a password (Decision log #12)
  createdAt: string
  updatedAt: string
}

interface Invitation {
  id: string
  tenantId: string
  email: string
  role: Role                 // the role the invitee will hold once accepted
  invitedByUserId: string
  tokenHash: string           // opaque invite token, hashed at rest — same pattern as sessions
  status: 'pending' | 'accepted' | 'revoked' | 'expired'
  expiresAt: string
  createdAt: string
}

interface Session {
  id: string
  userId: string
  tenantId: string
  tokenHash: string
  createdAt: string
  expiresAt: string
  revokedAt: string | null   // set on logout, on RemoveMember, or on a role/status change
                             // an operator wants to force-reauthenticate
}

interface PasswordReset {
  id: string
  tenantId: string
  userId: string
  tokenHash: string           // single-use opaque token, hashed at rest — same pattern again
  status: 'pending' | 'used' | 'expired'
  expiresAt: string
  createdAt: string
}

// Driven ports (accounts/app calls out); each has exactly one adapter, defined per design
// principle 3's guidance where a real second implementation is plausible (hashing algorithm,
// token entropy source, email delivery), not where it isn't (there is no second "user
// repository" — those ports exist as ports because they are infrastructure seams, per the
// standard adapter pattern, not because a second implementation is expected).

interface PasswordHasher {
  hash(plaintext: string): Promise<string>
  verify(plaintext: string, hash: string): Promise<boolean>
}

// Mirrors connectors/runtime's RandomSource (spec-connectors.md's backoff-jitter fix) — same
// reasoning: rule-testing rule 6 forbids non-deterministic values in tests, so token generation
// is injected, not called via a bare crypto.randomBytes() at the call site.
interface SecureTokenGenerator {
  next(): string             // a high-entropy opaque token; production wraps crypto.randomBytes
}

interface EmailSender {
  send(to: string, template: 'invitation' | 'password_reset', data: Record<string, string>): Promise<void>
}
```

**Naming convention:** follows `spec-tenancy.md`'s normative split — `tenantID` (capital `ID`) on
bare positional parameters (`inviteMember(tenantID: string, ...)`), `tenantId` (lowercase `d`) on
named DTO fields (`User.tenantId`, `Session.tenantId` above).

## Authorization model (CASL)

Per `docs/adr/0004-rbac-library-casl.md`, ability rules are built once per request from the acting
user's `role` and checked before every mutating use case:

```typescript
// accounts/domain/authorization.ts — plain logic, unit-tested directly (design principle 3).

import { AbilityBuilder, createMongoAbility } from '@casl/ability'

function defineAbilityFor(role: Role) {
  const { can, build } = new AbilityBuilder(createMongoAbility)
  can('read', 'Member')                       // any active member can list teammates
  can('read', 'TenantSettings')               // any active member — informational, not a
                                               // mutation, unlike 'manage' below
  can('read', 'FactConflict')                 // any active member — ListConflicts
                                               // (spec-reconciliation.md); same tier as
                                               // TenantSettings above, visibility not action
  can('read', 'ConnectorHealth')               // any active member — GetConnectorHealth/
                                               // GetWebhookHealth (spec-connector-health.md);
                                               // same visibility-not-action tier as the two
                                               // 'read' rules above. Reused as-is (no new
                                               // subject) by GetConfluencePageReport
                                               // (spec-manage-confluence-index.md)
  can('read', 'LlmUsage')                      // any active member — GetLlmUsageSummary/
                                               // GetLlmTotalCost/ListLlmUsageEntries/
                                               // ExportLlmUsageCsv (spec-llm-usage-dashboard.md);
                                               // same visibility-not-action tier as the 'read'
                                               // rules above — no corresponding 'manage' rule
                                               // exists, since nothing in this feature mutates
  can(['create', 'read', 'revoke'], 'AgentKey') // any active member, own keys only: the
                                               // ownerUserId check lives in the use case,
                                               // not here (spec-agent-notes.md D13)
  can('read', 'IndexingPolicy')               // any active member — GetIndexingPolicies/
                                               // GetTenantIndexingDefault (spec-indexing.md,
                                               // "Container indexing policy"); which containers
                                               // are kept away from LLMs is informational
  if (role === 'admin') {
    can('invite', 'Member')
    can('changeRole', 'Member')
    can('remove', 'Member')
    can('manage', 'ApiKey')                    // issue/list/revoke identity/ credentials
    can('manage', 'WebhookContainer')          // create/update/disable connectors/webhook
                                                // containers (spec-webhook-connector.md)
    can('manage', 'WebhookToken')              // issue/list/revoke identity/ webhook tokens
                                                // (spec-webhook-connector.md)
    can('manage', 'AgentKey')                  // list/revoke ANY member's agent keys
                                                // (spec-agent-notes.md, 2026-12-23)
    can('manage', 'TenantSettings')
    can('dismiss', 'FactConflict')              // DismissConflict (spec-reconciliation.md)
    can('revert', 'FactConflict')               // RevertResolution (spec-reconciliation.md)
    can('manage', 'IndexingPolicy')             // SetContainerIndexingPolicy/
                                                 // DeleteContainerIndexingPolicy/
                                                 // SetTenantIndexingDefault
                                                 // (spec-indexing.md, "Container indexing policy")
    can('manage', 'ConnectorHealth')            // RetryAccountConnectorSync/
                                                 // ClearAccountConnectorQuarantine/
                                                 // RedeliverAccountParkedEvents
                                                 // (spec-connector-health.md)
    can('manage', 'WikiConfluenceExportConfig') // create/update/disable wiki/'s Confluence
                                                 // export config (docs/plans/
                                                 // plan-complete-wiki.md Phase 4)
    can('manage', 'OAuthClient')                // register/list/revoke identity/'s OAuth
                                                 // machine-credential clients
                                                 // (spec-oidc-machine-credentials.md)
  }
  return build()
}
```

Every mutating `accounts/app` use case takes the acting user's `role` (resolved from their
`Session` → `User` lookup, never caller-claimed — the same "never caller-supplied" discipline
`spec-tenancy.md`/`spec-identity.md` apply to `tenant_id`/`access_level`), builds the ability, and
throws a typed `Forbidden` error before touching any repository if the check fails. This keeps the
check at the `app` layer (orchestration), not scattered into `adapters/` or a future transport.

**The "last admin" invariant.** Nothing above stops a tenant's only admin from
demoting themselves or being removed, leaving a company that can never invite/manage again. This
is a domain invariant, not a CASL rule (CASL answers "can this role do X in general," not "would
this specific action leave the tenant with zero admins"): `ChangeRole` and `RemoveMember` both
count the tenant's other active admins before proceeding and throw a typed `LastAdminError` if the
target is the only one. Decided as a hard error (forcing an explicit successor) rather than
silent auto-promotion of another member, since an unannounced role change is the more surprising
failure mode of the two (Decision log #7).

**Amended (2026-12-27, `spec-shared-memory.md` R15, `plan-agent-memory.md` Phase 0; proposed, not built) — private notes and
the key screen.** `RemoveMember` also deletes the removed member's `private` notes: a hook in
`remove-member.ts` beside `revokeAgentKeys`, through a new purge port (`PrivateNotePurger`, owned by
`agent-notes/`, wrapped like the key revoker, optional so existing tests stay valid). It runs
independently of the key and session revokes (all attempted, all settle, then rethrow), is
idempotent so a repeated removal finishes it, and a failure is counted
(`private_note_purge_failed_total`, same shape as `agent_key_revoke_all_failures_total`) and logged
with `failed_step` (`purge`, `keys`, `sessions`); success logs `deleted_count` and adds to
`memory_member_removal_private_deleted_total` and `agent_notes_member_purge_duration_seconds`
(register: `spec-shared-memory.md` finding 11; `memberId` in logs only, never a label).
The agent-key screen shows each key's `memory_write` capability. *(Amended 2026-12-27, P2-01: the capability is chosen at issue time, default off (read-only), and is not editable afterwards; a different capability means issuing a new key. `spec-shared-memory.md` Phase 2 decision 3.)*

**Amended (2026-12-23, `spec-agent-notes.md` R9a, plan Phase 0) — `RemoveMember` and agent keys.**
`RemoveMember` runs `updateStatus` (suspended) **first** (the last-admin check is atomic inside
it, so a refused removal leaves keys untouched), then revokes all of the user's agent keys
(`RevokeAllAgentKeysForUser`, idempotent) and revokes sessions. The key revoke-all and the
session revoke run **independently**: both are attempted, both settle, then any failure is
rethrown, so a key-revoke failure can never leave a removed member's session alive. A failed
revoke-all is returned to the admin as an error saying the removal must be repeated (the
operation is idempotent), counted (`agent_key_revoke_all_failures_total`) and logged; the 90-day
key expiry is the backstop. The key revoker is an optional dependency so existing `RemoveMember`
tests stay valid. `IssueAgentKey` **commits the insert, then re-checks** that the user is still
active and revokes the new key if not, closing the race where a late issue outlives revoke-all
(an integration test interleaves two connections; the key still ends revoked). Status paths
audited 2026-12-23: `RemoveMember` is the only `accounts/app` path that sets a status other than
`active` (`updateStatus(..., "suspended")`; `RevokeInvitation` touches invitations, not users);
any future path that does so must make the same revoke-all call. There is no resolver-side
user-status check (rule 11).

## Registration and the two-module write

`RegisterAccount(companyKey, companyName, adminEmail, adminPasswordPlaintext)` creates a
`tenancy.tenant` row and an `accounts.user` row (role `admin`, status `active`) — **two modules'
data, no shared transaction** (architecture rule 9). Made idempotent-safe (rule 12/design principle 5)
by keying on `companyKey` (the same slug `tenancy.tenant.key` already exists for request-time
tenant resolution, per `spec-tenancy.md`'s schema):

1. Call `tenancy/`'s `TenantProvisioner` port (amended by this spec — see "Required
   amendments"). If `key` already exists, it returns the *existing* tenant's row rather than
   erroring — never a duplicate row, never a mutated `name`/`status` — **and reports
   `created: false`**; under concurrency, exactly one of N racing calls for the same `key`
   observes `created: true`.
2. **If step 1 reported `created: false`, fail with the typed `AlreadyRegistered` error** —
   registration only ever proceeds for a tenant THIS call created. *Security amendment
   (2026-07-27):* the original design instead allowed registration whenever the tenant had no
   active user yet; that let any tenant with zero active users (ops-provisioned, pre-`accounts/`,
   or a crashed partial registration) be claimed as admin by a stranger who knew the `key`
   (dormant-tenant takeover), and let two concurrent registrations for the same key both pass the
   "no users yet" read and become co-admins. The `created` flag is the enforcement; a
   read-then-write user-count check must never be.
3. Create the `accounts.user` admin row for that `tenantId`. If `adminEmail` is already
   registered under a *different* tenant, this step fails with a typed `EmailAlreadyInUse` error
   (one tenant per user, Decision log #2; email is globally unique).
A retry after full success correctly rejects via the `AlreadyRegistered` path above, before
step 3 is ever reached again. A crash between step 1 and step 3 (tenant created, user never
persisted) leaves an orphaned, user-less tenant whose key can never be registered again through
this use case — the step-2 guard rejects the retry too. **Accepted availability wart, decided
deliberately (security amendment above):** the original self-healing retry was exactly the
takeover/race hole; recovery is an ops action (delete the orphaned `tenancy.tenant` row), not a
weakening of the guard.

## Invitations, login, password reset, and the bootstrapping subtlety

Same structural problem `spec-identity.md` solved for API-key resolution: **looking a credential up
is what tells you the tenant**, so the lookup can't presuppose a tenant context (`app.tenant_id`
unset, RLS's default policy fails closed).

**Forward reference (`spec-sso.md`):** `Login`'s password check below is internally one of two
implementations behind a pluggable `AuthenticationMethod` seam — the other, `oidc`, is a second
credential kind added entirely within `accounts/`'s own boundary by `spec-sso.md`, not a change to
`Login`'s public contract. `Login` additionally rejects with `sso_required` (never
`unauthenticated`) when the resolved user's tenant enforces SSO; see `spec-sso.md`'s Design
Principle 1 and Requirements R1/R12 for the seam's shape and the enforcement rule.

- **`Login(email, password)`** looks `email` up — this is why `accounts.user.email` is **globally
  unique across every tenant**, not unique-per-tenant: a per-tenant-unique email would need the
  tenant already known to disambiguate, which is exactly the value login is trying to produce.
  Goes through a `SECURITY DEFINER` function (`accounts.resolve_user_by_email(email TEXT)`),
  identical in shape to `identity.resolve_api_key` — the resolution DB role has no direct `SELECT`
  on `accounts.user`, only `EXECUTE` on this function, so it can't enumerate the table. On a
  password mismatch or missing row, returns a uniform `unauthenticated` (never "no such email,"
  which would leak account existence).
- **`InviteMember` / `AcceptInvitation`.** `InviteMember` creates only an `accounts.invitation`
  row and sends the invite email — **no `accounts.user` row exists until acceptance** (Decision
  log #12; a user row requires a password hash, which the invitee hasn't chosen yet).
  `AcceptInvitation(token, password)` resolves `token` via
  `accounts.resolve_invitation_by_token(token_hash BYTEA)` — same `SECURITY DEFINER` reasoning,
  same pattern — then, in one transaction, marks the invitation `accepted` (only if it is still
  pending, unexpired and the newest one for the email) and creates the user row (`role` from the
  invitation, status `active`), so a concurrent revoke or re-invite yields no user. If the invitee's email is by then registered under any tenant
  (including a second tenant racing the same email), acceptance fails with the same typed
  `EmailAlreadyInUse` error registration uses; the invitation stays `pending` until it expires or
  is revoked. **One pending invitation per email and tenant (2026-12-16):** `InviteMember` revokes
  every earlier pending invitation for the same email (case-insensitive) in the same transaction as
  the insert, so a re-invite replaces the role and the old link stops working. Revoking or accepting
  also revokes any other pending one (rows created before this rule).
  **An invitation lasts only as long as its sender is an active admin (2026-12-16):** demoting or
  removing a user revokes the pending invitations they sent, in the same transaction as the write.
  `InviteMember` refuses (`Forbidden`) a sender who has lost the role since their session was read,
  and claiming checks the sender, so invitations left pending by an earlier demotion or removal
  cannot be accepted. Any later role or status change that restores the sender revokes those too.
  There is no data migration and no role history: an invitation whose sender was demoted **and**
  promoted again before this rule shipped is indistinguishable from a valid one and stays usable
  until it expires or is revoked.
- **`RequestPasswordReset(email)` / `ResetPassword(token, newPassword)`.** The request path
  resolves the email exactly as login does, mints a single-use `accounts.password_reset` row, and
  sends the reset email; **its outcome is uniform regardless of whether the email exists** — the
  same no-account-existence-leak rule as login. `ResetPassword` resolves the token via
  `accounts.resolve_password_reset_by_token(token_hash BYTEA)`, rejects `used`/`expired` tokens,
  updates the password hash, marks the token `used`, and revokes the user's open sessions
  (design principle 4 — revocability is the point of server-side sessions).
- **The management path** (list/invite/change-role/remove members, all scoped to a known
  `tenantId` from an already-resolved `Session`) runs under the standard
  `tenant_id = current_setting('app.tenant_id')::uuid` RLS policy, `FORCE`d, exactly per
  `spec-tenancy.md` decision 1 — no bootstrapping exception needed once a session is resolved.

## Required amendments to other specs — APPLIED

Same convention as `spec-tenancy.md`/`spec-identity.md`: applied to the target documents,
recorded here as the record of what changed.

1. **`spec-tenancy.md`** — its Non-goals deferred tenant CRUD "starting with `resolve`"; the
   implementation has since grown `ProvisionTenant`/`TenantProvisioner` (built so the M2 system
   E2E could seed a tenant through a public entry point). This spec is its first production
   caller and **normatively amends its behavior: `provision` is idempotent on `key` AND reports
   whether THIS call created the tenant** — `provision` returns
   `{ tenant: {id/key/name/status}, created: boolean }`; a call with an existing `key` returns
   the existing tenant's row with `created: false` instead of erroring, per "Registration and
   the two-module write" above and architecture rule 12 (port mutations must be safe to retry),
   and under concurrency exactly one racing caller observes `created: true` (the security
   amendment's enforcement primitive). No schema change — `tenancy.tenant.key` is already
   `UNIQUE`; the Postgres adapter changes from a plain `INSERT` to
   `ON CONFLICT (key) DO NOTHING ... RETURNING` plus a select-existing fallback (never the
   `DO UPDATE` self-assign trick, which returns a row on conflict too and makes creation
   unobservable). Non-goals note added to `spec-tenancy.md`.
2. **`spec-identity.md`** — its Non-goals anticipated "management use cases for issue/revoke";
   `issue` already exists (`ApiKeyIssuer` port + `IssueApiKey` use case, DTO-in/DTO-out). Add the
   two missing siblings following the same narrow-port convention (architecture rule 14 — several
   narrow ports, not one god-interface): **`ApiKeyLister`**
   (`list(input: { tenantId }): Promise<ApiKeySummary[]>` — id, subject, accessLevel, status,
   createdAt, lastUsedAt; **never** `key_hash`, and the raw token is unrecoverable by design) and
   **`ApiKeyRevoker`** (`revoke(input: { tenantId, keyId }): Promise<void>`, idempotent —
   revoking an already-revoked key succeeds). `accounts/app`'s `IssueApiKey`/`ListApiKeys`/
   `RevokeApiKey` use cases check the `manage ApiKey` ability, then call straight through to the
   corresponding `identity/` port — `accounts/` never touches `identity.api_key` directly
   (rule 11, one data owner). Non-goals note added to `spec-identity.md`.
3. **`spec-modules.md`** — omitted from the proposed draft, required for any new module: added
   `accounts/` to the Module list (beside `identity/`), the dependency graph
   (`accounts/ → tenancy/` and `accounts/ → identity/` edges; depended on by nothing), the Data
   ownership section (sole owner of the `accounts` schema, pinned to the default pool), and the
   Composition root list (`ACCOUNTS_*` namespace).
4. **`docs/documentation_index.md`** — added the `accounts/`/`spec-accounts.md` row (and a row
   for `docs/adr/0004-rbac-library-casl.md`, which predates this spec but was missing from the
   index), updated the system overview.

## Data ownership and schema

**`accounts/` owns an `accounts` Postgres schema**, same instance as every other module (the
modular-monolith bet). Sole owner of DDL and raw reads/writes (`spec-modules.md` "Data
ownership"). Passwords and tokens stored hashed, never in plaintext — same rule `identity/`
already established for API keys.

**The whole schema is pinned to the default pool, never `db_target`-routed** — see "The
bootstrapping exception" below for why; this is what makes the `REFERENCES tenancy.tenant(id)`
foreign keys valid (both sides pinned to the same instance, the same argument
`identity.api_key` already makes — unlike `wiki.tenant_config`, whose data can be routed away
from the registry and so holds only an application-level reference).

```sql
CREATE SCHEMA IF NOT EXISTS accounts;

CREATE TABLE accounts.user (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenancy.tenant(id),  -- FK valid: both pinned to default pool
  email          CITEXT NOT NULL UNIQUE,   -- globally unique; case-insensitive (CITEXT)
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.user ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.user FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.user
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.invitation (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenancy.tenant(id),
  email               CITEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  invited_by_user_id  UUID NOT NULL REFERENCES accounts.user(id),
  token_hash          BYTEA NOT NULL UNIQUE,
  status              TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.invitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.invitation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.invitation
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.session (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES accounts.user(id),
  tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
  token_hash   BYTEA NOT NULL UNIQUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ
);
ALTER TABLE accounts.session ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.session FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.session
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE TABLE accounts.password_reset (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenancy.tenant(id),
  user_id      UUID NOT NULL REFERENCES accounts.user(id),
  token_hash   BYTEA NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'used', 'expired')),
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE accounts.password_reset ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts.password_reset FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounts.password_reset
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

### The bootstrapping exception (same shape as `identity/`)

`accounts.user`, `accounts.invitation`, `accounts.session`, and `accounts.password_reset` all
need lookup-before-tenant-context paths (login by email, invitation acceptance by token, session
resolution by token, password reset by token) that the `FORCE RLS` policies above would fail
closed against (`app.tenant_id` unset). Resolved identically to `spec-identity.md`'s credential
store:

- `accounts.resolve_user_by_email(email CITEXT)`,
  `accounts.resolve_invitation_by_token(token_hash BYTEA)`,
  `accounts.resolve_session_by_token(token_hash BYTEA)`, and
  `accounts.resolve_password_reset_by_token(token_hash BYTEA)` are `SECURITY DEFINER` functions
  doing the single-row lookup and returning only the matched row. The resolution DB role has
  `EXECUTE` only, no direct `SELECT` — it can't enumerate any of the tables, only retrieve a row
  it already holds the exact email/token for.
- The management path (everything scoped to an already-resolved `tenantId`) uses the standard
  forced-RLS policy, no exception.

And, following directly from the same property (Decision log #11): **the `accounts` schema is
pinned to the default pool, always — never `db_target`-routed.** Every entry path into this
module resolves a credential in order to *discover* the tenant — which instance to query cannot
depend on an answer the query is supposed to produce. A tenant moved to a dedicated `db_target`
keeps its content data there, but its account/credential rows stay on the default pool — exactly
the tradeoff `identity.api_key` already accepted for that tenant's API keys. The proposed draft
routed `accounts` through the tenant pool map; that was wrong (a moved tenant's users would have
been unreachable at login time) and is corrected here.

## Composition root wiring

Per architecture rules 5 and 13, under `accounts/`'s own config namespace (`ACCOUNTS_*`):

- **`accounts/`'s own fixed connection** to the `'default'` pool (from `spec-tenancy.md`'s pool
  map), with no routing step of its own — pinned exactly like `identity/`'s and `tenancy/`'s own
  adapters, per the bootstrapping constraint above. `SET LOCAL app.tenant_id` is still issued on
  every management-path transaction (the RLS policies above are real and forced); pinning fixes
  *which instance*, not the isolation mechanism.
- `accounts/`'s `TenantResolver` and `TenantProvisioner` dependencies → `tenancy/`'s ports.
- `accounts/`'s `ApiKeyIssuer`/`ApiKeyLister`/`ApiKeyRevoker` dependencies → `identity/`'s ports
  (`ApiKeyIssuer` existing; the other two new, see amendments).
- `accounts/`'s `WebhookTokenIssuer`/`WebhookTokenLister`/`WebhookTokenRevoker` dependencies →
  `identity/`'s ports, and its `WebhookContainerAdmin` dependency → `connectors/webhook/`'s
  port (both spec-webhook-connector.md, decided).
- `PasswordHasher` → an argon2id adapter (OWASP-recommended default as of this writing; kept
  swappable per design principle 3, concrete library pinned at build time, not this spec).
- `SecureTokenGenerator` → wraps `crypto.randomBytes`, mirroring
  `connectors/runtime`'s `SYSTEM_RANDOM_SOURCE` production-wiring pattern.
- `EmailSender` → v1 wires a **structured-logging dev adapter** (logs recipient/template/data,
  sends nothing) — enough to build and test every use case end to end. A concrete provider
  adapter (SES, Postmark, Resend, ...) is chosen when the HTTP transport ships and real mail must
  flow (Decision log #14); swapping it in is one wiring line, per the port.
- Session/invitation/reset token TTLs (`ACCOUNTS_SESSION_TTL`, `ACCOUNTS_INVITATION_TTL`,
  `ACCOUNTS_PASSWORD_RESET_TTL`) — config values with sensible defaults, not spec-fixed numbers.
- `adapters/http`'s mount point (`/api/accounts`) and `ACCOUNTS_PUBLIC_SIGNUP_ENABLED` (default
  `true` — see "HTTP transport"), both under the same `ACCOUNTS_*` namespace.
- `packages/admin`'s built static assets, served by `apps/server`'s composition root at its own
  mount point (e.g. `/admin`) alongside `wiki/`'s and the marketing site's — same wiring shape,
  no new dependency of its own (`docs/adr/0005-admin-webapp-package.md`).

## Access-control boundary — four orthogonal guarantees

Extending `spec-identity.md`'s three-guarantee table with the one this spec adds:

| Guarantee | Question | Resolved | Enforced |
|---|---|---|---|
| Authentication (human) | "Is this a real, currently-valid user session?" | **`accounts/`** (`Login`/`Session`) | `accounts/` — session-token hash lookup before any use case runs |
| Authorization (role) | "Can this human perform this management action?" | **`accounts/domain`** (CASL, keyed on `role`) | `accounts/app` — checked before every mutating use case |
| Authentication (machine) + coarse authz | "Who is this API/wiki caller, which tenant/tier?" | `identity/` (unchanged) | `identity/` (unchanged) |
| Tenant isolation | "Whose account data is this?" | `tenancy/` | `accounts/`'s Postgres adapter — `tenant_id` + RLS, same mechanism every tenant-owning module uses |

`accounts/` never resolves or enforces the third row (machine/query-time) and `identity/` never
resolves or enforces the first two — the two modules' authority is disjoint, matching Design
principle 1.

## HTTP transport (`adapters/http`)

**Amendment (2026-08-03), scoped alongside `docs/plans/plan-management-plane.md`.** This is the
first and only transport this module ships: a thin REST/JSON adapter, one HTTP handler per
`accounts/app` use case, holding no business logic of its own — the same "map a call to a use
case, nothing else" discipline `spec-mcp-server.md` already established for its own thin
adapter. Its one real consumer is `packages/admin` (`docs/adr/0005-admin-webapp-package.md`), a
browser SPA that calls this API entirely client-side after login; nothing about this adapter is
SPA-specific, though — any HTTP-capable client can call it the same way.

**Endpoints.** Every route is namespaced under `/api/accounts`; "Auth" states what a caller must
present, independent of role (role-gating within an authenticated call is Design principle 3's
CASL layer, unchanged by this section):

| Method & path | Use case | Auth |
|---|---|---|
| `POST /register` | `RegisterAccount` | none (public — see "Public signup gate") |
| `POST /login` | `Login` | none (credential in body) |
| `POST /logout` | `Logout` | session |
| `POST /invitations/accept` | `AcceptInvitation` | none (token in body) |
| `POST /password-reset/request` | `RequestPasswordReset` | none |
| `POST /password-reset/confirm` | `ResetPassword` | none (token in body) |
| `GET /members` | `ListMembers` | session |
| `POST /members/invite` | `InviteMember` | session (admin) |
| `PATCH /members/{userId}/role` | `ChangeRole` | session (admin) |
| `DELETE /members/{userId}` | `RemoveMember` | session (admin) |
| `DELETE /invitations/{invitationId}` | `RevokeInvitation` | session (admin) |
| `GET /api-keys` | `ListApiKeys` (each item also carries `defaultScopes?` when the key has a default scope set; additive, code review round 1) | session (admin) |
| `POST /api-keys` | `IssueApiKey` | session (admin) |
| `DELETE /api-keys/{keyId}` | `RevokeApiKey` | session (admin) |
| `GET /webhook-containers` | (list, via `WebhookContainerAdmin`) | session (admin) |
| `POST /webhook-containers` | `CreateWebhookContainer` | session (admin) |
| `PATCH /webhook-containers/{id}` | `UpdateWebhookContainer` | session (admin) |
| `POST /webhook-containers/{id}/disable` | `DisableWebhookContainer` | session (admin) |
| `GET /webhook-containers/{id}/tokens` | `ListWebhookTokens` | session (admin) |
| `POST /webhook-containers/{id}/tokens` | `IssueWebhookToken` | session (admin) |
| `DELETE /webhook-tokens/{tokenId}` | `RevokeWebhookToken` | session (admin) |
| `GET /agent-keys` | `ListAgentKeys` | session (any role; members see own, admins any) |
| `POST /agent-keys` | `IssueAgentKey` | session (any role), per-tenant issue bucket |
| `DELETE /agent-keys/{keyId}` | `RevokeAgentKey` | session (own key, or admin any) |
| `GET /conflicts` | `ListConflicts` | session (any role) |
| `POST /conflicts/{id}/dismiss` | `DismissConflict` | session (admin) |
| `POST /conflicts/{id}/revert` | `RevertResolution` | session (admin) |
| `GET /connectors/health` | `GetConnectorHealth` | session (any role) |
| `GET /connectors/webhook-health` | `GetWebhookHealth` | session (any role) |
| `POST /connectors/{instance}/{container}/retry` | `RetryAccountConnectorSync` | session (admin), rate-limited |
| `POST /connectors/{instance}/{container}/clear-quarantine` | `ClearAccountConnectorQuarantine` | session (admin) |
| `POST /webhook-containers/{id}/redeliver` | `RedeliverAccountParkedEvents` | session (admin), rate-limited |
| `GET /oauth-clients` | `ListAccountOAuthClients` | session (admin) |
| `POST /oauth-clients` | `RegisterAccountOAuthClient` | session (admin) |
| `DELETE /oauth-clients/{id}` | `RevokeAccountOAuthClient` | session (admin) |
| `GET /llm-usage/summary` | `GetLlmUsageSummary` | session (any role) |
| `GET /llm-usage/total-cost` | `GetLlmTotalCost` | session (any role) |
| `GET /llm-usage/entries` | `ListLlmUsageEntries` | session (any role) |
| `GET /llm-usage/entries/export.csv` | `ExportLlmUsageCsv` | session (any role), rate-limited |
| `GET /confluence-pages` | `GetConfluencePageReport` | session (any role) |
| `GET /indexing-policies` | `GetIndexingPolicies` | session (any role) |
| `PUT /indexing-policies` | `SetContainerIndexingPolicy` | session (admin) |
| `DELETE /indexing-policies?source=&containerKey=` | `DeleteContainerIndexingPolicy` | session (admin) |
| `GET /indexing-default` | `GetTenantIndexingDefault` | session (any role) |
| `PUT /indexing-default` | `SetTenantIndexingDefault` | session (admin) |

**Amended 2026-11-24 (`docs/plans/plan-container-indexing-policy.md` Phase 4): indexing policy.**
Five thin wrappers in `accounts/app/indexing-policy.ts` over `indexing/`'s
`ContainerIndexingPolicyAdmin` port (`GetIndexingPolicies`, `SetContainerIndexingPolicy`,
`DeleteContainerIndexingPolicy`, `GetTenantIndexingDefault`, `SetTenantIndexingDefault`), the
`IndexingPolicy` CASL subject above (`read` for members, `manage` for admins), the five routes
above (one optional `indexingPolicy` dependency group on the HTTP server; the composition root
always wires it, sharing one `PgContainerIndexingPolicyStore` with the ingest path) and the
`packages/admin` "Indexing policy" screen. Wrapper rules: `source` must be one of `confluence`,
`github`, `slack`, `code`, `webhook`; `containerKey` is trimmed and 1-512 characters (the wire
schema allows up to 1 024 and the wrapper rejects above 512); at most 1 000 policy rows per
tenant; failures map to the existing `400 validation_failed`. `PUT` replaces the row's three
fields (omitted or `null` means inherit) and returns `stampsPending`. `GET /indexing-policies`
returns each policy with `matchedDocumentCount` (documents stamped with that exact `(source,
containerKey)`; zero on a populated source suggests a typo), `stampedContainers` (key
suggestions) and per-source `unstampedDocumentCounts`. Every write emits one structured log line
(who, tenant, source, containerKey, before, after). This is a log line, not an audit capability
(none exists). Management-plane only: query-time authorization
is untouched.

No route ever accepts a caller-supplied `tenantId` — every handler resolves it from the session,
exactly the "never caller-supplied" discipline `spec-tenancy.md`/`spec-identity.md` already fix
for `tenant_id`/`access_level`, applied here to the human-session analogue.

**Session handshake.** `Login`/`RegisterAccount` succeed by minting an `accounts.session` row
(already modeled in "Domain model") and returning its raw token to the caller as an **HTTP-only,
`Secure`, `SameSite=Lax` cookie** — never in a JSON body field a page's own JS could read, which
is what keeps a session token out of reach of an XSS bug in `packages/admin` itself. Every
subsequent request is authenticated by that cookie: the adapter hashes it and resolves it via
`accounts.resolve_session_by_token` (already speced in "The bootstrapping exception" — this
section adds no new schema, only a caller), yielding `{userId, tenantId, role}` before any use
case runs, then sets the standard tenant context (`SET LOCAL app.tenant_id`) for the rest of the
request. A miss, or an expired/revoked session, → `401`, uniform, no distinction from a
never-existed token (same no-existence-leak posture `identity/`'s and `accounts/`'s own
credential resolution already commit to). `Logout` sets `revoked_at` on the current session row;
the cookie is cleared client-side regardless of the response.

**Public signup gate.** `RegisterAccount` is reachable with no session — it's the one endpoint
that necessarily runs before an account exists — but whether it's *actually* reachable from the
public internet is a per-deployment choice, not a hardcoded one: a new boolean config field,
`ACCOUNTS_PUBLIC_SIGNUP_ENABLED` (default `true`), gates the route at the adapter (a `404`, not a
`403`, when disabled — no hint the endpoint exists at all). Managed SaaS hosting leaves this on
(self-service signup is the whole point of a managed offering); a self-hosted operator who wants
only their own org registered, with every further account created via `InviteMember` instead,
sets it `false`. This resolves `spec-accounts.md`'s own Decision log #14 ("whether the eventual
endpoint is publicly exposed or internal-only is a transport/deployment decision for the
HTTP-transport build") now that this is that build.

**Error mapping.** Domain errors map to HTTP status directly and predictably — `Forbidden` (CASL
check failed) → `403`; `LastAdminError` → `409`; `AlreadyRegistered`/`EmailAlreadyInUse` → `409`;
`unauthenticated`-shaped outcomes (bad login, bad reset/invite token, no/expired session) → `401`
uniformly, per the no-existence-leak rule threaded through every credential-resolution path in
this system. None of this is new authorization logic — the adapter maps typed errors
`accounts/app` already raises; it introduces no new business rule.

## Testing implications (per `docs/rules/rule-testing.md`)

- **Unit (majority):**
  - `authorization.ts`'s ability rules — a direct table of `(role, action, subject) → allowed`,
    including the negative cases (`member` cannot invite/remove/manage-API-keys/manage-webhook-
    containers/manage-webhook-tokens/manage-settings).
  - Every `accounts/app` use case against faked `UserRepository`/`InvitationRepository`/
    `SessionStore`/`PasswordResetRepository`/`TenantResolver`/`TenantProvisioner`/
    `ApiKeyIssuer`/`ApiKeyLister`/`ApiKeyRevoker`/`WebhookTokenIssuer`/`WebhookTokenLister`/
    `WebhookTokenRevoker`/`WebhookContainerAdmin` (and, from 2026-12-23, the agent-key trio — member own vs other list/revoke, admin, two-key limit, issue bucket, `RemoveMember` ordering in both failure orders, issue re-check) — covering the `LastAdminError` guard (both
    `ChangeRole` and `RemoveMember`, both the "only admin" and "not the only admin" branches),
    the `RegisterAccount` idempotency path (existing key, existing key + existing user →
    `AlreadyRegistered`, email under another tenant → `EmailAlreadyInUse`), `AcceptInvitation`'s
    expiry/revoked/already-registered-email branches, `ResetPassword`'s single-use and
    session-revocation behavior, and `Login`/`AcceptInvitation`/`RequestPasswordReset`'s
    uniform outcomes (bad password vs. missing email must be indistinguishable to the caller —
    a dedicated property test, mirroring `spec-identity.md`'s equivalent).
  - `PasswordHasher`/`SecureTokenGenerator` adapters get their own narrow unit tests
    (hash-then-verify round-trips; token uniqueness/entropy shape) — pure, no Postgres.
- **Integration (few, one per adapter):** one test of `accounts/adapters/postgres` against real
  Postgres proving (a) the `SECURITY DEFINER` email/invitation/session/reset-token resolution
  paths work with `app.tenant_id` unset, and (b) the base-table `FORCE RLS` policies block
  cross-tenant reads on the management path — the same fail-closed property every tenant-owning
  module's integration suite already proves (`spec-tenancy.md`). `tenancy/`'s own integration
  suite gains the idempotent-provision case (same `key` twice → same row back, no error) with
  amendment 1.
- **E2E (one — newly earned by this amendment).** ~~Originally none: the MVP build plan closed
  the system-E2E budget before this module had a transport to exercise, and this spec's own
  Non-goals ruled one out until it did.~~ **Resolved:** `adapters/http` is exactly the "real
  management transport" this section's original text anticipated
  ("if `accounts/` ever gains [one], a genuine E2E through that transport should be added
  then, mirroring how [wiki's E2E] was added only once `wiki/` gained its own") — so that E2E is
  now in scope, per `rule-testing.md` rule 8 (E2E exercises a real public transport, never
  internals). The flow: real HTTP calls, real Postgres, real migrations, real adapters
  throughout — register a company → invite a teammate → accept the invitation → log in as the
  teammate → confirm a `member`-role mutation attempt gets `403` → create a webhook
  container and issue a token as the admin. Sequenced in
  `docs/plans/plan-management-plane.md`. The integration-level flow test this section
  previously described (same scenario, driven through `accounts/app`'s use cases directly, no
  transport) is superseded by this E2E and should be retired once the E2E lands, per
  `rule-testing.md`'s pyramid — keeping both would duplicate coverage of the identical scenario
  at two levels, the "Red flags" section's second bullet.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Does role affect query-time search/wiki access, or only account management? | Management-plane only — `identity/` and query-time access are untouched (see the four scoping decisions this spec was drafted from) |
| 2 | Can one human belong to more than one company? | No — one tenant per user in v1; `accounts.user.tenant_id` is a plain FK, not a join table |
| 3 | How does a human authenticate? | Email + password in v1; OAuth/SSO explicitly deferred (Non-goals), mirroring `spec-identity.md`'s own OAuth deferral for machine credentials. **Superseded (2026-08-11):** `spec-sso.md` promotes this deferral into a built `AuthenticationMethod` seam plus per-tenant OIDC as its first `oidc` implementation — see the forward reference in "Invitations, login, password reset, and the bootstrapping subtlety" |
| 4 | Session model: JWT or opaque server-side token? | Opaque, hashed, stored server-side (`accounts.session`) — revocability (force-logout on `RemoveMember`, on suspension) outweighs the statelessness JWTs would give, and this reuses the exact pattern `identity.api_key` already established rather than introducing a second credential-storage idiom |
| 5 | What authorization library? | CASL (`@casl/ability`) — `docs/adr/0004-rbac-library-casl.md` |
| 6 | Where does "issue/revoke API key" actually execute? | `identity/`'s ports (existing `ApiKeyIssuer` + new `ApiKeyLister`/`ApiKeyRevoker`, amendment 2) — `accounts/` authorizes, `identity/` still exclusively owns `identity.api_key` (rule 11) |
| 7 | What happens if the last admin is removed/demoted? | Hard error (`LastAdminError`), not silent auto-promotion |
| 8 | Is a UI or HTTP transport in scope? | No — backend/module/schema/ports only (see Non-goals); matches how `spec-wiki.md` scoped its display app as a separate build |

**Finalization decisions (2026-07-27, acceptance pass):**

| # | Question | Decision |
|---|---|---|
| 9 | New `CreateTenant` port, or reuse `tenancy/`'s existing provisioning surface? | Reuse `TenantProvisioner`/`ProvisionTenant` (already built for the M2 E2E), amended to be idempotent on `key` — same signature, behavior change only, and one architecture rule 12 already required. No parallel port for the same operation |
| 10 | One `CredentialManagement` god-port on `identity/`, or narrow ports? | Narrow ports, matching `identity/`'s established convention and architecture rule 14: existing `ApiKeyIssuer` untouched; new `ApiKeyLister` + `ApiKeyRevoker` siblings |
| 11 | Is `accounts` data pool-map-routed like other tenant-scoped data, or pinned? | **Pinned to the default pool**, like `identity.api_key`/`tenancy.tenant` — every entry path (email, invite token, session token, reset token) is a lookup that *yields* the tenant, so it cannot be routed by an answer it hasn't produced yet. Also what makes the `tenancy.tenant` FKs valid. Supersedes the proposed draft's pool-map wiring, which would have made a `db_target`-moved tenant's users unreachable at login |
| 12 | When is the `accounts.user` row created for an invitee? | At `AcceptInvitation`, not at invite time — a user row requires a chosen password (`password_hash NOT NULL`). The draft's `'invited'` user status is dropped (`active \| suspended` only); pre-acceptance state lives entirely in `accounts.invitation`. Email conflicts at acceptance → typed `EmailAlreadyInUse` |
| 13 | Where do password-reset tokens live? | New `accounts.password_reset` table — hashed, single-use, expiring — plus its own `SECURITY DEFINER` resolver; the draft speced the use cases with no storage. `ResetPassword` revokes the user's open sessions |
| 14 | Self-service signup vs. ops-provisioned tenants? | The module is designed self-service-capable (`RegisterAccount` is a complete public-signup flow); whether the eventual endpoint is publicly exposed or internal-only is a transport/deployment decision for the HTTP-transport build, and changes nothing in this spec's ports or schema. No longer blocks acceptance |
| 15 | Concrete email provider? | Deferred behind the `EmailSender` port; v1 wires a structured-logging dev adapter so every use case is buildable and testable now. Provider chosen when the HTTP transport ships |

**Amended by `spec-webhook-connector.md` (decided, 2026-08-03):**

| # | Question | Decision |
|---|---|---|
| 18 | Does the management plane manage webhook containers, or is that a separate transport? | Same plane — `accounts/app` gains `CreateWebhookContainer`/`UpdateWebhookContainer`/`DisableWebhookContainer` as thin, authorize-then-delegate wrappers over `connectors/webhook`'s new `WebhookContainerAdmin` port, admin-gated by a new `manage WebhookContainer` CASL rule. Each wraps the other module's port rather than reimplementing its logic |
| 19 | Does webhook-token issue/list/revoke get its own authorization model, or reuse the API-key trio's? | Reuses it exactly — a `manage WebhookToken` CASL rule, admin-only, same shape as `manage ApiKey`; `accounts/app` gains `IssueWebhookToken`/`ListWebhookTokens`/`RevokeWebhookToken` calling straight through to `identity/`'s new `WebhookTokenIssuer`/`WebhookTokenLister`/`WebhookTokenRevoker` ports, never touching `identity.webhook_token` directly (rule 11) |

**Amended (2026-08-03) — the deferred transport is scoped:**

| # | Question | Decision |
|---|---|---|
| 20 | Does the transport carry any authorization logic of its own? | No — `adapters/http` is a thin REST/JSON mapper, same discipline `spec-mcp-server.md` established for its own adapter. Every check (CASL, `LastAdminError`, tenant resolution) already lives in `accounts/app`/`accounts/domain`; the adapter only maps HTTP ↔ use case and typed error ↔ status code |
| 21 | JWT or session cookie for the browser client? | Opaque session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`) over the existing `accounts.session` row — no new credential format, just a new caller of the resolution path `spec-identity.md`'s bootstrapping pattern already established for this table. Keeps the token out of `packages/admin`'s own JS reach, containing an XSS bug in that package rather than letting it exfiltrate the session |
| 22 | Is `RegisterAccount` unconditionally public once the transport exists? | No — a new `ACCOUNTS_PUBLIC_SIGNUP_ENABLED` config flag (default `true`) gates it per deployment; disabled → `404`, not `403` (no hint the route exists). Managed SaaS leaves it on; a self-hosted operator wanting invite-only growth turns it off. Resolves Decision log #14 |
| 23 | What UI consumes this API, and where does it live? | `packages/admin` — a new non-module presentation package, same carve-out shape as `packages/ui`/`packages/marketing` but client-rendered (Vite SPA, not a static Next.js export) since it needs live authenticated calls against this transport. Decided in `docs/adr/0005-admin-webapp-package.md`, sequenced in `docs/plans/plan-management-plane.md`; ships inside the single `apps/server` deployable, no new `apps/` entry |

**Amended by `spec-connector-health.md` (decided, applied 2026-08-08):**

| # | Question | Decision |
|---|---|---|
| 24 | Does `accounts/app` gain use cases for connector/webhook operational health, and how many? | Yes — five thin authorize-then-delegate wrappers, authorize, then delegate: two reads (`GetConnectorHealth` over `connectors/runtime/app`'s new `ListConnectorHealth`; `GetWebhookHealth` over `connectors/webhook/app`'s new `ListWebhookContainerHealth`) and three admin-only mutations (`RetryAccountConnectorSync`, `ClearAccountConnectorQuarantine`, `RedeliverAccountParkedEvents` — renamed from their wrapped modules' own class names to avoid a barrel-import collision, same precedent as `GetAccountWebhookContainerHealth`). `accounts` gains a fifth module dependency, `connectors/runtime/` (`tools/module-graph.json` amended additively) |
| 25 | What CASL subject gates the five new use cases? | A new `ConnectorHealth` subject: `can('read', 'ConnectorHealth')` unconditional (both roles — visibility, not action, same tier as `TenantSettings`/`FactConflict` reads), `can('manage', 'ConnectorHealth')` admin-only (gates all three mutations). `RetryAccountConnectorSync`/`RedeliverAccountParkedEvents` are additionally rate-limited per tenant (`CONNECTOR_ACTION_TENANT_LIMIT`, capacity 20/refill 1 per 30s, reusing `adapters/http/rate-limiter.ts`'s existing `TokenBucketRateLimiter` convention) since — unlike every other mutation this spec gates — they place load on systems outside knowhow's own infrastructure; `ClearAccountConnectorQuarantine` is a single synchronous DB write and is not rate-limited |

**Amended by `docs/plans/plan-complete-wiki.md` (decided, applied 2026-08-12):**

| # | Question | Decision |
|---|---|---|
| 26 | Does the management plane administer the Confluence export destination, or is that a separate transport? | Same plane — `accounts/app` gains `CreateWikiConfluenceExportConfig`/`UpdateWikiConfluenceExportConfig`/`DisableWikiConfluenceExportConfig` as thin, authorize-then-delegate wrappers over `wiki/`'s new `ConfluenceExportConfigAdmin` port, admin-gated by a new `manage WikiConfluenceExportConfig` CASL rule — same shape Decision #18 already established for `WebhookContainerAdmin`. The API token is write-only end to end: `accounts/adapters/http/wiki-export-handlers.ts`'s `toConfluenceExportConfigDto` returns `hasApiToken: boolean` only, never the token or its ciphertext, mirroring `toWebhookContainerDto`'s `hasSigningSecret` field exactly |
| 27 | Does the management plane administer OAuth/OIDC machine-credential clients, and how? | Yes — same trio-over-another-module's-port shape Decisions #18/#26 already established: `RegisterAccountOAuthClient`/`ListAccountOAuthClients`/`RevokeAccountOAuthClient` wrap `identity/`'s new `OAuthClientRegistrar`/`OAuthClientLister`/`OAuthClientRevoker` ports (`spec-oidc-machine-credentials.md`), gated by a new `manage OAuthClient` CASL rule, admin-only. No new module dependency — `identity/` was already a dependency (the API-key trio). `RegisterAccountOAuthClient`'s request body carries the proof-of-possession token the PRD's Decision 9 requires; it is forwarded to `identity/`'s registrar for verification and never persisted or echoed back by `accounts/` itself |

**Amended by `docs/plans/plan-fix-wiki-ingress-provision.md` (decided, applied 2026-08-20):**

| # | Question | Decision |
|---|---|---|
| 28 | Does `RegisterAccount` provision wiki access for the new tenant, and how? | Yes, automatically — a new unconditional, fire-and-forget STEP 5, added after user creation, calling `identity/`'s `WikiIngressIssuer` and `wiki/`'s `Pick<StructureStore, "upsertTenantConfig">` directly (domain ports, not app-layer command classes). No new CASL rule, no new HTTP route — unlike Decisions #18/#19/#26/#27, this is not an admin-triggered management action, it's an automatic consequence of registration itself. `ingressKey` defaults to `tenant.key` (already the documented routing-slug purpose of that column); `accessLevel`/`status` default to `"internal"`/`"active"`. Ops-provisioned tenants (bypassing `RegisterAccount` via `tenancy/`'s standalone `ProvisionTenant`) remain unprovisioned for wiki access — an explicitly out-of-scope follow-up, not solved by this decision |

**Amended by `spec-llm-usage-dashboard.md` (decided, implemented 2026-08-24):**

| # | Question | Decision |
|---|---|---|
| 29 | Does the management plane surface per-tenant LLM cost/usage data, and how? | Yes — four thin authorize-then-delegate wrappers, `GetLlmUsageSummary`/`GetLlmTotalCost`/`ListLlmUsageEntries`/`ExportLlmUsageCsv`, mirroring `GetConnectorHealth`'s shape exactly, over `llm-usage/app`'s `GetUsageSummary`/`GetTotalCost`/new `ListUsageEntries` (`ExportLlmUsageCsv` wraps `ListUsageEntries` too — cursor-following it internally and formatting CSV, not a fifth `llm-usage/app` use case). `accounts` gains a seventh module dependency, `llm-usage/` (`tools/module-graph.json` amended additively). Unlike every prior health/admin-port amendment (Decisions #18/#24/#26/#27), this feature has no mutating half at all — a failed generation call already completed by the time it's recorded, so there is nothing here to retry/clear/redeliver |
| 30 | What CASL subject gates the four new use cases, and is cost visibility redacted by role? | A new `LlmUsage` subject: `can('read', 'LlmUsage')` unconditional, **both roles** — no corresponding `manage` rule exists, unlike `ConnectorHealth`'s admin-only `manage` half, because nothing here mutates. No field-level redaction by role either: `cost_usd` and every other field is knowhow's own computed/set value, not third-party free text, so there's no leak surface analogous to `ConnectorHealth`'s `last_error` sanitization to redact against — both roles see identical data, the same "visibility, not action" tier as `TenantSettings`/`FactConflict`/`ConnectorHealth` reads above. `ExportLlmUsageCsv`'s route is additionally rate-limited per tenant by a new `LLM_USAGE_EXPORT_TENANT_LIMIT` bucket (capacity 5, refill 1 per 60s) — a *self-inflicted* resource-exhaustion risk against knowhow's own Postgres (repeated multi-page cursor-following), a different threat model from `CONNECTOR_ACTION_TENANT_LIMIT`'s third-party-load rationale (Decision #25), so a new bucket rather than a reused one |

**Amended by `spec-manage-confluence-index.md` (decided, implemented 2026-08-27):**

| # | Question | Decision |
|---|---|---|
| 31 | Does the management plane surface a per-page Confluence sync-status report, and does it need a new CASL subject? | Yes to the report, no to the subject. `GetConfluencePageReport` is `accounts/app`'s first use case to compose two cross-module ports (`ListDocumentStatus` over `connectors/runtime/`, `GetDocumentSummaries` over `indexing/`) rather than delegating to one — merged by `sourceId` in application code, never a live SQL join (rules 9/11). It reuses the existing `read('ConnectorHealth')` ability rather than adding `read('ConfluencePages')`: both subjects are already unconditional for both roles today, so behavior is identical either way, and splitting them is deferred until the two resources' visibility genuinely needs to diverge. A `GetDocumentSummaries` failure propagates as a rejection (mapped to the route's existing catch-all, `503`) rather than returning a partial page — an explicit, stated choice, not silent degradation |
| 32 | Do agent-notes keys get a management surface, who may act on which key, and how does user removal interact? (*2026-12-23, `spec-agent-notes.md` D13, R9a*) | Yes — four thin wrappers (`IssueAgentKey`, `ListAgentKeys`, `RevokeAgentKey`, `RevokeAllAgentKeysForUser`) over `identity/`'s agent-key trio, CASL subject `AgentKey` (members `create/read/revoke`, admins `manage`), ownership enforced in the use case, per-tenant issue bucket, display name passed at issue (D14), an "Agent keys" admin screen. `RemoveMember` order is `updateStatus` -> revoke all keys -> revoke sessions, the last two independent (settle both, then rethrow); `IssueAgentKey` commits then re-checks the user is active and revokes the key if not. See "The 'last admin' invariant" amendment |

## Amendment (2026-12-17): first-run flow of a self-hosted install

Approved by the user on 2026-12-17: decisions 1-5 and Q1-Q13 as written in
the first-run plan (since removed; see git history), which sequenced the build. Where this section and an earlier one
(notably "Registration and the two-module write" and "Public signup gate") differ, this section is
the decision. The plan decides nothing; this section does.

**The five decisions.**

1. One organisation per install.
2. The first visitor to sign up on an unclaimed install becomes its admin. No setup token, no
   configured email. The claim is atomic (a tenancy advisory lock, then an accounts advisory lock).
3. After the claim, users join only by admin invitation link or by company OIDC SSO from the allowed
   domain (created on first sign-in). Open registration is closed.
4. The onboarding wizard configures OIDC SSO only. The admin keeps a password as fallback and may
   skip the step. GitHub/Google OAuth2 is on hold.
5. Install stays Docker Compose/Ansible. No Helm.

**Claimed means** any `accounts.user` row exists. No new table, no backfill. Users are suspended,
never deleted, so a claim cannot revert. `POST /register` keeps its body, now needs the double-submit
CSRF token, and answers `409 install_claimed` once claimed (`404` stays for the disabled gate). A
tenant that is not `active`, or several tenants, answer `409 install_unavailable`.

| # | Question | Decision |
|---|---|---|
| Q1 | How do colleagues get an invitation? | One shareable link for anyone in the organisation, copied and sent by the admin; no SMTP. SSO configured: the invitee must sign in through it. SSO skipped: they set a password with an email on the organisation's domain (not verified). Expires after 7 days; joins as `member`, never admin; an admin can revoke or replace it |
| Q2 | Existing installs with several orgs? | Keep them working; registration is closed; one-org applies to new installs only; no merge or delete |
| Q3 | No users but a tenant already exists? | Exactly one tenant: the claim adopts it, including its indexed data. Several: refuse, ops fixes it |
| Q4 | `ACCOUNTS_PUBLIC_SIGNUP_ENABLED`? | Kept. `false` still 404s the claim; `true` means "open until claimed" |
| Q8 | "Require SSO" also blocks the admin's password | Left as it is: the wizard never sets enforcement; `ACCOUNTS_SSO_ENABLED=false` is the recovery |
| Q9 | With SSO skipped, where does the organisation's domain come from? | The admin confirms it when creating the link, prefilled from the admin's email; public mail domains refused; stored on the link |
| Q10 | Per-person invitations (`InviteMember`, with a role)? | The Members screen drops the invite form; routes, use cases, table and pending rows stay (SSO provisioning still honours an invited role). Admins are made by role change. Consequence: an admin with only a public-mail address, no company domain and no SSO cannot add anyone |
| Q11 | A link signup's email is unverified, and first SSO sign-in links an account by email | When SSO first links an account that joined by the link, clear its password and revoke its sessions |
| Q12 | Can an admin copy the link again later? | No: hashed at rest like every token, shown once; "replace" gives a new one and stops the old one |
| Q13 | A squatter on a colleague's address, SSO skipped: removal only suspends | Accepted for now: the admin leaves the account active and the operator gives its real owner a password reset token from the server log. With SSO, leave the account and let Q11 hand it over. No new feature |

Q5-Q7 (SSO variables on a new install, the compose same-origin proxy, password reset delivery) are
operational or out of scope and are recorded in the plan only.

**Accepted risk (the user's decision, not to be reopened).** Anyone who reaches a new install before
its owner can claim it and become admin. The user chose this over a setup token. Limits: compose
binds loopback only; the claim is logged with the client IP; the owner finds out at once because
their own claim is refused; the guide says to claim immediately. Recovery is to reset the whole
database (emptying only accounts data would leave the attacker's API keys, OAuth clients, webhook
tokens and connector config). A related accepted risk is the shared link's unverified email
(Q1/Q11/Q13): within 7 days anyone holding the link can create a member account on the domain.

## Amendment (2026-12-18): Projects management plane

`spec-projects.md` "Phasing" Phase 5; `spec-projects.md` is the product spec. `accounts/`
gains a new module dependency, `projects/` (`tools/module-graph.json` amended additively), and the
same thin authorize-then-delegate wrappers the webhook family already has, in one file,
`app/projects.ts`:

| Wrapper | Ability | Delegates to |
|---|---|---|
| `CreateAccountProject`, `UpdateAccountProject`, `DisableAccountProject` | `manage Project` | `ProjectAdmin.create/update/disable` |
| `AddAccountProjectSource`, `UpdateAccountProjectSource`, `RemoveAccountProjectSource` | `manage Project` | `ProjectAdmin.addSource/updateSource/removeSource` |
| `DeleteAccountProject`, `PurgeAccountProjectData` | `manage Project` | `ProjectAdmin.delete` (data retained unless `purge`) / `ProjectAdmin.purge` (Phase 6, `spec-projects.md` "Lifecycle contract") |
| `ListAccountProjects`, `GetAccountProject`, `GetAccountProjectSourceStatus` | `read Project` | `ProjectAdmin.list/get`; Phase 3's per-source runtime status |
| `ListAccountRepoCandidates` | `manage Project` (it walks a filesystem) | the composition root's discovery over the tenant's roots; result capped at 200 |
| `SetAccountProjectSourcePolicy` | `manage Project` | `ContainerIndexingPolicyAdmin.set` (a source-level override; `projects/` does not own that table). The source is resolved through the tenant-scoped `ProjectAdmin.get`, so a foreign source id is "not found" |

CASL: `read Project` for both roles, `manage Project` admin-only (same shape as `manage WebhookContainer`).

Conventions sourced rules (docs/plans/plan-conventions-sourced-rules.md (removed; see git history) Phase 3, draft amendment, finalised in Phase 5): CASL subject `ConventionRule`, `read` and `manage` BOTH admin-only (no unconditional member grant). Routes, absent (404) unless `CONVENTIONS_RULES_ENABLED`: `GET /api/accounts/convention-rules` (filters `profileId`, `status`, cursor), `POST /api/accounts/convention-rules/{ruleId}/decision` (`{profileId, decision, expectedStatus}`; 409 on a stale `expectedStatus`, idempotent 200 on a repeat), `POST /api/accounts/convention-rules/bulk-approve` (config source classes only). Thin wrappers in `app/convention-rules.ts` over `conventions/`'s `ConventionRuleAdmin` port.
Wrappers never take a caller-supplied tenant; `tenantId` and the actor come from the session.

Routes (`adapters/http/project-handlers.ts`, all session-authenticated like every other management route; no
route takes a tenant in the body or path):

| Route | Wrapper |
|---|---|
| `GET /projects`, `GET /projects/{id}` | `ListAccountProjects`, `GetAccountProject` (each source carries `runtimeStatus`; a status read failure degrades to no status, never a failed read) |
| `POST /projects`, `PUT /projects/{id}`, `POST /projects/{id}/disable` | `CreateAccountProject`, `UpdateAccountProject`, `DisableAccountProject` |
| `DELETE /projects/{id}[?purge=true]`, `POST /projects/{id}/purge` | `DeleteAccountProject`, `PurgeAccountProjectData` (200 `{}` / 200 `{documentsDeleted, sourcesSkipped}`; only the literal `purge=true` purges; the UI puts a separate confirm in front of it) |
| `POST /projects/{id}/sources`, `PUT` / `DELETE /projects/{id}/sources/{sid}` | the three source wrappers |
| `PUT /projects/{id}/sources/{sid}/policy` | `SetAccountProjectSourcePolicy` (merge semantics as `PUT /indexing-policies`: omitted keeps, `null` clears) |
| `GET /project-repo-candidates` | `ListAccountRepoCandidates`; rate limited per acting user by `PROJECT_DISCOVERY_LIMIT` (burst 5, one token per 6 s), capped at 200 results with a `truncated` flag |

Errors reuse the shared taxonomy: Zod failure 400 `invalid_argument`; `projects/`'s `ValidationError` 400
`validation_failed` with the **field name only** (never the candidate path or any filesystem detail); `ForbiddenError`
403; `ProjectNotFoundError` / `ProjectSourceNotFoundError` 404 (also what another tenant's id answers); bodies are capped
at `MAX_BODY_BYTES` (413). Mutations use the session cookie like the sibling mutating routes (`SameSite=Lax`; CSRF
double-submit is login-only in this module).

**Flag.** The whole route group is one optional `projects` dep on `AccountsServerDeps`; `apps/server` wires it only
when `PROJECTS_ENABLED` is on (`compose-projects-management.ts`), so with the flag off every route above is a 404.
The read-only policy tier is unaffected.

**Record of changes.** The repo has no audit-log capability (`spec-licensing.md`, 2026-09-08). Each write emits one
structured log line, the closest available record: `project_created`, `project_policy_changed` (project edit or
source override; previous and new policy), `project_disabled`, each with the acting user id, tenant id and project id.

## Open questions

- ~~**Self-service signup vs. admin/ops-provisioned tenants.**~~ **Resolved:** Decision log #14 —
  the module design is identical either way; exposure is the HTTP transport's decision.
- ~~**Concrete email provider.**~~ **Resolved:** Decision log #15 — port fixed here, dev logging
  adapter in v1, provider chosen with the transport.
- ~~**Tenant settings, enumerated.**~~ **Resolved:** the `manage TenantSettings` CASL capability
  ships in v1 (one rule, not machinery), but **no settings use case is built until a concrete
  setting needs exposing** — per `docs/rules/architecture.md`'s "skip ceremony" guidance. The
  first candidate when one is wanted is the company display name (`tenancy.tenant.name`, via a
  new `tenancy/` use case at that point). `tenancy.tenant.db_target` is explicitly **never** a
  self-service setting — it stays an ops-only field, per `spec-tenancy.md`'s provisioning runbook.
- ~~**Password reset delivery and rate limiting.**~~ **Resolved as split:** the module-level
  anti-abuse properties are fixed here (tokens hashed, single-use, expiring; uniform
  no-account-existence-leak responses); request rate-limiting per email/IP is operational
  hardening owned by the eventual HTTP transport, recorded as a requirement on that build, not
  this one.

## Non-goals

- **Query-time authorization changes.** `identity/`'s `Principal`/`accessLevel` model, and every
  `mcp-server`/`wiki` code path, are unchanged. A `member`-role user's search results are exactly
  as permissive as an `admin`-role user's, gated only by whatever API key or wiki tier is in play —
  this spec does not introduce a "restricted employee sees less" concept. (If that's ever wanted,
  it's a new spec amending `identity/`, not an extension of this one — see Decision log #1.)
- **OAuth/SSO for human login** — designed-for by CASL's headroom and by keeping `PasswordHasher`/
  session issuance behind ports, but not built in v1. Mirrors `spec-identity.md`'s own OAuth
  non-goal for machine credentials.
- **Multi-tenant membership** (one person, several companies) — deferred; `accounts.user.tenant_id`
  is a plain FK, not a join table, per Decision log #2.
- **Custom/fine-grained roles beyond admin/member** — CASL is chosen partly *because* it doesn't
  block this later, but v1 ships exactly two roles.
- ~~**Any HTTP/UI transport.** This spec fixes `accounts/domain` and `accounts/app` only. A
  management API and any admin UI consuming it are separate, later work — matching how this
  repo scoped `wiki/`'s display app as its own build after `spec-wiki.md` was accepted.~~
  **Resolved (2026-08-03):** the management API is now in scope — see "HTTP transport
  (`adapters/http`)." The admin UI consuming it is `packages/admin`
  (`docs/adr/0005-admin-webapp-package.md`), scoped as its own build exactly as this bullet
  anticipated, sequenced in `docs/plans/plan-management-plane.md`.
- **Billing/plan concepts.** There are none: knowhow has no seats, tiers, entitlements or usage limits.

## Prior art

Reuses two patterns already load-bearing in this repo rather than inventing new ones:
`spec-identity.md`'s hashed-credential-store-plus-`SECURITY DEFINER`-bootstrapping shape (applied
here to `accounts.user`/`accounts.invitation`/`accounts.session`/`accounts.password_reset`
instead of `identity.api_key` — including its pinned-to-the-default-pool consequence), and
`connectors/runtime`'s injected-randomness convention (`RandomSource`, from the backoff-jitter
fix) — applied here as `SecureTokenGenerator`, for the same rule-testing reason: no
non-deterministic values reachable from a unit test.

## Amendment (2026-12-18): GitHub connections (Phases 7B and 7D)

`spec-projects.md` "Phasing" Phases 7B/7D; `spec-projects.md` "GitHub sources contract" is the product
contract. Six more thin wrappers in `app/github-connections.ts`, all `manage Project` (admin-only, same CASL subject as
above) and all taking `tenantId`, the actor and the **session id** from the session, never from the caller. The session
id is what GitHub's single-use `state` is bound to.

| Wrapper | Delegates to (`GithubConnectionAdmin`) |
|---|---|
| `StartAccountGithubConnection` | `start`: mints the session-bound `state`, returns the manifest to post (or resumes at the install page) |
| `CompleteAccountGithubManifest` | `completeManifest`: consumes `state`, exchanges the code, seals the app key, returns the install URL |
| `CompleteAccountGithubInstall` | `completeInstall`: consumes `state`, proves the installing user can reach `installation_id`, records it |
| `ListAccountGithubConnections`, `DisconnectAccountGithub` | `list`; `disconnect` (deletes that connection's sealed secrets only) |
| `ListAccountGithubRepositories` | `listRepositories` (the repo picker, fed by a freshly minted installation token) |

Routes (`adapters/http/github-handlers.ts`, only when `projects.github` is wired): `GET /github/connections`,
`POST /github/connections/start`, `GET /github/manifest-callback`, `GET /github/setup-callback`,
`DELETE /github/connections/{id}`, `GET /github/connections/{id}/repositories`. The two callbacks are browser
navigations authenticated by the session cookie (a top-level GET sends it under `SameSite=Lax`) and by the single-use,
session-bound `state`; they answer 302 to a fixed per-outcome location (`/admin/projects?github=connected|error|requested`)
and never put a code, state or token in a redirect or a log. The repositories route shares the discovery route's
per-user rate limit because each call reaches GitHub. Errors: `ValidationError` 400 with the field name only;
`ForbiddenError` 403; a revoked installation 409 `github_connection_revoked`; a GitHub failure 502 `github_unavailable`;
anything else 503 with the error name only. No response, DTO or log line carries a secret. **Flags:** the whole group is
one optional `github` dep under `projects`, wired only when `PROJECTS_GITHUB_ENABLED` or `PROJECTS_GITHUB_PAT_ENABLED`
is on (`compose-projects-github.ts`); with both off every route is a 404. Each write emits a structured log line
(`github_connection_started`, `github_connection_installed`, `github_connection_removed`) as the other project writes do.

## Amendment (2026-12-21): Credentialed project sources (Phase 8)

`spec-projects.md` "Credentialed sources contract". No new CASL subject: `manage Project` (admin) gates every write, `read Project`
members see sources. `GET /session` gains `credentialedSources` (per type booleans, all false while
`PROJECTS_CREDENTIALED_SOURCES_ENABLED` is off). The source DTO gains `hasCredential` (only when true, admin only) and never carries a
token. Source config is size capped (at most 30 keys, strings at most 2000 characters) and descriptors reject unknown keys. A credential
replace sends `{config: {token}}` and keeps the stored target. **Audit:** `project_source_added` carries `credentialSet` and
`project_source_updated` carries `credentialReplaced` (booleans read from `config.token`, so every credentialed descriptor names its
secret field `token`); no audit line holds a value. Probe failures return a generic validation error, rate limited per tenant.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 3, P3-1; `spec-shared-memory.md` P3-D8)

- **R15 (as built, P3-14).** `RemoveMember` gains a third independent step beside key and session revocation: purge
  the member's `private` notes through an `accounts/`-owned `MemberNotePurger` port (`domain/agent-note-ports.ts`;
  the composition root implements it with agent-notes' `ForgetAllNotes` in `privateOnly` mode). The three steps settle
  together; `org` notes are kept; idempotent. A failure increments `member_note_purge_failures_total`, is logged, and
  `RemoveMember` throws `MemberNotePurgeFailedError` after the other steps ran (the suspension stands; repeat the
  removal to finish). The step is absent when agent notes are off.
- **D6 (as built).** `DeleteAgentNoteByRef` behind `DELETE /api/accounts/agent-notes/{authorUuid}/{key}` (204, no
  body; 404 when agent notes are off), CASL `delete` on subject `AgentNote`, admins only, through the
  `AgentNoteDeleter` port (a delete event pushed through the runtime inbox). It never reads the note, so an admin can
  remove a private note without seeing it. It logs `accounts.agent_note_deleted_by_admin` with tenant, author and key,
  never a body; there is no counter. The earlier `/api/accounts/memory/notes` route and `MemoryNote` subject were
  not used. Decisions: `spec-shared-memory.md` "Phase 3 as built".

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 4, P4-1; `spec-shared-memory.md` "Phase 4 decisions")

- New CASL subject `MemoryCosting` (P4-D7): `read` for admin and member, `manage` admin only. Use cases
  `GetMemoryCosting` (settings plus the read-only spend/last-run readout) and `SetMemoryCosting` wrap indexing's
  `MemoryCostingAdmin` and an `llm-usage`-backed `MemorySpendReader` port owned by `accounts/`; the tenant comes
  from the session, never the body. Routes `GET`/`PUT /api/accounts/memory-costing`, always mounted by `apps/server` (the `OBSERVATIONS_ADMIN_ENABLED` flag was removed 2026-12-28; the `memoryCosting` group stays optional at the package level, and absent it the routes 404); the session payload gains `observationsEnabled`.
- Validation at the wrapper: closed model-tier enum, integer micro-USD, `daily|monthly`, `alertPercent` 1-99, and
  a TTL is rejected while the expiry sweep is off (P4-D6). A change logs `memory_costing.settings_changed` (P4-D9).

## Amendment 2026-12-29: memory groups (G0 decided; G1 built 2026-12-29)

Source: `docs/specs/spec-shared-memory.md` "Phase G decisions" and `docs/plans/plan-memory-groups.md`. New tables `accounts."group"` and `accounts.group_member` (migration `0012_*`, tenant RLS, `source` `local|directory`), use cases `CreateGroup`, `RenameGroup`, `DeleteGroup`, `AddGroupMember`, `RemoveGroupMember`, `ListGroups`, `ListMemberGroupIds`; CASL subject `Group` (`read` both roles, member list filtered to own groups; `manage` admin only); routes `/api/accounts/groups*` and `/api/accounts/groups/mine`; `RemoveMember` deletes the member's group memberships in the same use case (their group notes stay); at most 50 groups per member (200 hard max), refused at write time; Admin SPA Groups screen. Query-time authorization stays out of this spec's scope except that `accounts/` exposes the read `ListMemberGroupIds` to the composition-root bridge.

## Reflect settings, built 2026-12-29 (`plan-memory-reflect.md` Phase 2)

`memory_costing_settings` gains `reflectEnabled` (default off: the per-tenant consent for sending notes the viewer can read, private, group and org, to the configured model for `knowhow_reflect`),
`reflectSpendLimitMicroUsd` (null = none) and `reflectMemberRatePerMin` (default 6, 1 to 600; the hourly cap is ten times it). `GET`/`PUT /api/accounts/memory-costing` carry the three fields (same strict body, same CASL `MemoryCosting`: read both roles, manage admin). **Enabling reflect needs a reflect spend limit** (checked on the merged state; observations' `perRunTokenCap` does not count, because a per-run cap cannot bound an interactive tool over a period); clearing the limit while reflect is on is refused; turning reflect off is always allowed. `GET /api/accounts/memory-costing/spend` gains `spend.reflect` (`spendUsd`, `unpriced`, `inputTokens`, `outputTokens`, `callCount`: the `memory_reflect` call site only, same period, never added to the observations figures). The admin screen shows a consent switch whose hint states the egress (including group notes), the limit, the rate and the reflect spend readout. The change audit line (`accounts.memory_costing_changed`) lists the new fields like any other.

**G1 as built (2026-12-29).** Migration `accounts` `0012_accounts_groups.sql` (adds `UNIQUE (tenant_id, id)` on `accounts.user` so both `group_member` foreign keys carry the tenant: a membership cannot join a group and a user of different tenants; `name` is `citext`, unique per tenant, 1-80 characters). Use cases live in one file, `accounts/app/groups.ts`; the Postgres adapter is `PgGroupRepository`; `RemoveMember` takes an optional `groupMemberships` port and settles the membership delete together with the key and session revokes (a failing step never blocks the others; repeating the removal retries). Routes (all session-authenticated, tenant from the session, strict bodies): `GET|POST /api/accounts/groups`, `GET /api/accounts/groups/mine`, `PATCH|DELETE /api/accounts/groups/{id}`, `GET|POST /api/accounts/groups/{id}/members`, `DELETE /api/accounts/groups/{id}/members/{userId}`; a non-uuid id answers 404 like an absent group; conflicts answer 409 with a closed `error` (`name_taken`, `member_cap`, `user_not_active`, `directory_readonly`). The routes are always mounted by the composition root (the group flag was removed 2026-12-29, owner decision) and `GET /session` reports `groupsEnabled` (false only for a server built without the group routes); member removal always drops memberships. Metrics (closed enums, seeded at 0, no tenant/member/group label): `accounts_group_changes_total{op=create|rename|delete|member_add|member_remove,source=local|directory}` and `accounts_group_requests_total{route,outcome}`. Audit lines carry ids only: `accounts.group_created|group_renamed|group_deleted|group_member_added|group_member_removed`. Admin SPA: Groups screen (`/admin/groups`, shown only when `groupsEnabled`). Not built here: the delete-confirmation note count (needs an indexing count port; G4) and everything that reads groups for visibility (G2).

## Amendment 2026-12-29: memory groups, bridge reads (plan-memory-groups.md G3; built)

Two internal use cases (no role check, never an HTTP route; the composition root bridges them to `agent-notes`): `ListMemberGroups({tenantId, userId})` returns the member's own live groups as `{id, name}` (the id set is the one `ListMemberGroupIds` gives the viewer predicate; names only label it), used to resolve a share target and to name a group to a reader inside it; `ExistingGroupIds({tenantId, groupIds})` returns which of the given ids are live groups of the tenant, used by the group hygiene job and the belief job. Neither is cached: a removal or delete shows on the very next call.

## Amendment 2026-12-29: directory group sync (plan-memory-groups.md G5; built)

`GroupRepository.applyDirectorySnapshot({tenantId, userId, groups, maxGroupsPerMember})` replaces ONE active user's `source = 'directory'` memberships with a snapshot in one transaction (user row locked `FOR UPDATE`; directory groups matched by `external_id` and created when new, serialised by a transaction advisory lock because `(tenant_id, external_id)` has no unique index; a name held by another group is ignored; the per-member cap counts local and directory rows together; `local` rows are never read or written; a non-active user gets nothing). No migration. The use case `SyncDirectoryGroups` (`accounts/app/sync-directory-groups.ts`) calls the plugin's `GroupDirectoryPort` (3000 ms), validates the answer strictly (any bad entry rejects the whole snapshot) and never throws; `CompleteSsoLogin` calls it after minting the session when a `directorySync` dependency is wired, so the sign-in is never blocked or failed by the directory. `NoOpGroupDirectoryPort` is the fail-closed default (`unavailable`). Directory groups stay read-only to admins (`directory_readonly`, unchanged from G1). The staleness limit (`KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS`, `apps/server/src/config/group-directory.config.ts`) is passed to `ListMemberGroupIds` and `ListMemberGroups` (it replaced a hard-coded 24 h in `main.ts`). Metrics: `accounts_group_directory_sync_total{outcome}`, `accounts_group_directory_last_success_timestamp_seconds`, `accounts_group_changes_total{op,source=directory}`. Tests: unit (`sync-directory-groups.test.ts`), integration (`pg-group-repository.integration.test.ts`, "applyDirectorySnapshot"), law `laws/db/group-directory-membership.test.ts`.

## Amendment 2026-12-30: audit events and routes (seam only)

New CASL subject `AuditExport`: `manage` for an admin, nothing for a member. New routes under `/api/accounts/audit/` (`events`, `events/export.ndjson`, `siem`, `siem/test`, `retention`, `status`), all admin only and all answering 404 `audit_unavailable` when no plugin supplies the audit facet. The HTTP edge gains one close hook that emits an event per authenticated state-changing request, plus explicit events for sign-in, SSO sign-in, sign-out and export. `accounts/` still owns no audit table. Details and limits: `docs/tenant-guides/audit-export.md`.

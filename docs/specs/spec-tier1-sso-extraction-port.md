# Spec: the SSO plugin seam in `accounts/`

Status: **Decided, implemented (2026-12-25).** Decision record: `docs/adr/0009-tier1-plugin-loading-mechanism.md`. Supersedes
the licence-gated 2026-08 version of this spec (git history, commit 37f82ab). There are no licence keys, no validator and no
"if licensed" check anywhere in this design.

## What this is

Single sign-on is delivered by a private plugin package, not by this repo. This spec fixes the seam: the two ports the plugin
implements, what the open `accounts/` module keeps, and the fail-closed defaults. Without a plugin the server is password-only
and behaves exactly as it did before SSO existed.

## The ports (`packages/tier1-ports/src/sso-provider.ts`, types only, plain DTOs)

- `SsoLoginPort` (consumer: accounts login and invite flows): `resolveLoginMethod`, `completeLogin`, `linkIdentity`,
  `abandonLogin`, `isSsoEnforced`, `isSsoConfigured`, `isDomainClaimedByOtherTenant`.
- `SsoAdminPort` (consumer: accounts management use cases): `configure`, `update`, `getConfig`, `disable`. CASL has already
  been checked by the host; the port carries no role or session.
- `SsoPluginModule` / `SsoPlugin` / `SsoPluginDeps`: the handshake (ADR 0009).

Every method resolves and never throws. Contractual MUSTs for the plugin, each covered by the plugin's own contract tests:
the allowed email domain matches only an exact single-`@` label (`attacker@acme.com.evil.com` never matches `acme.com`);
every outbound IdP or JWKS URL passes `deps.isAllowedHost`, follows no redirect and is capped at 1 MiB; the client secret is
never logged or returned; `completeLogin` never returns a session; `browserBinding.stateHash` is the lowercase hex SHA-256 of
the callback's `state`.

## What stays in `accounts/` (open repo)

| Concern | Where |
|---|---|
| Routes `GET /login-method`, `GET /sso/callback`, `GET/POST/PUT /sso-config`, `POST /sso-config/disable` | `adapters/http/sso-handlers.ts`, always mounted |
| Binding cookie `knowhow_sso_<hash16>` (HttpOnly, Lax, Max-Age 600, Path `/api/accounts`) | `adapters/http/session-cookie.ts` |
| Rate limits: `authIp` + `authEmail` on discovery, `authIp` on the callback, `ssoConfigTenant` on config writes | `adapters/http/rate-limiter.ts` |
| CASL subject `SsoConfig` (read: admin and member; manage: admin), checked before the port; tenant from the session only | `domain/authorization.ts`, `app/sso-config.ts` |
| JIT provisioning and sessions | `app/complete-sso-login.ts` |
| Enforcement and claims | `Login`, `AcceptInvitation`, `PreviewInviteLink`/`JoinViaInviteLink`, `CreateInviteLink` take an optional `sso` port |
| Fail-closed wrapper and 3000 ms budget (12000 ms for `completeLogin`/`configure`/`update`) | `app/sso-guard.ts` (`guardSso`) |
| No-op default | `domain/sso-noop.ts` (`NOOP_SSO`) |

### Just-in-time provisioning (two steps)

`completeLogin` returns `existing_identity {tenantId, userId}` or `needs_resolution {tenantId, email, issuer, subject}`.

- `existing_identity`: the host loads the user, requires it to be active, mints a session. It never inserts.
- `needs_resolution`: the host finds the user by email. An active user of that tenant is used; a suspended user or a user of
  another tenant is refused (`unauthenticated`). With no user, `InvitationRepository.provisionSsoUser` claims the newest pending invitation for the email
  (pending, unexpired, sender still an active admin) and inserts a passwordless user with the invited role, or `member`, in
  one transaction: a failed insert or a lost race rolls the claim back, so the invitation stays pending. A lost email race re-finds the winner's row. Then `linkIdentity` (idempotent;
  a different user for the same `(tenant, issuer, subject)` is `conflict`), then `mintSession`.
- A failed link leaves a harmless passwordless user; the retry finds it and converges. No compensation is needed.

### No-op behaviour (no plugin)

`login-method` is `{method:"password"}`; the callback redirects to `/admin/login?ssoError=sign_in_failed`; `GET sso-config` is
`{config:null, available:false}`; config writes are `404 {error:"sso_unavailable"}`. Nothing consults the plugin ports.

### Failure mapping

`guardSso` maps a throwing, rejecting or hanging (over 3000 ms, or 12000 ms for the IdP-calling `completeLogin`, `configure` and `update`) plugin to: login-method `password`, `completeLogin`
`idp_unavailable`, `linkIdentity` `unavailable`, config operations `unavailable`, and `true` for `isSsoEnforced`,
`isSsoConfigured` and `isDomainClaimedByOtherTenant`.

Plugin reason to HTTP: `already_exists` 409, `domain_taken` 409, `not_found` 404, `discovery_failed` 400, `invalid_domain` 400,
`enforcement_not_allowed` 409, `unavailable` 503 (404 `sso_unavailable` when no plugin is loaded). Callback failures redirect
to `/admin/login?ssoError=` one of `idp_unavailable`, `domain_not_allowed`, `email_not_verified`, `sign_in_failed`.

## Invite-link join race

The join transaction cannot lock the plugin's SSO data (architecture rule 9: no port call inside the caller's transaction,
rule 11: the plugin owns the data). `JoinViaInviteLink` checks `isSsoConfigured` before the join and again after the member row
commits. If SSO was configured in between, it mints no session and answers `joined_sign_in_required` (HTTP 202 `{ "outcome": "joined_sign_in_required" }`, no cookie), not
`sso_required`, because the account already exists and a retry would answer email-in-use. The admin join screen shows "Your account
was created; sign in to continue". The member row stays: it belongs to
an allowed domain with the member role, and `login` still applies `isSsoEnforced` after the password verifies.

## Admin UI

The login screen asks the server for the login method after the email is submitted and redirects to the provider's start URL
when the answer is `sso`, unless `passwordAllowed` is true (SSO not enforced) and a password was typed: then it posts
`POST /login` directly, so an administrator can still sign in when the identity provider is down. Any failure or odd answer
falls through to the password, except a 429 from discovery: the login form then shows "Too many attempts, try again shortly." and posts nothing. `GET /login-method` has its own rate-limit buckets (per IP: burst 20, 1 token per 2 s; per
client IP plus email: burst 10, 1 token per 30 s; keyed by both so a third party cannot drain a victim's bucket), separate from the login buckets, so the discovery call before each submit does not use up
the attempts of `POST /login` (per IP: burst 10; per email: burst 5). There is no SSO-specific UI and no admin
SSO screen: administrators configure SSO with the management API (`docs/tenant-guides/sso.md`).

## Open questions

1. Drop the orphaned `accounts.oidc_*` tables and migrations 0005-0009 (ADR 0009, Consequences)?
2. Plugin gets the host's default pool in v1. A dedicated database role is optional hardening.
3. `isSsoEnforced` and `isSsoConfigured` fail closed when the plugin errors: `guardSso` throws `SsoUnavailableError` (like
   `isDomainClaimedByOtherTenant`), so an enforced tenant cannot use a password during a plugin outage and no session is minted.
   The user is told it is an outage, not a wrong password: after a verified password `Login` answers `sso_unavailable`
   (`POST /login` 503 `{ "error": "sso_unavailable" }`; the login screen shows "Single sign-on is temporarily unavailable; try again shortly."),
   and invitation accept, join and join preview answer 503 `sso_unavailable`. A wrong password still gets the uniform 401 (the
   outage is only observed after the password verifies, so nothing leaks). A verified password for a tenant that really enforces
   SSO answers 403 `{ "error": "sso_required" }`; the login screen re-runs discovery and follows the IdP, or says to contact the administrator.
   The post-commit join re-check treats an outage as `joined_sign_in_required`. The recovery is to unset `KNOWHOW_SSO_PLUGIN` and restart. An owner who prefers fail-open must change `guardSso`.
4. A generic, schema-driven `/admin/sso` panel, only if a customer asks.

## Amendment 2026-12-30: optional `groupsClaim` on the config DTOs

`ConfigureSsoOidcInput`, `UpdateSsoOidcInput` and `SsoOidcConfig` gain an optional `groupsClaim` (1-64 characters, `^[A-Za-z0-9_.:/-]+$`, so no whitespace). `POST` and `PUT /api/accounts/sso-config` accept it and `GET` echoes it when set. It is additive: the API version stays 1. `PUT` is a full replace, so a body without it clears the setting. There is no admin screen for SSO in this repo, so the field is documented in `docs/tenant-guides/sso.md` only.

## Amendment 2026-12-29: memory groups (G5; built 2026-12-29)

Source: `docs/specs/spec-shared-memory.md` "Phase G decisions" and `docs/plans/plan-memory-groups.md`. The plugin may expose an optional `directory?: GroupDirectoryPort` (`@knowhow/tier1-ports` `group-directory.ts`); `SSO_PLUGIN_API_VERSION` stays 1 (additive). **As built:** a pull. After a successful SSO sign-in the host calls `listUserGroups({tenantId, userId, email})`, which returns a FULL snapshot `{ok:true, groups:[{externalId, name}]}` (at most 200; ids 1-200 chars, names 1-80 after trimming, no control characters) or `{ok:false, reason:'unavailable'}`. The host's `SyncDirectoryGroups` (accounts) applies it to `source = 'directory'` rows only: groups are matched by `externalId` and created when new (a name already held by another group is ignored, never merged), memberships are upserted with `synced_at = now()`, and the user's directory rows missing from the snapshot are deleted. `SsoCompleteResult.groups` and a `DirectoryGroupSink` handed to the plugin were NOT built (decision: one pull, the plugin never writes `accounts` tables). Fail closed: a throw, a timeout (3000 ms), `ok:false` or ANY malformed entry changes nothing and never adds a membership; rows already held lapse after `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` (default 24, `0` disables expiry). A plugin without `directory` means nothing is ever synced (the host's no-op default answers `unavailable`). The sync never blocks or fails the sign-in. Guide: `docs/tenant-guides/sso-directory-plugin.md`. Directory groups are read-only to admins; stale directory memberships (default 24 h) are ignored by the lookup. No licence check in open code; the plugin itself lives in `knowhow-enterprise`. Port frozen and built in plan phase G5.

## Amendment 2026-12-30: optional `audit` facet

`SsoPlugin` gains an optional `audit?: AuditPlugin` (`audit-export.ts`). It is additive, so the API version stays 1. The host owns the HTTP surface (routes, CASL subject `AuditExport`, four per-tenant rate-limit buckets (config writes, export, reads, `DELETE siem`), CSRF posture, the NDJSON export) and the capture of events at the request edge; the plugin answers port calls. With no facet the host registers no capture hook and starts no timer, and the routes answer 404 `audit_unavailable`. Port failures are mapped like the SSO ports (a throw, a timeout or `ok: false` is a 503 on the management routes and a counted, dropped event on the emit path); the emit path is fire-and-forget and bounded (3 second budget, at most 32 calls in flight). See `docs/tenant-guides/audit-export.md`.

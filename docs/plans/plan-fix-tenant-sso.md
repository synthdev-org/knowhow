# Plan: Fix tenant OIDC single sign-on

**Status: Approved (2026-12-16); Phases 0, 1, 2, 3 and 4 done.** No PRD. Sequences phase 0 of the "OAuth2 and OIDC SSO" stage 1
spec (section 1.6, defects D1-D10; linking rules from its section 6) on top of `spec-sso.md`.
The user approved decisions P1-P10 as written on 2026-12-16; `spec-sso.md` records them.
Follows `docs/rules/architecture.md` (rules 2-4, 10-13) and `docs/rules/rule-testing.md`.

## Scope

**In scope:** make per-tenant OIDC SSO work with a real IdP and safe to leave on: D1-D10, linking
an existing user on first SSO sign-in, and the four related gaps (G1-G4) found while verifying.

**Out of scope:** Google/GitHub login; onboarding wizard; signup, invite-accept and reset screens;
removing passwords (the password path keeps its behaviour); DNS TXT domain ownership proof
(follow-up, required before anyone outside our own company uses an instance); Microsoft Entra ID
(sends no `email_verified` claim, so it can neither link nor provision); revoking password sessions
when enforcement is turned on. (Honouring a pending invitation's role at SSO provisioning was
listed here; the user approved it on 2026-12-16 after Phases 1-4, see `spec-sso.md`.)

## Defects, verified against the code (2026-12-16)

Read from source; nothing was run. Paths are under `packages/accounts/src/` unless stated.

| # | Verdict | Evidence |
|---|---|---|
| D1 | Confirmed | `adapters/http/oidc-client-http.ts`: `buildAuthorizeUrl` appends `/authorize`; `authorizationEndpoint` is parsed and never used |
| D2 | Confirmed | same file, `discover()`: `token_endpoint`/`jwks_uri` origin must equal the issuer's. That Google uses other origins is provider knowledge, not checked here |
| D3 | Confirmed, one correction | `domain/oidc-authentication-method.ts` provisions on any unknown `sub`; the unique email then fails. This hits existing users. An invited but not yet accepted email has no user row, so it is provisioned as `member` and the invitation's role is lost |
| D4 | Confirmed | migration 0005 has no unique on `allowed_email_domain`; 0006 `resolve_oidc_config_by_domain` is `LIMIT 1` with no status filter |
| D5 | Confirmed | `app/start-oidc-login.ts` stores only tenant/state/verifier; `handleSsoCallback` reads no cookie |
| D6 | Confirmed | no `nonce` in the authorize URL, the attempt table or the token check |
| D7 | Confirmed | `pg-oidc-config-repository.ts`: `UPDATE_SQL` never sets `status`; insert hits `UNIQUE(tenant_id)` |
| D8 | Confirmed, wider | `UPDATE_SQL` keeps `has_been_used_successfully`; `UpdateOidcConfig` checks the old flag, so one call can change the issuer and enable enforcement |
| D9 | Confirmed | `apps/server/src/main.ts` passes `isAllowedIssuerHostInProduction`; `net-guards` `allowPrivateNetwork` is unused by accounts |
| D10 | Confirmed | `exchangeCode` sends `client_secret` in the body only |
| G1 | New | `oidc_identity` has no issuer. After an issuer change, an equal `sub` from the new IdP signs in as the old user |
| G2 | New | the discovery document's `issuer` is never compared with the configured issuer |
| G3 | New | a missing `email_verified` is reported as `invalid_signature`, even for an already linked user |
| G4 | New | Google: an account outside the Workspace can hold a verified address in the domain; only the `hd` claim proves membership |

`m9-sso-login.e2e.test.ts` passes because the mock IdP is same-origin, `/authorize` is never
visited and the test allows any host.

## Decisions, approved by the user (2026-12-16)

| # | Decision | Approved as written | Status |
|---|---|---|---|
| P1 | Linking | On first SSO sign-in, link an existing user only if: the provider says the email is verified, its domain is the tenant's configured domain, the user is in that tenant and is not suspended (and `hd` matches, for Google). Afterwards match on issuer + subject only. Residual: a reassigned mailbox inherits the account; a tenant admin who controls the IdP can sign in as any user of their own tenant in that domain | Approved |
| P2 | Domains | One active config per domain; refuse public mail domains; DNS TXT proof later. Residual: the first claimant wins, so a stranger can still squat an unclaimed company domain and receive its users at their IdP | Approved |
| P3 | Real-IdP gate | Google Workspace, else a free Okta tenant | Approved |
| P4 | Existing duplicate domain claims | The migration disables every config sharing a domain (we cannot tell which is legitimate). Password login keeps working, but users provisioned by SSO have no password and are locked out until an admin re-saves a config | Approved |
| P5 | Cross-origin endpoints | Drop the same-origin rule. Require instead: discovery `issuer` equals the configured issuer, and every endpoint (authorize, token, JWKS) passes the https + public-host guard. No redirects, as today | Approved |
| P6 | Second subject | Refuse to link a user who already has another `sub` for the same issuer (`sign_in_failed`, logged). Recovery is manual: delete the `oidc_identity` row | Approved |
| P7 | Internal IdPs | `ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK`, default `false`, instance-wide. https stays required; link-local (cloud metadata) stays blocked. With it on, any tenant admin can make the server call internal hosts: single-company installs only | Approved |
| P8 | Changing issuer, client id, client secret or allowed email domain | Clears "tested" and turns enforcement off. The domain is compared ignoring case (added 2026-12-16). The secret is compared after decryption, so retyping the same one changes nothing (added 2026-12-16) | Approved |
| P9 | Saving a disabled config | Re-enables it, with enforcement off | Approved |
| P10 | IdP discovery fails at login start | Not enforced: offer the password form. Enforced: show "sign-in service unavailable" | Approved |

## Phase 0: Ratify and amend the spec

**Why first:** P1-P10 change `spec-sso.md` (R3, R7, R10, R11, the `OidcClient` port); a plan
decides nothing.

- The owner approves or changes P1-P10.
- Amend `docs/specs/spec-sso.md` with a dated section; fix its "default on" drift (SSO is off until
  an `ACCOUNTS_OIDC_*`/`ACCOUNTS_SSO_ENABLED` variable is set).

**Tests:** N/A, documents only. **Observability & rollback:** N/A, `git revert`.
**Acceptance:** the amendment is merged and P1-P10 each read approved or changed.

## Phase 1: Config safety (D4, D7, D8)

**Why first:** these are holes wherever SSO is on today, and linking (Phase 4) widens what they give.

- `domain/email-domain.ts` (extend): normalise (trim, lowercase, strip trailing dot, reject `@` or
  no dot) and `isPublicMailDomain` over a short constant list (gmail.com, googlemail.com,
  outlook.com, hotmail.com, live.com, msn.com, yahoo.com, icloud.com, me.com, aol.com, proton.me,
  protonmail.com, gmx.com, mail.com, zoho.com, yandex.com). Shortcut: a fixed list, not the public
  suffix list; DNS proof replaces it.
- `ConfigureOidc`/`UpdateOidcConfig` refuse public domains. `ResolveLoginMethod` and the
  provisioning gate also ignore them, which covers rows saved earlier.
- Migration `0007`: partial unique index on `oidc_config (allowed_email_domain) WHERE status =
  'active'`, after disabling duplicates (P4) and clearing their enforcement. The table has FORCE RLS,
  so the data step runs between `NO FORCE` and `FORCE ROW LEVEL SECURITY` inside the migration's own
  transaction. `CREATE OR REPLACE` the domain resolver with `status = 'active'` (same signature).
- `PgOidcConfigRepository`: unique violation on that index becomes `OidcDomainTakenError` (insert
  and update); map it to 409 `domain_taken` in `oidc-handlers.ts` and to copy in `SsoSettingsScreen`.
- `UPDATE_SQL`: set `status = 'active'`; when issuer, client id, secret or domain (ignoring case) changes, or the row was disabled,
  set `has_been_used_successfully = false` and `sso_enforced = false` in the same statement (P8, P9).
  The statement decides, so the admin form's resent `ssoEnforced: true` cannot survive a change.

**Tests:** unit for domain normalise/public list, the two use cases' refusals and
`SsoSettingsScreen`'s `domain_taken` copy. Integration
(`pg-oidc-config-repository`): second tenant gets `OidcDomainTakenError`; a disabled config frees
the domain and can be re-enabled; issuer change clears both flags; migration 0007 run on seeded
duplicates disables them and leaves RLS forced (`lint:schema` passes).

**Observability & rollback:** log `userId`, `tenantId`, domain on a refused claim. Before deploy run
`SELECT allowed_email_domain, count(*) FROM accounts.oidc_config WHERE status='active' GROUP BY 1
HAVING count(*) > 1` as the owner role. Rollback: old image works with the index in place (a
duplicate save returns 503); `DROP INDEX` if needed. Disabled rows are re-enabled by saving.

**Acceptance:** criterion "two tenants cannot claim one domain" passes against real Postgres.

## Phase 2: Bind the callback to the browser and the token (D5, D6)

**Why here:** closes login CSRF before linking makes a forged sign-in worth more.

- Migration `0008`: nullable `nonce` and `browser_binding_hash` on `oidc_login_attempt`; new
  SECURITY DEFINER `resolve_oidc_login_attempt_bound` returning them. Leave the old function for
  rollback.
- `StartOidcLogin` generates nonce and binding secret with the existing `SecureTokenGenerator`,
  stores the binding as `hashOpaqueToken`, returns it beside `startUrl`.
- `handleLoginMethod` and `handleStartOidc` set it as an `HttpOnly; Secure; SameSite=Lax;
  Path=/api/accounts; Max-Age=600` cookie named per attempt (prefix of the state hash, so two tabs
  do not clash), beside `session-cookie.ts`. **It must not appear in the JSON body**: today
  `handleLoginMethod` sends the whole use-case result.
- `CompleteOidcLogin` rejects, before consuming the attempt or calling the IdP, a missing or wrong
  cookie or an attempt without nonce/binding (`invalid_or_expired_attempt`). The callback clears the
  cookie. `exchangeCode` takes the expected nonce and requires an exact match.

**Tests:** unit for both rejections, nonce mismatch and "body carries no binding secret".
Integration: resolver round trip. E2E: m9 carries the cookie and nonce; add one assertion that the
same callback without the cookie mints no session.

**Observability & rollback:** reason label `binding_mismatch`/`nonce_mismatch` on the existing
`knowhow.accounts.sso.login.failures`. Sign-ins in flight during deploy fail once. Columns are
nullable, so the old image keeps working.

**Acceptance:** a callback from a browser without the cookie, or with a wrong nonce, gets no session.

## Phase 3: Work with real IdPs (D1, D2, D9, D10, G2)

- `AuthorizeUrlInput` takes `authorizationEndpoint`; `StartOidcLogin` calls `discover()` first.
  `buildAuthorizeUrl` stays pure and preserves the endpoint's existing query string. On discovery
  failure apply P10: `ResolveLoginMethod` returns `password` when not enforced, else a typed error
  that both login-start handlers answer as 503 `{error:"idp_unavailable"}`. `LoginScreen`'s
  `errorStateFrom` checks that body before its generic 503 branch and shows the existing copy.
- `discover()`: replace the same-origin check with P5. Issuer comparison reuses `canonicalizeIssuer`;
  `endpoint_mismatch` becomes `issuer_mismatch`/`disallowed_host`.
- Token endpoint auth: read `token_endpoint_auth_methods_supported`; use `client_secret_post` if
  listed, otherwise `client_secret_basic` (the OIDC default), form-encoding id and secret before
  base64 (RFC 6749 2.3.1).
- `net-guards`: keep link-local blocked even with `allowPrivateNetwork` (also tightens the wiki
  Confluence guard). `accounts.config.ts` loads `ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK`
  (literal `"true"` only); `main.ts` wires it into the `HttpOidcClient` predicate; add it to
  `docker-compose.yml`. Document `NODE_EXTRA_CA_CERTS` for a private CA and pass it through.
- `oidc-test-fixtures`: options for a separate endpoint origin (a second local server), a custom
  authorize path, the auth methods list, and a `tokenResponse` that can check the request.
  Defaults stay as today (identity's tests and m11 share the fixture).

**Tests:** unit for authorize URL, issuer mismatch, each cross-endpoint host refusal, both auth
methods, config parsing, link-local with the flag on, P10 both branches, `LoginScreen`'s 503
`idp_unavailable` copy. Integration
(`oidc-client-http`): the full exchange against the two-origin fixture with basic auth. E2E: m9 runs
against the two-origin, custom-path fixture and follows the returned `startUrl`'s path.

**Observability & rollback:** existing `oidc_discovery.failures{reason}`; log at boot when the
private-network flag is on. `GET /login-method` now makes one discovery call per SSO start, against
spec-sso's 300 ms p95: check it in Phase 5; cache for 60 s only if it misses. Rollback: previous
image, or `ACCOUNTS_SSO_ENABLED=false` (lifts enforcement; password login works).

**Acceptance:** m9 passes with endpoints on a different origin and a non-`/authorize` path.

## Phase 4: Link existing users (D3, G1, G3, G4)

**Why last:** needs unique domains (1), a bound callback (2) and reachable IdPs (3).

- Migration `0009`: add nullable `issuer` to `oidc_identity`, backfill from the tenant's config
  (same `NO FORCE`/`FORCE` bracket). The key is the configured `oidc_config.issuer` string,
  verbatim, both in the backfill and in lookups, so SQL and code cannot disagree. Backfill assumes
  existing identities came from the current issuer; check by hand if an issuer was ever changed.
  `UNIQUE (tenant_id, issuer, subject)` and `UNIQUE (tenant_id, user_id, issuer)`; drop
  `UNIQUE (tenant_id, subject)`. New resolver overload taking issuer; keep the old one.
- A pure function in `domain/` decides: `link | provision | refuse(reason)`, from the verified
  token, the config and the user found by `UserRepository.findByEmail`. Rules of P1, P6, G4; a user
  in another tenant or suspended is refused with the same generic outcome.
- `OidcAuthenticationMethod`: match (tenant, issuer, subject) first and apply no gate (R10
  unchanged); otherwise apply the function. `OidcIdentityRepository` gains `linkUser`; a
  unique-violation from two concurrent callbacks re-reads the identity.
- Token claims: require signature, `sub`, `nonce` always; `email`/`email_verified` only matter when
  no identity matches, and a missing `email_verified` means not verified (G3). Expose `hd`.
- Update `spec-sso.md`, `docs/documentation_index.md`, README, and add
  `docs/tenant-guides/sso.md` (IdP app, redirect URI, domain rule, enforcement).

**Tests:** unit, one per row of the policy table (link; unverified; other domain; public domain;
other tenant; suspended; second subject; missing or wrong `hd`; issuer changed relinks by email).
Integration: the two new unique constraints, backfill, resolver. E2E: m9 gains "register with a
password, then SSO sign-in returns the same user id and role".

**Observability & rollback:** `console.info` with `userId`/`tenantId`/issuer on every link (security
audit trail), counter `knowhow.accounts.sso.linked`, refusal reasons on `login.failures`. Old image
still inserts rows (issuer null; the new image ignores them and relinks by email, adding a second
row, which is harmless). Links made wrongly: delete the
`oidc_identity` rows and revoke that user's sessions.

**Acceptance:** a password user signs in by SSO with the same user id, role and tenant.

## Phase 5: Real-IdP gate

- Manual, on dogfood over https, with P3's IdP and Doppler values (`ACCOUNTS_OIDC_ENCRYPTION_KEY`,
  `ACCOUNTS_OIDC_REDIRECT_BASE_URL`): configure, sign in as an existing admin (links), sign in as a
  new user, enable enforcement, confirm password login is refused, disable and re-enable. Time
  `/login-method`. Needs the owner to create the OAuth client.

**Tests:** manual only; a third-party IdP is not a CI dependency (spec-sso acceptance scenario 2,
never recorded as run). **Observability & rollback:** `ACCOUNTS_SSO_ENABLED=false`.
**Acceptance:** date, IdP and result of each step recorded in `spec-sso.md`.

## Security review

- **Unauthenticated routes** (`login-method`, `sso/start`, `sso/callback`): existing per-IP and
  per-email rate limits stay; attempt rows are purged by the existing scheduler. New: they trigger
  an outbound discovery call, bounded by those limits and the 5 s timeout.
- **SSRF:** P5 widens which hosts a discovery document can name; each is host-guarded before every
  fetch and redirects stay rejected. The known DNS-rebinding gap in `net-guards` remains. P7 is the
  largest exposure and is off by default.
- **Account takeover:** linking is the new path; P1, P6, G1, G4, nonce and browser binding bound it.
- **Domain squatting:** residual under P2 while public signup is on by default. Do not expose an
  instance to other companies before DNS proof.
- **Secrets and data:** client secret handling unchanged; nonce and binding hashes expire with the
  attempt; no token or secret is logged. All new tenant columns stay under FORCE RLS.
- **Cross-tenant:** linking refuses a user of another tenant; `domain_taken` reveals only that the
  domain is claimed.

## Compatibility & rollout

- Migrations only add (one constraint is replaced) and old resolvers stay, so the previous image
  runs on the new schema. If `accounts_resolution` grants are applied by hand, grant EXECUTE on the
  two new functions before deploying.
- `PUT /oidc-config` can now return `domain_taken`, and may return `ssoEnforced: false` after an
  issuer, client or domain change. `GET /login-method` can now return `idp_unavailable`. `packages/admin`
  ships in the same release.
- Phases 1-4 can ship separately in order; each leaves password login working.
- From Phase 2 the host users browse must be the host in `ACCOUNTS_OIDC_REDIRECT_BASE_URL`, or the
  binding cookie is not sent back and every SSO sign-in fails. Check before deploy; say so in the
  tenant guide.
- An IdP outage affects only SSO; an enforced tenant's admin has no break-glass until the later
  login-link work, so set enforcement only after Phase 5 (the kill switch is the recovery).

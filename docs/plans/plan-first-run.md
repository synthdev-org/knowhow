# Plan: First-run flow of a self-hosted install

**Status: Proposed. Open questions Q1-Q8 below block the phases that name them.** No PRD; the
requirements are the five decisions the user confirmed. Sequences them on top of
`spec-accounts.md`, `spec-sso.md` and `docs/plans/plan-fix-tenant-sso.md`. Follows
`docs/rules/architecture.md` (rules 2-4, 9-14) and `docs/rules/rule-testing.md`.

**Goal:** a person installs knowhow, opens the admin site, claims the install, sets up sign-in in a
wizard, and colleagues join later.

## Decided by the user

1. One organisation per install.
2. The first visitor to sign up on an unclaimed install becomes its admin. No setup token, no
   configured email. The claim is atomic.
3. After the claim, users join only by admin invitation or by company OIDC SSO from the allowed
   domain (created on first sign-in). Open registration is closed.
4. The wizard configures OIDC SSO only. The admin keeps a password as fallback and may skip the step.
   GitHub/Google OAuth2 is on hold.
5. Install stays Docker Compose/Ansible. No Helm.

## What already exists

| Need | Existing | Gap |
|---|---|---|
| Sign up and create the org | `RegisterAccount`, `POST /register`, `ACCOUNTS_PUBLIC_SIGNUP_ENABLED` | open to anyone, any number of orgs; no CSRF check; no screen |
| Invite and accept | `InviteMember`, `AcceptInvitation`, `POST /invitations/accept`, Members screen | token only written to the log (`LoggingEmailSender`); no accept screen |
| OIDC SSO, domain rule, create on first sign-in, invited role | built (`spec-sso.md`, fix plan Phases 1-4) | none; its Phase 5 real-IdP gate has not run |
| SSO settings UI | `SsoSettingsScreen` / `SsoSettingsPanel` | not part of any first-run path |

## Open questions

Sent to the user on 2026-12-16. The plan is drafted on the recommended answers; a different answer
changes only the phase named.

| # | Question | Recommended | Phase |
|---|---|---|---|
| Q1 | How does an invitation link reach the invitee? | The invite response returns a one-time link that the admin copies and sends. No SMTP | 3 |
| Q2 | Existing installs with several orgs? | Keep them working; registration is closed; one-org applies to new installs only; no merge or delete | 1 |
| Q3 | No users but a tenant already exists (ops-provisioned, or a crashed signup)? | Exactly one tenant: the claim adopts it, **including its indexed data**. Several: refuse, ops fixes it | 1 |
| Q4 | What happens to `ACCOUNTS_PUBLIC_SIGNUP_ENABLED`? | Keep it. `false` still 404s the claim; `true` means "open until claimed" | 1 |
| Q5 | SSO needs `ACCOUNTS_OIDC_ENCRYPTION_KEY` and `ACCOUNTS_OIDC_REDIRECT_BASE_URL`, unset on a new install | The operator sets them (Ansible/compose); without them the wizard says so and offers Skip. No generated key | 4 |
| Q6 | Plain compose serves admin and API on different ports; sign-in needs a same-origin proxy (only Ansible `ingress` provides one) | Ansible is the supported path; document the proxy for compose-only; no proxy in the app | 4 |
| Q7 | Password reset is also only logged | Out of scope; follow-up. Keep logging the reset token, it is the operator's only recovery | - |
| Q8 | "Require SSO" also blocks the admin's password (`spec-sso.md` R12). Does "admin keeps a password" mean admins are exempt? | No change: the wizard never sets enforcement; it stays a later opt-in in settings; `ACCOUNTS_SSO_ENABLED=false` is the recovery | 4 |

## Scope

**In scope:** the claim (atomic, then closed), a claim screen, an accept-invitation screen with link
delivery, and a one-step onboarding wizard reusing the SSO form.

**Out of scope:** OAuth2 social login; setup token or configured admin email; SMTP (Q1); password
reset screens (Q7); Helm; merging or deleting orgs; changes to RLS or `identity/` (`tenancy/`
gains one method, Phase 1); the SSO
real-IdP gate (`plan-fix-tenant-sso.md` Phase 5, still to be run before customers rely on SSO).

## Assumptions this plan makes (flagged, not decided)

- "Claimed" means any `accounts.user` row exists. No new table and no backfill: existing installs
  with users are closed the moment they upgrade. Users are suspended, never deleted, so it cannot
  revert; Phase 1 checks that no code path deletes them.
- The claim reuses `POST /register` and its body. The screen prefills `companyKey` from the company
  name.
- A refused claim is `409 {error:"install_claimed"}` (the state is public anyway); the disabled gate
  stays `404`.
- The wizard is shown by redirecting there after a successful claim. No "onboarding done" flag;
  the SSO screen stays reachable from the nav.

## Phase 0: Amend the specs

**Why first:** closing registration changes `spec-accounts.md` ("Registration and the two-module
write", "Public signup gate"); a plan decides nothing.

- Record the five decisions and the answers to Q1-Q4 and Q8 in a dated `spec-accounts.md` section,
  including the accepted claim risk. Note Q8 in `spec-sso.md`. Update
  `docs/documentation_index.md`.

**Tests:** N/A, documents only. **Observability & rollback:** `git revert`.
**Acceptance:** Q1-Q8 each read answered.

## Phase 1: Atomic claim, then closed (Q2, Q3, Q4)

**Why here:** the server rule must hold before any screen invites a visitor to use it.

- Migration `0010`: `SECURITY DEFINER accounts.any_user_exists()`, same shape as
  `accounts.email_in_use` (0003). Where `accounts_resolution` grants are applied by hand, grant
  `EXECUTE` on it, to the role that runs `insertFirstAdmin` too. Like `email_in_use`, it sees all
  rows only if its owner is a superuser or has `BYPASSRLS` (true for the compose user).
- `UserRepository` (extend): `anyUserExists()` and `insertFirstAdmin(user): Promise<User | null>`.
  The second runs in one transaction: `pg_advisory_xact_lock`, then `any_user_exists()`, then the
  insert under the usual `app.tenant_id` RLS. Of two concurrent callers, the loser waits on the
  lock, sees the winner's row and gets `null`.
- `tenancy/`: `TenantProvisioner` gains `provisionSoleTenant({key, name}): Promise<ProvisionedTenant
  | null>`. Inside `tenancy/`, in one transaction under its own advisory lock: no tenant, insert it;
  exactly one, return it (the submitted key and name are ignored); several, `null`. Concurrent
  claimants therefore get the same tenant and no orphan is left, without wrapping a cross-module
  call in a transaction (rule 9). The adapter must run it all on one checked-out connection: it is
  wired with a `Pool` today, and separate `pool.query` calls would make the lock do nothing. Update
  the `TenantProvisioner` fakes (`accounts/app/test-support.ts`, `provision-tenant.test.ts`).
- `RegisterAccount`: refuse with `InstallClaimedError` if claimed; call `provisionSoleTenant`; refuse
  and log on `null` or a status other than `active` (a new `InstallUnavailableError`, 409
  `install_unavailable`; the screen says an operator must fix it); call `insertFirstAdmin`; `null` there is
  `InstallClaimedError` too. This replaces the `created: false` guard: the claim lock now stops a
  second admin. The organisation name is the first claimant's, even if another wins the user insert.
- Wiki provisioning after the insert: `upsertTenantConfig` overwrites, so on an adopted tenant write
  it only when `getTenantConfig` returns `null`. Check that wiki-ingress `provision` is safe to repeat.
- Map `InstallClaimedError` to 409 in `mapUseCaseError` (otherwise it is a 503).
- `handleRegister`: require the double-submit CSRF token, as `handleLogin` does. Without it, any web
  page a user visits could claim an unclaimed install on their private network with a
  `text/plain` POST and a password of its choosing.
- `GET /api/accounts/install` returns `{claimed, signupEnabled}`, per-IP rate limited like `/csrf`.
  Add both to `contract.ts`.
- Update the README's `curl` registration (fetch `/csrf` first). `wp7-smoke-fixture.ts` seeds its org
  through the provisioner and repository, not `RegisterAccount`, so it can never adopt a real tenant.
- Existing tests: every HTTP `register` caller now needs the CSRF cookie and header (m4, m9, m11, the
  accounts HTTP integration tests, `auth-handlers.test.ts`). m4 and m9 register two orgs on one
  database: seed the second through the provisioner and repository ports. `migrate.test.ts` must list
  `0010`.

**Tests:** unit for `RegisterAccount` (claimed; lost race; `null` and suspended tenant; wiki config
kept), the CSRF refusal and the install route. Integration (real Postgres): concurrent
`RegisterAccount` calls with different keys on separate connections yield one tenant and one user;
`provisionSoleTenant` with 0, 1 and several tenants (the concurrency test wires a real `Pool`); `any_user_exists()` works with no tenant context.
E2E: m4 adds "a second register answers 409".

**Observability & rollback:** `console.info` on the claim (userId, tenantId, client IP), so the
operator can see who took it; `console.warn` on a refused attempt. Rollback: previous image; the
function is unused by it, but registration is open again, so roll back only behind a private
ingress or with `ACCOUNTS_PUBLIC_SIGNUP_ENABLED=false`.

**Acceptance:** after one successful claim, no request to any public route creates a second org.

## Phase 2: Claim screen

**Why here:** needs the install route and CSRF rule of Phase 1.

- `LoginScreen`: read `GET /install` on load. Unclaimed and signup enabled: render a claim form
  (company name, key, email, password) built from the same `@knowhow/ui` `Field`/`Input`/`Button`/
  `Alert`, in its own component file. Say plainly that submitting makes this account the admin.
  Unclaimed and disabled: say signup is turned off on this server.
- Submit through `apiPost` with the CSRF token as login does; success goes to `/admin/setup`.
  `install_claimed` shows "This install already has an admin" and the login form.
- A failed `/install` read shows the login form (never the claim form) and a retry.
- Labelled fields, `autocomplete="new-password"`, errors announced and focused, single column below
  768px.

**Tests:** component tests for each state above. No new E2E (the route is covered in Phase 1).
**Observability & rollback:** server logs of Phase 1; ship or revert with the admin bundle.
**Acceptance:** on an empty database, a browser claims the install without `curl`.

## Phase 3: Invitations that arrive (Q1)

**Why here:** needs a claimed install with an admin; independent of Phase 4.

- `InviteMember` returns the raw token with `invitationId`; the route returns it once, over the
  admin's session. No list or read route ever returns it.
- Members screen: after inviting, show `<origin>/admin/accept-invitation#token=...` with a copy
  button and "shown once; invite again to get a new link" (re-inviting already revokes the old one).
  The fragment keeps the token out of server and proxy logs.
- New route `/admin/accept-invitation` in `App.tsx`, outside the signed-in nav: read the fragment,
  remove it from the address bar, ask for a password, call `POST /invitations/accept`. Show the
  existing outcomes: invalid or expired; weak password; `email_in_use`; `sso_required` with a link to
  sign in by SSO.
- Two changes without which this page cannot work: `AppShell` must treat this route like
  `/admin/login` (no `getSession` call, no nav), or its 401 redirects away and loses the token; and
  `apiPost` must let the caller opt out of the redirect on 401, because `invalid_or_expired_token`
  is a 401.
- `POST /invitations/accept` gets the same CSRF check as login, so a token holder cannot sign someone
  else's browser into that account. The screen fetches `/csrf` first; update the accept calls in m4,
  m9 and `member-handlers.test.ts`.
- `LoggingEmailSender`: stop writing the invitation token. Password-reset logging is unchanged (Q7).

**Tests:** unit for the returned token and the redacted log; component tests for the link display
and each accept outcome, rendered through `App` so the shell is included. Update
`logging-email-sender.test.ts`. E2E: m4 already invites and accepts; change it to take the token from the
response.

**Observability & rollback:** existing `member invited` log (no token). Revert; pending invitations
stay valid.

**Acceptance:** an admin invites a colleague, who sets a password from the copied link and signs in.

## Phase 4: Onboarding wizard (Q5, Q6, Q8)

**Why last:** it follows the claim screen and only composes what exists.

- New route `/admin/setup`, admin only: one step, "Secure sign-in", with the SSO form, its
  "Test connection" save and a **Skip for now** button; both end at `/admin`. It states that the
  admin's password keeps working. Reuse, not copy: move the save and error mapping out of
  `SsoSettingsScreen.handleSave`, and let `SsoSettingsPanel` hide its enforcement switch (Q8).
- Show the redirect URI to register at the identity provider. It is needed before any config exists,
  so the OIDC config read returns it as a top-level field from server config, not in `OidcConfigDto`.
- SSO off on the server (routes answer 404): say which two variables to set, link the guide, offer
  Skip.
- Keep the existing refusals visible: public mail domain, `domain_taken`, discovery failure.
- `docs/tenant-guides/sso.md` (extend) and README: install with Ansible, claim at once, set the two
  SSO variables, the same-origin proxy for compose-only (Q6), and that the browsing host must match
  `ACCOUNTS_OIDC_REDIRECT_BASE_URL`.

**Tests:** component tests: save then continue, Skip, SSO off, member refused, save error. E2E: m9
already covers SSO sign-in creating a member; no new E2E.

**Observability & rollback:** existing SSO config logs and `knowhow.accounts.sso.*` counters. Revert
the admin bundle; SSO settings stay where they are today.

**Acceptance:** claim, then wizard, then a colleague in the allowed domain signs in by SSO and
appears as a member; or Skip, and the admin lands on the dashboard.

## Security review

- **Accepted risk (user's decision, not to be reopened):** anyone who reaches a new install before
  its owner can claim it and become admin. The user chose this over a setup token. Limits that
  already apply: compose binds loopback only, so exposure starts when the operator adds ingress; the
  claim is logged with the client IP (correct only if `ACCOUNTS_TRUSTED_PROXY_HOPS`, default 1,
  matches the proxy chain; the guide says so); the owner finds out at once because their own claim is
  refused. The guide says to claim immediately after install. Recovery: reset the whole database.
  Emptying only accounts data would leave the attacker's API keys, OAuth clients, webhook tokens and
  connector config in place.
- **Race:** one tenant (tenancy lock), one admin (accounts lock); tested against real Postgres.
- **Cross-site claim:** closed by the CSRF check (Phase 1).
- **Adopting a tenant (Q3):** on a user-less install with data, the claimant gets that data. Same
  trust as the accepted risk, but larger; this is why it is a question.
- **Invitation link (Q1):** a bearer secret until accepted: single use, expiring, hashed at rest,
  revoked by re-invite. An admin can use it to set the invitee's password; an admin already controls
  membership, but this lets them act under the invitee's name. SMTP would avoid that.
- **Unauthenticated surface:** `GET /install` reveals only two booleans; `register` and `accept`
  keep their rate limits. Password floor unchanged.
- **SSO:** no new trust boundary; `spec-sso.md`'s guards apply, including domain squatting, which
  matters less with one org per install.

## Compatibility & rollout

- `POST /register` changes: needs CSRF, works once per install, may answer `install_claimed`. Any
  script that creates several orgs stops working (Q2). Managed multi-tenant hosting was already
  dropped (`docs/ops/hosting.md`).
- `POST /members/invite` gains a field; old clients ignore it.
- The migration only adds a function, so the previous image runs on the new schema.
- Phases 1 and 2 should ship in one release: Phase 1 alone leaves claiming to `curl`, which works
  but is not the goal. Phases 3 and 4 can follow separately.
- Database down during a claim: `503`, no user created; a tenant provisioned before the failure is
  reused on retry. If Q3 is refused, `provisionSoleTenant` must return `null` for any existing tenant
  and a crashed claim becomes an ops fix.

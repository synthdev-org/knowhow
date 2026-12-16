# Plan: First-run flow of a self-hosted install

**Status: Proposed. Q1-Q8 answered; Q9-Q13 are open and block the phases that name them.** No PRD; the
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

## Answered by the user

| # | Question | Answer | Phase |
|---|---|---|---|
| Q1 | How do colleagues get an invitation? | **One shareable link** for anyone in the organisation, copied and sent by the admin; no SMTP. SSO configured: the invitee must sign in through it. SSO skipped: they set a password with an email on the organisation's domain (not verified). Expires after 7 days; joins as member, never admin; an admin can revoke or replace it | 3 |
| Q2 | Existing installs with several orgs? | Keep them working; registration is closed; one-org applies to new installs only; no merge or delete | 1 |
| Q3 | No users but a tenant already exists? | Exactly one tenant: the claim adopts it, including its indexed data. Several: refuse, ops fixes it | 1 |
| Q4 | `ACCOUNTS_PUBLIC_SIGNUP_ENABLED`? | Keep it. `false` still 404s the claim; `true` means "open until claimed" | 1 |
| Q5 | SSO variables are unset on a new install | The operator sets them; without them the wizard says so and offers Skip. No generated key | 4 |
| Q6 | Compose-only needs a same-origin proxy | Ansible is the supported path; document the proxy; no proxy in the app | 4 |
| Q7 | Password reset is only logged | Out of scope; follow-up. Keep logging the reset token | - |
| Q8 | "Require SSO" also blocks the admin's password | Leave it as it is: the wizard never sets enforcement; `ACCOUNTS_SSO_ENABLED=false` is the recovery | 4 |

## Open questions

The plan is drafted on the recommended answers; a different answer changes only the phase named.

| # | Question | Recommended | Phase |
|---|---|---|---|
| Q9 | With SSO skipped, where does the organisation's domain come from? Nothing stores one today (it lives only in the SSO config) | The admin confirms it when creating the link, prefilled from the admin's email; public mail domains refused; stored on the link | 3 |
| Q10 | What happens to the per-person invitations (`InviteMember`, with a role)? | Remove the invite form from the Members screen; leave the routes, use cases, table and pending rows (SSO provisioning still honours an invited role). Admins are made with the existing role change. Consequence: an admin with only a public-mail address, no company domain and no SSO cannot add anyone | 3 |
| Q11 | A link signup's email is unverified, and first SSO sign-in links an account by email (`spec-sso.md` P1). Someone could register `ceo@company` now and keep a password into that account after the real CEO signs in by SSO | When SSO first links an account that joined by the link, clear its password and revoke its sessions | 3 |
| Q12 | Can an admin copy the link again later? | No: hashed at rest like every token, shown once; "replace" gives a new one and stops the old one | 3 |
| Q13 | If someone squats a colleague's address and SSO is skipped, removing that account only suspends it, so the real owner can never use the address. Is that acceptable? | Yes for now: the admin leaves the account active and the operator gives its real owner a password reset token from the server log. With SSO, leave the account and let Q11 hand it over. No new feature | 3 |

## Scope

**In scope:** the claim (atomic, then closed), a claim screen, a shareable invite link with a join
screen, and a one-step onboarding wizard reusing the SSO form.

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
- The link needs a working creator, as per-person invitations do (`spec-accounts.md`): it stops
  working once that admin is demoted or removed, and does not come back if they are promoted again.
- "SSO configured" means SSO is on for the server and the organisation's OIDC config is `active`,
  enforced or not.
- A link domain that another organisation has an active SSO config for is refused (only older
  multi-org installs can hit this).
- With SSO configured, a colleague in the allowed domain can still sign in without the link
  (decision 3), so the link's expiry and revocation limit password joins only.
- The wizard is shown by redirecting there after a successful claim. No "onboarding done" flag;
  the SSO screen stays reachable from the nav.

## Phase 0: Amend the specs

**Why first:** closing registration changes `spec-accounts.md` ("Registration and the two-module
write", "Public signup gate"); a plan decides nothing.

- Record the five decisions and the answers to Q1-Q4 and Q8-Q13 in a dated `spec-accounts.md` section,
  including the accepted claim risk. Note Q8 in `spec-sso.md`. Update
  `docs/documentation_index.md`.

**Tests:** N/A, documents only. **Observability & rollback:** `git revert`.
**Acceptance:** Q9-Q13 each read answered.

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

## Phase 3: One shareable invite link (Q1, Q9-Q12)

**Why here:** needs a claimed install with an admin; independent of Phase 4.

- Migration `0011`: `accounts.invite_link` with `tenant_id` as primary key (one current link per
  organisation), unique `token_hash`, nullable `allowed_email_domain`, `created_by_user_id`,
  `expires_at`, FORCE RLS; a `SECURITY DEFINER` lookup by token hash, as for invitations. Add
  `accounts.user.joined_by_link boolean NOT NULL DEFAULT false` (Q11).
- Use cases, admin only through the existing `invite Member` ability: create or replace (upsert),
  revoke (delete), read status (domain and expiry, never the token). Lifetime 7 days, its own
  constant; `ACCOUNTS_INVITATION_TTL` stays for per-person invitations. Reuse
  `SecureTokenGenerator`, `hashOpaqueToken` and `claimableEmailDomain` (normalises, refuses public
  domains). Routes: `GET`, `POST`, `DELETE /api/accounts/invite-link`.
- `POST /api/accounts/join/preview {token}` returns `{method: "sso"}` or `{method: "password",
  domain}`. `POST /api/accounts/join {token, email, password}` creates the user and a session.
  Both public, CSRF-checked, per-IP and per-email limited, token in the body.
- Join refuses, in order: link unknown, expired, revoked or its creator no longer an active admin
  (410 `invalid_or_expired_link`); SSO configured (403 `sso_required`); no stored domain (410);
  email outside the domain (`emailDomainMatches`, 400 `domain_not_allowed`); weak password; email in
  use (409). The role is the literal `member`; no input carries a role.
- The user insert and a locking re-read of the link run in one transaction, so a revoke or replace
  that has committed always wins. Lock the creator's user row, then the link row (that order avoids
  a deadlock), and compare the token hash, since replace reuses the row.
- `writeAdminStanding` (`pg-user-repository.ts`) deletes the link of a demoted or removed creator,
  as it revokes their invitations.
- The join routes get their own rate-limit bucket: each join costs about three requests, and
  `AUTH_IP_LIMIT` (10, then one per 5 s) would block colleagues behind one office address.
- Q11: the first SSO link of a `joined_by_link` user clears `password_hash`, revokes its sessions
  and clears the flag, in the same transaction as the identity insert (`linkUser`).
- Members screen: "Invite link" panel with domain field (hidden when SSO is configured), create,
  copy `<origin>/admin/join#token=...`, expiry, replace, revoke. Remove the per-person invite form
  (Q10). The remove-member confirmation says to replace the link if that person has it.
- New route `/admin/join` in `App.tsx`: read the fragment, remove it from the address bar, fetch
  `/csrf`, preview. `sso`: send them to the sign-in page. `password`: email and password form
  naming the domain. `AppShell` must treat this route like `/admin/login` (no `getSession`, no
  nav), or its 401 redirects away and loses the token.

**Tests:** unit for each refusal and its order, the fixed role, expiry at 7 days, CASL, and replace.
Integration: lookup without tenant context, RLS, one link per tenant, revoke racing a join, Q11's
password and session clearing, demote then promote leaving no link. Replace the Members screen
tests for the removed invite form. Component tests for the panel and each join state, rendered through
`App`. E2E: m4 adds admin creates link, colleague joins and reaches a session, revoked link fails.
`migrate.test.ts` lists `0011`.

**Observability & rollback:** `console.info` on create, replace, revoke and each join (userId,
tenantId, client IP; never the token), so an admin can trace who came in by the link. Rollback:
previous image; the table and column are ignored by it and outstanding links stop working. A
link-joined account first SSO-linked on the old image keeps its password even after rolling
forward, since Q11 acts only on the first link.

**Acceptance:** two colleagues join from the same copied link as members; after revoke or 7 days it
refuses; with SSO configured it creates no password account.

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
- **Shared link, unverified email (accepted with Q1):** anyone who gets the link within 7 days
  (forwarded mail, chat history, an ex-employee) can create a member account with any made-up or
  someone else's address on the domain; a member can read the organisation's knowledge base.
  Nothing proves they own the mailbox. A removed member who kept the link can rejoin under another
  address. Limits: 7 days, revoke and replace, member role only, joins logged. Configuring SSO
  closes password joins. The token is in the URL fragment, out of server and proxy logs.
- **Account pre-registration:** the real owner of a squatted address gets `email_in_use`, or, with
  SSO later, is linked to the squatter's account; Q11 removes the squatter's access then. Until
  Q11 is answered yes, this hole is open.
- **Account probing:** a link holder learns whether a domain address has an account (409). Rate
  limits bound it.
- **Unauthenticated surface:** `GET /install` reveals only two booleans; `register`, `join` and
  `join/preview` are rate limited. Password floor unchanged.
- **SSO:** no new trust boundary; `spec-sso.md`'s guards apply, including domain squatting, which
  matters less with one org per install.

## Compatibility & rollout

- `POST /register` changes: needs CSRF, works once per install, may answer `install_claimed`. Any
  script that creates several orgs stops working (Q2). Managed multi-tenant hosting was already
  dropped (`docs/ops/hosting.md`).
- Per-person invitation routes are unchanged; only the Members screen form goes (Q10). Already
  pending invitations keep working for SSO provisioning and expire on their own TTL.
- Migrations `0010` and `0011` only add, so the previous image runs on the new schema.
- Phases 1 and 2 should ship in one release: Phase 1 alone leaves claiming to `curl`, which works
  but is not the goal. Phases 3 and 4 can follow separately.
- Database down during a claim: `503`, no user created; a tenant provisioned before the failure is
  reused on retry. If Q3 is refused, `provisionSoleTenant` must return `null` for any existing tenant
  and a crashed claim becomes an ops fix.

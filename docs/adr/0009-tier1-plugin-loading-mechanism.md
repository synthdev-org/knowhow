# 0009. Loading the SSO plugin: one env var, a named package, no licence checks

## Status

Accepted (2026-12-25). Replaces the 2026-08 draft of this number (a licence-gated `@knowhow/enterprise` loader, removed with
commit 37f82ab). The mechanism below has no licence element at all: whether SSO exists is decided by whether the operator
installed and named a plugin package.

## Context

Single sign-on is an enterprise-only feature, sold under the commercial licence. The open server must run exactly as it does
today without it (password login only), and with it the operator should not have to patch this repo. The plugin is a private
npm package that lives in a separate repository. This repo must not know its code, only the handshake (`@knowhow/tier1-ports`).

## Related decisions

- `platform/docs/adr/0003-open-core-licensing-and-distribution-model.md` placed SSO in "Tier 1, extracted into a private
  plugin" and, in its 2026-12-16 revision note, took `review` out of the licence-gate model. This ADR follows the 2026-12-25
  owner decision for knowhow: no licence keys at all, plugin presence is the gate. Unverified: I did not find a revision note
  in platform ADR 0003 that states this for knowhow itself, so that ADR still describes a licensed plugin and needs its own
  amendment.
- 2026-12-25: SSO was removed from this repo, then rebuilt behind `@knowhow/tier1-ports`; the pre-removal code is in git at
  `297a3b2`, the earlier licence-gated plugin design at `37f82ab^`.

## Decision

1. **One switch: `KNOWHOW_SSO_PLUGIN`.** Unset means "no plugin": the no-op ports are wired and no import is ever
   attempted. That is also the kill switch. There is no default package name and no silent try-import.
2. **The name is a bare npm package name, from operator configuration only.** Never request data, a database row or tenant
   input. `apps/server/src/config/sso-plugin.config.ts` accepts only `/^(@scope\/)?name$/` and rejects `..`, `./`, `file:`,
   `node:`, URLs and paths. Loading is `import(name)` through the normal module resolver, never a computed path.
3. **A named plugin that cannot load stops the boot.** Not found, a missing transitive dependency, a syntax error, a wrong
   `pluginApiVersion`, a malformed export, or a rejecting `createSsoPlugin` all throw `sso-plugin: ...`. Falling back to
   password-only after the operator asked for SSO would hide a security-relevant misconfiguration.
4. **The handshake is data plus one factory.** The module exports `pluginApiVersion` (literal `1`, from
   `@knowhow/tier1-ports`), `manifest {name, version}`, `migrations [{name, sql}]` and `createSsoPlugin(deps)`.
   `KNOWHOW_SSO_REDIRECT_BASE_URL` (https; http only for loopback) is required when a plugin is named, because the host builds
   the callback URL. `KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK=true` (default off) makes the host's `isAllowedHost` accept private-address
   IdPs such as an in-network Keycloak; without it they are refused.
5. **The plugin's migrations ride the host's migration run.** `loadSsoPlugin` runs before `runMigrations`; the plugin's
   `{name, sql}` list is applied after every open module under ledger module name `enterprise-sso`, in the same
   transaction-per-file loop and `schema_migrations` ledger. So `createSsoPlugin` must not query the database.
6. **The plugin is trusted in-process code.** It gets the host's default pool (it sets `app.tenant_id` itself), an SSRF host
   predicate, `KNOWHOW_SSO_*` env only, a clock, a logger and a counter. The protection is that only the operator names it.
   Boot logs `{name, version, apiVersion}` and never a secret.
7. **The host keeps every web and account concern.** The plugin never sees a request or response. CSRF posture, cookies, rate
   limits, CASL, session minting and `accounts.user` writes stay in `accounts/` (one data owner, rule 11). The plugin only
   answers `SsoLoginPort` / `SsoAdminPort` calls and never returns a session.
8. **Every port call is a remote call (rule 12).** `guardSso` wraps the plugin with a 3000 ms budget (12000 ms for the IdP-calling `completeLogin`, `configure` and `update`) and maps a throw, a
   rejection or a timeout to a fail-closed value: login-method `password`, `completeLogin` `idp_unavailable`, `linkIdentity`
   `unavailable`, config operations `unavailable`. The three enforcement checks (`isSsoEnforced`, `isSsoConfigured`,
   `isDomainClaimedByOtherTenant`) throw a typed `SsoUnavailableError`, so a plugin outage never lifts enforcement or frees a claimed domain,
   and the caller can tell an outage from a real answer: login, accept-invitation, join and join preview answer 503 `sso_unavailable` (no session). With no
   plugin loaded the no-op returns `false` for all three.
9. **No licence keys.** There is no key, validator, phone-home or "if licensed" check. The gate is only whether the operator
   installed and named the package. The plugin ships to customers under the commercial licence.

## Consequences

- `@knowhow/tier1-ports` is a zero-dependency leaf (types plus `SSO_PLUGIN_API_VERSION`); `accounts/` imports types only and
  receives the ports by constructor injection, `apps/server` is the only importer of the runtime constant.
- An enforced tenant whose plugin is down is locked out of password login (503 `sso_unavailable` after a verified password) until the plugin returns. This is
  deliberate: failing open would let an outage lift enforcement. The operator recovers by unsetting `KNOWHOW_SSO_PLUGIN`
  (no-op, password only) and restarting. This reverses the first draft, which failed open (changed 2026-12-25 after review).
- Installing the plugin into the runtime image (it prunes `node_modules` to the bundle) is not part of the loading
  decision, but the Dockerfile now has the stage (2026-12-26): a `sso-plugin-install` stage installs the one `.tgz` found in
  the BuildKit named context `sso-plugin` (`KNOWHOW_SSO_PLUGIN_DIR`, default an empty directory, so no plugin) into
  `/app/apps/<app>/node_modules`, beside the bundle. The operator packs the plugin (`npm pack`); nothing is fetched at
  runtime or from a registry.
- The old `accounts.oidc_*` tables and migrations 0005-0009 stay in this repo, unused. Dropping them is a separate
  owner-approved contract-step migration (they hold a non-cascading foreign key to `tenancy.tenant`).

## Amendment 2026-12-30: optional `groupsClaim` setting (additive)

`ConfigureSsoOidcInput`, `UpdateSsoOidcInput` and `SsoOidcConfig` gain an optional `groupsClaim` (1-64 characters of `A-Z a-z 0-9 _ . : / -`): the ID-token claim a claim-based directory plugin reads. The accounts route validates it and passes it through; `PUT` is a full replace, so omitting it clears it. `SSO_PLUGIN_API_VERSION` stays 1 and a plugin that ignores the field keeps working. Only a branch of the private plugin uses it so far.

## Amendment 2026-12-29: optional directory port (memory groups G5; built)

The loaded plugin may expose an optional `directory?: GroupDirectoryPort` (one method, `listUserGroups`); `checkPlugin` validates it only when present (a `directory` that is not an object with that method aborts boot like any malformed port) and `SSO_PLUGIN_API_VERSION` stays 1. **Built as a pull, not a push:** the host calls `listUserGroups` after a successful SSO sign-in; `SsoCompleteResult.groups` and a plugin-held sink were NOT built (the plugin never writes `accounts`). No flag. See `spec-tier1-sso-extraction-port.md` and `docs/plans/plan-memory-groups.md` D9.

## Amendment 2026-12-30: optional `audit` facet (additive)

The loaded plugin may expose an optional `audit?: AuditPlugin` (`@knowhow/tier1-ports` `audit-export.ts`: a `sink` the host emits events to, an `admin` port behind the `/api/accounts/audit/*` routes, and a `tick()` the host calls about every 15 seconds). `checkPlugin` validates it only when present and a malformed facet aborts boot like any malformed port. `SSO_PLUGIN_API_VERSION` stays 1. It rides the same `KNOWHOW_SSO_PLUGIN` switch: no new environment namespace, no licence check. Guide: `docs/tenant-guides/audit-export.md`.

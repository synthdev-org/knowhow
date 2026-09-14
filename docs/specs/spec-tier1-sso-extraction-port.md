# Tier 1 SSO extraction port — `SsoProvider`

Status: decided, extracted, implemented (2026-09-08) · Owner: Andy Beak · Last updated: 2026-09-09

**Amended (2026-09-09, plan-audit fix):** `ResolveSsoLoginMethodResult`'s `sso` branch gains
`tenantId` (Domain model, below) — closes a real gap `plan-knowhow-phase-3.md` Phase 4 shipped
with: `resolveLoginMethod`'s email-first input carries no tenant to run the managed-mode
per-tenant license gate (ADR 0009 Gate 2 "managed" / PL5) against before answering `{method:
'sso'}`, so a managed tenant with a lapsed license kept getting a dead-end SSO redirect instead of
the required password fallback. `accounts/app`'s `ResolveLoginMethod` use case strips `tenantId`
back out before this crosses out over HTTP — the public `{method:'password'}` / `{method:'sso',
startUrl}` contract is unchanged.

This spec is Phase 2 of `platform/docs/plans/plan-convert-knowhow-opencore-phase-2.md`. It
decides the concrete `SsoProvider` extension-port interface that will let the private
`knowhow-enterprise` repo depend on knowhow's OIDC implementation without deep-importing it, and
the concrete mechanism (a new published leaf package) that makes that dependency possible at all
given `accounts/` isn't published to any registry today. It implements *within* boundaries other
documents have already fixed — it does not re-decide them:

- `docs/specs/spec-sso.md` fixes the actual OIDC implementation this port wraps: the
  `AuthenticationMethod` seam, `OidcConfig`/`NewOidcConfig`/`AuthOutcome` domain types, and the
  requirements (R1–R14) this spec's own requirements mirror at the port boundary rather than
  re-litigate.
- `docs/rules/architecture.md` rule 3 ("ports owned by domain"), rule 11 ("one module, one data
  owner"), rule 13 ("independent config namespaces"), and rule 14 ("a module's importable surface
  is exactly its declared exports — no deep imports") are the four constraints this spec is
  specifically responsible for reconciling: rule 14 forbids `knowhow-enterprise` reaching past
  `accounts/`'s barrel, but `accounts/` carries no barrel reachable from outside this monorepo at
  all (it is `"private": true`, workspace-resolved only) — so "the port lives in `accounts/domain`"
  cannot by itself satisfy rule 14 for an external, private consumer. This spec's Design
  principles section is the resolution.
- `platform/docs/adr/0003-open-core-licensing-and-distribution-model.md` (Decision item 3, Tier 1)
  names SSO as a licensed capability to extract; this spec designs the seam that extraction
  (parent roadmap Phase 3, out of scope here) will build against.
- `knowhow-enterprise/docs/extraction-inventory.md`'s SSO section is the starting inventory this
  spec verifies and corrects (see "Position and dependencies — inventory correction" below) before
  designing against it.
- This repo's own "extract on second real consumer" precedent — `packages/crypto`,
  `net-guards`, `lazy-load`, `framing`, `cursor-codec`, `oidc-test-fixtures` — is the model this
  spec follows for *how* a small shared leaf package gets carved out, adapted here for a leaf that
  must additionally be reachable from outside the monorepo, which none of those six precedents
  needed to be.

## Problem

`knowhow-enterprise` exists as an empty shell today. Its `src/sso/sso-provider.ts` sketch is five
methods typed entirely in `unknown`, and its README states plainly: "Nothing in `src/` here is
real yet." Two concrete blockers stand between that sketch and a real contract:

1. **There is nothing to depend on.** `knowhow-enterprise` is a separate repository, not a
   workspace member of `knowhow`'s monorepo. Every existing OIDC type (`OidcConfig`,
   `AuthOutcome`, the six-now-seven use cases — see the inventory correction below) lives inside
   `packages/accounts`, a package whose `package.json` declares `"private": true` and has never
   been published anywhere. `knowhow-enterprise` cannot `import` a package that doesn't exist on
   any registry it can reach, deep import or otherwise.
2. **Even if `accounts/` were reachable, rule 14 forbids reaching into it directly.** `accounts/`'s
   declared exports are its own barrel (`./src/index.ts`) plus one explicit named subpath
   (`./http-contract`) — neither is "the OIDC extension seam for an external plugin," and widening
   `accounts/`'s own barrel to serve a consumer that isn't even in this monorepo would be exactly
   the "one shared facade accumulating methods for unrelated consumers" red flag architecture.md
   itself warns against.

Both blockers have the same fix: a small, independently published package that both `accounts/`
and `knowhow-enterprise` depend on, carrying only the port interface and its DTOs — no logic, no
dependency on `accounts/` itself. That is the mechanism this spec decides.

## Position and dependencies

No new module inside `knowhow` in the `spec-modules.md` sense — `accounts/` remains the sole owner
of human authentication (`spec-accounts.md` Design Principle 1; unchanged by this spec). What's
new is a **non-module leaf package**, `packages/tier1-ports/`, following the exact carve-out
architecture.md's "Apply DDD/hexagonal — don't cargo-cult it" section already grants `crypto/`,
`net-guards/`, `lazy-load/`, `framing/`, and `cursor-codec/`: a package with no domain/app/adapters
split because it has no business logic and no plausible second backing technology to abstract
over — it is a contract, not a capability.

```
packages/
  tier1-ports/                 NEW — one of four packages in this repo published outside the
                                 monorepo's own workspace resolution (alongside packages/crypto,
                                 packages/oidc-test-fixtures, and packages/license-test-fixtures,
                                 the last built in Phase 3) (see Design principle 2)
    src/
      index.ts                  barrel — the only door in (rule 14); re-exports sso-provider.ts
      sso-provider.ts            SsoProvider interface + every DTO it uses — plain data only
  accounts/
    domain/
      sso-provider-noop.ts       NEW (Phase 3/4, not built here) — NoOpSsoProvider, this spec's
                                 fail-closed default; depends on @knowhow/tier1-ports for the type
                                 it implements, nothing else
    app/
      configure-oidc.ts, update-oidc-config.ts, get-oidc-config.ts, disable-oidc.ts,
      start-oidc-login.ts, complete-oidc-login.ts, resolve-login-method.ts
                                 UNCHANGED by this spec — see Requirement EP10. Phase 3 of the
                                 parent roadmap is what refactors these onto SsoProvider.
```

### Inventory correction

`knowhow-enterprise/docs/extraction-inventory.md`'s SSO section lists exactly five use cases:
`ConfigureOidc`, `StartOidcLogin`, `CompleteOidcLogin`, `GetOidcConfig`, `DisableOidc`. Reading
`packages/accounts/src/app/*oidc*.ts` plus `resolve-login-method.ts` directly finds **seven**, not
five — the inventory is missing two:

- **`UpdateOidcConfig`** (`update-oidc-config.ts`) — a full-replacement update use case, distinct
  from `ConfigureOidc` (first-time creation only, rejects a second call — spec-sso.md R3), and the
  one place R11's `ssoEnforced` guard is actually enforced.
- **`ResolveLoginMethod`** (`resolve-login-method.ts`) — the R7 email-first lookup the login page
  calls before anything else; it doesn't have "oidc" in its filename (which is presumably why the
  inventory's file-glob-style pass missed it), but it depends directly on `OidcConfigRepository`
  and composes `StartOidcLogin` internally, making it as core to the OIDC feature as any of the
  other six. It is also the specific use case the parent plan's own text names when describing the
  no-op default's required behavior ("what `ResolveLoginMethod` ... do when the port resolves to
  absent"), so this port cannot be designed correctly without including it.

This spec's Domain model below is designed against the real set of seven. The inventory document
itself is not corrected as part of this spec (that file lives in `knowhow-enterprise`, and this
plan's Phase 5 — documentation audit — is the designated place for that kind of sweep, not Phase
2); this section records the finding so Phase 5 has it.

## Design principles

1. **A published, dependency-free leaf package is the mechanism — not a bare `accounts/domain`
   export, and not widening `accounts/`'s own barrel.** `packages/tier1-ports` is infrastructure
   for reaching across a repository boundary, not a second domain competing with `accounts/` for
   ownership of the OIDC concept. `accounts/` remains the module that decides *how* the port is
   used, wires *which* implementation backs it, and owns every table the feature touches inside
   this repo (rule 11, see principle 4 below) — `tier1-ports` only carries the shape of the
   contract, the same relationship `crypto/` has to `accounts/`'s `OidcClientSecretCipher` (a
   shared low-level primitive `accounts/` depends on, not a rival owner of anything `accounts/`
   decides).
2. **`tier1-ports` depends on nothing else in this monorepo — including `accounts/`.** Its DTOs
   (`SsoOidcConfig`, `ConfigureSsoOidcInput`, etc.) are declared fresh, structurally mirroring
   `accounts/domain`'s real types field-for-field, rather than importing `accounts/domain`'s own
   `OidcConfig`/`NewOidcConfig`. This is not duplication for its own sake — it is the same
   "separate implementation, same shape" choice `authentication-method.ts`'s own `MetricCounter`
   already makes for `identity/` vs. `accounts/` ("`identity/` is a dependency-free leaf ... and
   must never depend on `accounts/`"), applied here for the same reason: a leaf package published
   outside this repo's own release cadence must never be silently coupled to `accounts/domain`'s
   internal refactors. If `accounts/domain`'s internal `OidcConfig` shape changes, `tier1-ports`'s
   `SsoOidcConfig` does not change with it unless this spec (or a successor) is revised —
   `accounts/`'s own port-calling code is the single place that maps between the two.
3. **The port carries no authorization of its own.** Every mutating `SsoProvider` method assumes
   its caller has already run the equivalent `assertCan(ability, "manage"/"read", "OidcConfig")`
   check spec-sso.md's R6 requires — `SsoProvider` takes no `actingRole` or session parameter and
   performs no CASL check itself. This is the identical call already made in spec-sso.md's own
   Non-goals ("Promoting CASL's `defineAbilityFor` to a port ... does not introduce a second
   authorization engine"), now applied at the plugin boundary instead of only inside `accounts/`.
   Authorization stays exactly where it is today: `accounts/app`'s existing authorize-then-delegate
   use cases, unchanged by this spec (Requirement EP10), just eventually delegating to
   `SsoProvider` instead of to `OidcConfigRepository`/`OidcClient` directly (Phase 3).
4. **JIT-provisioning's `accounts.user` write never happens inside the plugin.** Rule 11 ("one
   module, one data owner") does not stop applying because the second party is a different
   repository instead of a different in-repo module — `accounts.user` stays exclusively
   `accounts/`-written. `SsoProvider.completeLogin`'s JIT-provisioning branch therefore returns a
   *decision* (`needs_provisioning`), never a completed user record: the caller inside
   `accounts/app` performs the actual `UserRepository` insert itself (its own existing capability,
   unchanged), then calls `SsoProvider.linkProvisionedUser` so the plugin can record the
   subject-to-user link in its own storage. See "JIT provisioning across the plugin boundary"
   below for the full sequence.
5. **Every `SsoProvider` method resolves to a typed outcome — none of them throw.** Today's
   in-repo `OidcConfigRepository` throws typed `Error` subclasses (`OidcConfigAlreadyExistsError`,
   etc.) because it's an in-process call between code reviewed and released together.
   `SsoProvider`'s implementation is a separately versioned, separately built, closed-source
   artifact loaded at runtime — architecture rule 12's "port calls must be handled like remote
   calls" applies more literally here than to any other port in this repo. Every method returns a
   `Result`-shaped union (mirroring `OidcClient.discover`'s own `DiscoveryResult` pattern, not
   `OidcConfigRepository`'s throwing one), and the two methods on the *authentication* path
   (`resolveLoginMethod`, `isSsoEnforced`) go further still — they cannot even express a typed
   failure, because both must produce a safe default no matter what (Design principle 6).
6. **Fail closed, always — absence or breakage must degrade to less capability, never more.** Per
   this plan's own Security review requirement: an absent or misconfigured plugin must never be
   interpreted as "everything permitted." Concretely: `resolveLoginMethod` always answers
   `{method: 'password'}` and `isSsoEnforced` always answers `false` when there is no real plugin
   loaded or the plugin call itself fails — password login must never become unreachable, and SSO
   enforcement must never become effectively "on" by an absent provider's failure to say
   otherwise. This is Security-review-relevant and stated as Requirement EP6/EP8, not left
   implicit.

## Domain model

```typescript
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

/** The `sso` branch carries `tenantId` back (mirroring `CompleteSsoLoginResult`'s own shape,
 *  below) so the caller has a tenant to run the managed-mode per-tenant license gate against
 *  before answering `{method:'sso'}` (**Amended 2026-09-09** — see this spec's header). The
 *  caller strips `tenantId` back out before this crosses out over HTTP; the login page's own
 *  public contract does not change shape. */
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
   *  decision, not a completed login. */
  completeLogin(input: CompleteSsoLoginInput): Promise<CompleteSsoLoginResult>;

  /** The second half of the JIT-provisioning handshake (Design principle 4) — called by
   *  accounts/app ONLY after it has itself inserted the accounts.user row following a
   *  "needs_provisioning" resolution above. */
  linkProvisionedUser(input: LinkProvisionedUserInput): Promise<LinkProvisionedUserResult>;

  /** R3/R4/R6-equivalent (ConfigureOidc). */
  configure(input: ConfigureSsoOidcInput): Promise<SsoConfigResult>;

  /** R3/R4/R6/R11-equivalent (UpdateOidcConfig). */
  update(input: UpdateSsoOidcInput): Promise<SsoConfigResult>;

  /** R5/R6-equivalent (GetOidcConfig). */
  getConfig(tenantId: string): Promise<SsoGetConfigResult>;

  /** R6/R13-equivalent (DisableOidc). */
  disable(tenantId: string): Promise<SsoDisableResult>;
}
```

### JIT provisioning across the plugin boundary

The full sequence for a first-time SSO login, once Phase 3 refactors `CompleteOidcLogin` onto this
port (not built here):

1. `accounts/app`'s port-calling use case calls `ssoProvider.completeLogin(input)`.
2. The plugin exchanges the code, verifies the ID token, checks its own JIT gates
   (`emailVerified`, domain match — logic that moves into the plugin along with the OIDC config
   store), and finds no existing subject → returns
   `{ok: true, resolution: 'needs_provisioning', tenantId, email, subject}`.
3. `accounts/app` calls its own existing `UserRepository.insert` (role `member`,
   `passwordHash: null`) — the exact same write `OidcIdentityRepository.provisionUser` performs
   today, just invoked directly by `accounts/app` instead of from inside the OIDC-specific
   repository.
4. `accounts/app` calls `ssoProvider.linkProvisionedUser({tenantId, userId, subject})` so the
   plugin can persist the subject-to-`userId` link in its own storage — the plugin never writes
   `accounts.user`, and `accounts/`'s code never needs to know the plugin's own storage shape.
5. `accounts/app` mints the session via the existing shared `mintSession` helper, unchanged.

A returning user (subject already linked) skips steps 3–4 entirely: `completeLogin` alone returns
`{ok: true, resolution: 'existing_identity', tenantId, userId}`, and `accounts/app` goes straight
to `UserRepository.findById` + `mintSession`.

### No-op default

`NoOpSsoProvider` (name fixed by this spec; the object's actual construction and injection point
at the composition root is ADR 0009's decision, Phase 4) implements every method with one of two
uniform behaviors — reads answer as if SSO were never configured, mutations answer "unavailable":

| Method | No-op behavior |
|---|---|
| `resolveLoginMethod` | always `{method: 'password'}` |
| `isSsoEnforced` | always `false` |
| `completeLogin` | always `{ok: false, reason: 'idp_unavailable'}` |
| `linkProvisionedUser` | always `{ok: false, reason: 'unavailable'}` |
| `configure` | always `{ok: false, reason: 'unavailable'}` |
| `update` | always `{ok: false, reason: 'unavailable'}` |
| `disable` | always `{ok: false, reason: 'unavailable'}` |
| `getConfig` | always `{ok: true, config: null}` |

`completeLogin`/`linkProvisionedUser` are unreachable in the UI in practice, since
`resolveLoginMethod` never offers an `sso` route when the default is active — but a client that
directly `POST`s to the SSO callback route despite the login page never surfacing it must still
get a typed, handled response, never a crash (Design principle 5).

## Requirements

**EP1.** `SsoProvider` and every DTO it uses are declared exactly once, in
`packages/tier1-ports/src/sso-provider.ts`, exported only via that package's `src/index.ts`
barrel. *Acceptance:* `tier1-ports/package.json`'s `exports` map declares exactly `"."`; no file
outside `tier1-ports/src/` imports a path deeper than `@knowhow/tier1-ports`.

**EP2.** `packages/tier1-ports` has zero `dependencies` on any other `@knowhow/*` package —
a true leaf (Design principle 2). *Acceptance:* `package.json` review; nothing in
`tier1-ports/src/` imports from outside its own directory.

**EP3.** Every type crossing `SsoProvider` is plain, JSON-serializable data (architecture rule
10) — no `Buffer`, no class instances, no framework/DB/HTTP types. *Acceptance:* a structural
review of `sso-provider.ts` (this file, not a runtime check) confirms every field is a primitive,
plain object, or union of them.

**EP4.** `SsoProvider` performs no authorization of its own; no method accepts an `actingRole` or
session parameter (Design principle 3). *Acceptance:* the interface's own shape, reviewed against
spec-sso.md's Non-goal on CASL.

**EP5.** JIT-provisioning's `accounts.user` write happens only inside `accounts/`'s own code,
never inside the plugin (Design principle 4). *Acceptance (Phase 3, when this becomes real code):*
a unit test on the port-calling use case asserts `UserRepository.insert` is called before
`linkProvisionedUser`, and that no code path lets the plugin's `completeLogin` result alone produce
a session without that insert happening first for a `needs_provisioning` resolution.

**EP6.** `resolveLoginMethod` and `isSsoEnforced` never throw and always resolve — the fail-closed
guarantee behind Login's password path (Design principle 6). *Acceptance (Phase 3/4):* a fake
"plugin that throws synchronously and rejects every promise" wired behind this same interface
still lets a password-login attempt complete successfully — proving the caller-side wiring
degrades safely, not merely that the no-op default's own code happens to be well-behaved.

**EP7.** `configure`/`update`/`disable`/`getConfig`/`completeLogin`/`linkProvisionedUser` never
throw; every failure, including "plugin absent or broken," is a typed `Result` union with an
`"unavailable"` reason (Design principle 5). *Acceptance (Phase 3/4):* the admin SSO settings
panel, driven by a plugin stub that always returns `unavailable`, renders a clear "SSO management
is unavailable" state rather than an unhandled error boundary.

**EP8.** `NoOpSsoProvider` implements every method exactly per the "No-op default" table above.
*Acceptance (Phase 3/4):* a table-driven unit test suite asserts each row.

**EP9.** `packages/tier1-ports` is genuinely published to a package registry reachable from
`knowhow-enterprise`'s build — not merely `workspace:*`-resolved — and `knowhow-enterprise`
depends on it at an exact pinned version, never a floating range (mirrors the package-integrity
posture this plan's own Security review requires of `knowhow-enterprise` itself, ADR 0009).
*Acceptance (Phase 4):* `knowhow-enterprise/package.json`'s `@knowhow/tier1-ports` entry is an
exact version string, not a range; the registry choice itself is ADR 0009's decision, not
re-litigated here.

**EP10.** `accounts/`'s seven existing OIDC use cases (`ConfigureOidc`, `UpdateOidcConfig`,
`GetOidcConfig`, `DisableOidc`, `StartOidcLogin`, `CompleteOidcLogin`, `ResolveLoginMethod`) are
untouched by this spec — no new call, no new dependency, no behavior change to any of them.
*Acceptance:* the existing OIDC test suite (`*-oidc*.test.ts`, `resolve-login-method.test.ts`)
passes unmodified; this spec adds no code to `packages/accounts` at all.

## Non-functional requirements

**Performance**
- This spec introduces no new network hop — `SsoProvider` is an in-process interface. A real
  (non-no-op) implementation still performs the same discovery/token-exchange/JWKS work
  spec-sso.md's own NFRs budget (300ms p95 for the `resolveLoginMethod`-equivalent lookup, 3s p95
  for the `completeLogin`-equivalent callback) — this spec does not relax those targets, only
  relocates which package's code is timed against them.

**Reliability**
- Architecture rule 12 ("port calls must be handled like remote calls") applies more literally to
  `SsoProvider` than to any other port in this repo, because the callee is a separately built,
  separately versioned artifact this repo's own CI never compiles or tests together with
  `accounts/`. Every `accounts/app` call site that invokes `SsoProvider` must apply a bounded
  timeout around the call (a plugin's promise must not be trusted to always settle) — the exact
  timeout value is not fixed by this spec (see Open questions); the requirement that one exists is
  fixed here.
- `resolveLoginMethod`/`isSsoEnforced` must never hang the login page even if the underlying
  implementation does — a caller-side timeout on these two specifically must resolve to the same
  fail-closed defaults `NoOpSsoProvider` uses (`{method:'password'}` / `false`) rather than leave
  the request pending, since these sit on every login attempt's critical path, not just SSO
  tenants'.

**Security**
- Fail-closed is a hard requirement, restated from Design principle 6/Requirement EP6: an absent
  or misconfigured plugin must degrade to strictly less capability (password-only login, no admin
  SSO management) than a working plugin would provide — never more. This is the specific item this
  plan's Security review names for this spec, and is the highest-priority acceptance criterion in
  this document.
- `clientSecret` crosses `SsoProvider` as plaintext exactly once, inbound only
  (`ConfigureSsoOidcInput`/`UpdateSsoOidcInput`) — no `SsoProvider` method ever returns it in any
  form, matching spec-sso.md's R5 guarantee structurally (no field on any read-path DTO here is
  capable of holding it).
- `packages/tier1-ports` itself carries no secrets, no credentials, and no config — it is pure
  type declarations. The registry credential needed to publish/consume it is governed entirely by
  ADR 0009's Security review (ties to that plan's "Private-registry credential handling" item),
  not by this spec.

**Observability**
- Once real (Phase 3+), `accounts/`'s port-calling code should emit a counter distinguishing three
  states: no-op default active (expected, free-tier default), real provider active and succeeding,
  and real provider active but a call failed/timed out (operator-actionable) — mirroring this
  plan's own Phase 4 observability bullet and spec-sso.md's existing
  `knowhow.accounts.sso.login.failures{reason}` counter shape. The exact metric name is not fixed
  here (Phase 3/4's job); the three-state distinction is.

**Privacy/compliance**
- This spec introduces no new category of personal data and no new retention/erasure posture
  beyond what spec-sso.md already establishes for `subject`/`email`/`email_verified` — it only
  relocates which package's code mints that data into `accounts.user`/`accounts.oidc_identity`
  (or their extracted-schema equivalents, an open question below).

**Rollout & release safety**
- Zero behavior change: this spec ships no code. `packages/tier1-ports` does not exist yet: this
  spec documents its exact shape so Phase 3/4 can build it directly rather than a plain revert of
  this document and the one file it updates (`knowhow-enterprise/src/sso/sso-provider.ts`) carries
  no runtime risk of any kind.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md` rule 1 ("new logic requires a unit test in the same change") —
this phase adds zero logic, so there is nothing to test yet; this section instead fixes what
Phase 3/4 must cover when the code behind this interface is actually written, so that work isn't
scoped from scratch later.

**Unit (majority, matches rule-testing's pyramid shape):**
- `NoOpSsoProvider`: every method against the "No-op default" table above, one test per row.
- A "misbehaving plugin" fake (throws synchronously, rejects every promise, hangs forever on one
  call) wired behind `SsoProvider`, asserting `accounts/app`'s calling code — not just the no-op
  default — still resolves `resolveLoginMethod`/`isSsoEnforced` to their fail-closed answers
  (Requirement EP6) and every mutating call to a typed `unavailable` result (Requirement EP7)
  rather than propagating an unhandled rejection or hang.
- The refactored port-calling use cases (Phase 3): each of the seven existing use cases, now
  thin callers of `SsoProvider`, against a faked `SsoProvider` — same authorize-then-delegate
  shape their current tests already exercise against `OidcConfigRepository`/`OidcClient` directly.
- The JIT-provisioning handshake (Design principle 4): a unit test asserting
  `UserRepository.insert` happens before `linkProvisionedUser` for a `needs_provisioning`
  resolution, and that an `existing_identity` resolution never calls `UserRepository.insert` at
  all.

**Integration (few, per rule-testing rule 7 — real dependencies only):**
- Once `knowhow-enterprise` has a real `SsoProvider` implementation (Phase 3+, a different repo's
  own test suite): a contract test proving that implementation satisfies the exact same behavioral
  assertions the no-op default's unit tests encode (e.g., a shared contract-test helper this spec
  does not design, but Phase 3 should export from `tier1-ports` or a sibling test-fixtures package,
  mirroring `oidc-test-fixtures`'s own precedent for shared OIDC test infrastructure).

**E2E (fewest):**
- The existing management-plane E2E (spec-sso.md's "register → configure OIDC → SSO login →
  enforce → password blocked" flow) must keep passing unmodified through Phase 3's refactor onto
  this port — no new E2E test is introduced by this spec itself.
- A new E2E-level acceptance criterion for Phase 4 (not built here, but named so Phase 3 knows
  what it must satisfy): `apps/server` boots and serves password-only login successfully when
  `knowhow-enterprise` is entirely absent — the concrete instance of this plan's own "no-op default
  must fail closed" Security review item, verified end-to-end rather than only at the unit level.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Where does the `SsoProvider` interface physically live? | `packages/tier1-ports/src/sso-provider.ts`, a new published leaf package — not `accounts/domain` directly (accounts/ isn't published; rule 14 forbids reaching past its barrel) and not a widened `accounts/` barrel (would accumulate an unrelated external consumer's concerns onto a facade meant for in-repo callers) |
| 2 | Does `tier1-ports` depend on `accounts/domain`'s own `OidcConfig`/etc. types? | No — independent, structurally-identical DTOs, the same "separate implementation, same shape" choice `identity/`'s own `MetricCounter` already makes relative to `accounts/`, so a leaf published outside this repo's release cadence is never silently coupled to `accounts/domain`'s internal churn |
| 3 | Does the port carry `actingRole`/CASL authorization? | No — authorization stays entirely inside `accounts/app`, unchanged; mirrors spec-sso.md's own Non-goal against promoting CASL to a port |
| 4 | How does JIT-provisioning's `accounts.user` write cross the plugin boundary without creating a second writer to that table? | It doesn't cross at all — `completeLogin` returns a `needs_provisioning` decision; `accounts/app` performs the insert itself and reports back via `linkProvisionedUser` (rule 11 applied to the plugin boundary, not just in-repo module boundaries) |
| 5 | Do the port's methods throw typed errors (like today's `OidcConfigRepository`) or return typed `Result` unions (like today's `OidcClient`)? | Typed `Result` unions, never throw — architecture rule 12's "handled like remote calls" applies more literally to a separately-versioned, separately-built plugin than to any other port in this repo today |
| 6 | Is the port scoped to OIDC only, or should it anticipate SAML/SCIM shapes now? | OIDC only (parent plan's own Assumptions; spec-sso.md's own Non-goals/Open questions confirm neither has a line of code behind it) — a SAML adapter later is a new `AuthenticationMethod`-shaped extension, not a reason to widen this interface speculatively today |
| 7 | Does this spec also design the admin-plane extension port? | No — that's Phase 3 of the parent plan, gated on Phase 1's investigation finding an actual capability to design a port around; entirely independent of this spec |
| 8 | Is `packages/tier1-ports`'s actual code (package.json, `src/`) created as part of this spec? | No — explicitly out of scope per the parent plan's own Phase 2 bullet ("do NOT create that package's code; this spec only documents the decision"); Phase 3 of the *parent roadmap* (not this plan) builds it |
| 9 | Exact registry / plugin-loading mechanism `knowhow-enterprise` and `tier1-ports` are published to? | Deferred to ADR 0009 (this plan's Phase 4) — this spec only fixes that `tier1-ports` must be genuinely published and exact-version-pinned (Requirement EP9), not which registry |

## Open questions

- **Exact registry and plugin-loading wiring.** Fixed by ADR 0009 (Phase 4 of this plan), not
  here — this spec only names the requirement (EP9), not the mechanism.
- **Bounded-timeout value for a plugin's async port calls.** NFR "Reliability" fixes the
  requirement that one exists; the actual number (and whether it's configurable) is Phase 3/4's
  job.
- **License-tier gating.** Inherited, still unresolved, from spec-sso.md's own Open questions
  (Decision log #9 there): SSO ships to every tenant today regardless of plan. This spec's
  extraction doesn't resolve that — it only relocates *where* the code lives, not *whether* it's
  gated by tier. If Tier 1 licensing is meant to gate SSO specifically (as ADR 0003 implies by
  naming it a Tier 1 feature), reconciling "every tenant gets it" (spec-sso.md) with "licensed
  feature" (ADR 0003) is a product-scope question for ADR 0009 or a `licensing/` spec change, not
  this document.
- **SCIM / IdP-side deprovisioning sync.** Inherited, still unresolved, from spec-sso.md — this
  extraction doesn't change that no automatic sync exists.
- **Do `oidc_config`/`oidc_identity`/`oidc_login_attempt` migrate to a `knowhow-enterprise`-owned
  schema at extraction time, or stay in the `accounts` Postgres schema with `knowhow-enterprise`'s
  code as the sole writer?** This spec's JIT-provisioning design (Design principle 4) assumes the
  former is the cleanest fit for rule 11 applied at the plugin boundary, but the actual data
  migration plan for tables that hold real production rows today is Phase 3 (extraction)'s
  decision to make and test, not this spec's.

## Non-goals

- **SAML support.** OIDC only (Decision log #6) — a future SAML adapter is new work following this
  same pattern, not a reason to widen `SsoProvider` speculatively now.
- **SCIM provisioning.** No code exists for it today (confirmed via the inventory correction
  above); not designed here.
- **The admin-plane extension port (`AdminPlaneProvider`).** A separate spec, gated on Phase 1's
  investigation (Decision log #7).
- **The plugin-loading mechanism itself** (how `apps/server`'s composition root discovers and
  conditionally loads `knowhow-enterprise`, registry authentication, package integrity). ADR 0009,
  Phase 4 of this plan.
- **Actually refactoring `accounts/`'s seven existing OIDC use cases onto this port.** Phase 3 of
  the *parent* roadmap (`platform/docs/roadmaps/knowhow-open-core-conversion.md`), not this plan or
  this spec (Requirement EP10).
- **Creating `packages/tier1-ports`'s actual code.** Explicitly out of scope for this spec
  (Decision log #8) — documented here, built later.
- **License-tier gating as a mechanism.** See Open questions — an explicit unresolved question,
  not a decision either way.

# 0009. Tier 1 plugin-loading mechanism

## Status

Accepted

## Context

`platform/docs/adr/0003-open-core-licensing-and-distribution-model.md` (Decision item 3) splits
licensed capability into two tiers: Tier 2 (audit logging, etc.) stays in the open `knowhow` repo
behind a runtime gate; **Tier 1** (SSO today; the multi-tenant admin plane, if it ever exists) is
extracted into a separate, closed-source repo, `knowhow-enterprise`, "loaded by the open core
through an extension port" — never present in the public repo at all, because a runtime `if` a
customer can read and patch out is not a real control, per ADR 0003's own revision note.

This is Phase 4 of `platform/docs/plans/plan-convert-knowhow-opencore-phase-2.md`, the plan's own
"highest-uncertainty phase" — ADR 0003 calls this "genuinely new work" with "no existing pattern in
the codebase to copy." Two upstream documents this ADR builds on and cross-references:

- **`docs/specs/spec-tier1-sso-extraction-port.md`** (decided, Phase 2 of the same plan) fixes the
  `SsoProvider` port interface and its home, a new published leaf package `packages/tier1-ports/`
  (npm name `@knowhow/tier1-ports`) — a dependency-free, no-domain/app/adapters-split leaf
  following the same carve-out `docs/rules/architecture.md`'s "Apply DDD/hexagonal — don't
  cargo-cult it" section already grants `crypto/`, `net-guards/`, `lazy-load/`, `framing/`, and
  `cursor-codec/`. It sits alongside `accounts/` in `packages/`, depends on nothing else in the
  monorepo (not even `accounts/` — its DTOs are independently declared, mirroring `accounts/domain`
  structurally rather than importing it, the same "separate implementation, same shape" choice
  `identity/`'s own `MetricCounter` makes relative to `accounts/`). `accounts/` depends on it via
  `workspace:*` like any other internal leaf; `knowhow-enterprise` depends on it as a genuine
  external npm dependency pinned to an exact version, once published — that spec explicitly defers
  the registry/publish mechanism itself to this ADR (its Decision log #9, its Open questions'
  "Exact registry and plugin-loading wiring" item, and Requirement EP9's "the registry choice
  itself is ADR 0009's decision, not re-litigated here").
- **`knowhow-enterprise/docs/extraction-inventory.md`** (Phase 1/Phase 3 of the same plan) records
  that no multi-tenant admin/management-plane capability exists anywhere in `knowhow` today — every
  `packages/admin` screen is tenant-scoped self-service behind `spec-tenancy.md`'s RLS boundary, and
  `packages/connectors/runtime` carries no SSO/admin-plane coupling (correcting ADR 0003's
  unverified claim to the contrary). Phase 3 therefore landed on branch B: no `AdminPlaneProvider`
  port is designed, and an open item has been raised to the product owner on whether a multi-tenant
  admin plane should become its own PRD or be dropped from Tier 1's v1 scope. **This ADR is not
  blocked by that open item** — everything below applies equally whether zero or one extension port
  ends up backed by `knowhow-enterprise`; the mechanism doesn't change shape based on how many ports
  it eventually loads. Where this ADR needs a concrete example, it uses `SsoProvider`, the one port
  that exists.
- **`packages/licensing`'s `LicenseStatusProvider`** (`spec-licensing.md`, decided, implemented) is
  the existing entitlement port this ADR's gate reuses rather than duplicates:

  ```typescript
  export interface LicenseStatusProvider {
    getStatus(tenantId: string): Promise<LicenseStatus>; // valid | warning | disabled
  }
  ```

  Two properties of the existing design matter directly to this ADR's gate design:
  - `LicenseStatus` is a flat valid/warning/disabled state machine with **no tier field** —
    `spec-licensing.md`'s own Open questions name "fine-grained entitlement enforcement
    (tenant/seat/feature tiers)" as unresolved, and ADR 0003 confirms the practical consequence:
    "the published license... covers both tiers" (line 158) — one valid license unlocks Tier 1 and
    Tier 2 together; there is no separate "Tier 1 only" token to check for today.
  - Self-hosted licensing is **deployment-wide, not tenant-scoped** —
    `SelfHostedTokenSource.resolve(_tenantId)` explicitly ignores its `tenantId` argument ("self-
    hosted licensing is deployment-wide, not per-tenant"). Managed licensing, by contrast, is
    genuinely per-tenant (`ManagedTenantSource` reads `licensing.tenant_state` keyed by tenant).
    `spec-tier1-sso-extraction-port.md`'s own Open questions flags the resulting tension —
    "reconciling 'every tenant gets it' (spec-sso.md) with 'licensed feature' (ADR 0003) is a
    product-scope question for ADR 0009 or a `licensing/` spec change" — and assigns it here. This
    ADR resolves it (see Decision, "Gate 2").
- **`apps/server/src/main.ts`** already establishes the pattern this ADR follows for a build-time-
  vs-runtime credential split: `LICENSING_MODE` and the self-hosted public-key/phone-home secrets
  are read via `process.env.LICENSING_*`, then a distinct self-hosted build variant
  (`tools/build-bundle.mjs`) replaces those reads with literal strings via esbuild `--define` before
  minifying, so a self-hosted image never even contains the code path that could read a customer-
  supplied override. This ADR's registry-credential design (Decision, "Registry and credential
  handling") reuses the same build-variant precedent rather than inventing a new one.
- `docs/adr/0006-infra-ansible-directory.md` establishes this repo's existing discipline for
  root-equivalent credentials: "referenced by name in checked-in files, even though their values
  never are" — the same discipline this ADR applies to the registry token.

## Decision

### Discovery and load mechanism (composition root)

The parent plan's Assumptions section names "a conditional `import()` against a private npm-
compatible registry" as the starting candidate. This ADR **confirms the conditional-`import()`
shape but refines "against a registry" to a build-time-populated, runtime-registry-free
mechanism**: `apps/server`'s composition root never talks to any package registry while running.

- `knowhow-enterprise` publishes `@knowhow/enterprise` to **GitHub Packages' npm registry**
  (`npm.pkg.github.com`), scoped to the same GitHub organization that owns the private
  `knowhow-enterprise` repository. This is the concrete registry choice
  `spec-tier1-sso-extraction-port.md` Decision log #9 deferred to this ADR. Reasoning: it is an
  npm-compatible registry (satisfies the plan's own framing), requires no new vendor/infrastructure
  beyond GitHub access this org already has, supports scoped packages and standard npm tarball
  integrity metadata (below), and keeps private-package hosting on the same platform as the private
  source repo itself.
- `@knowhow/tier1-ports` is **published to the public npm registry**, not GitHub Packages — it
  carries no business logic and no secrets (`spec-tier1-sso-extraction-port.md` NFR "Security":
  "`packages/tier1-ports` itself carries no secrets, no credentials, and no config — it is pure
  type declarations"), and being genuinely public matches its role as the open-core project's own
  published contract. `knowhow-enterprise`'s build therefore needs **no credential at all** to
  resolve `@knowhow/tier1-ports` — only `@knowhow/enterprise` itself requires private-registry
  authentication.
- `@knowhow/enterprise` is installed into `node_modules` **only as part of building a distinct,
  vendor-only Docker image variant** — a third variant alongside today's self-hosted-free and
  managed images, e.g. `knowhow:self-hosted-enterprise` — never as a `dependencies` entry in the
  open `knowhow` repo's own `package.json`/`pnpm-workspace.yaml`. This is load-bearing, not
  incidental: if the open repo's workspace declared `@knowhow/enterprise` as a dependency, running
  `pnpm install` against the public repo — something any contributor or CI fork does — would
  require private-registry credentials or fail, which is exactly the leak/availability problem
  Requirement PL2 below rules out. The install step that fetches `@knowhow/enterprise` runs in a
  separate, vendor-internal build pipeline/Dockerfile stage that produces this one extra image
  variant; that pipeline's lockfile and manifest referencing `@knowhow/enterprise` live in
  vendor-internal build tooling, not in the public `knowhow` repository.
- At runtime, `apps/server`'s composition root performs exactly one bounded, try/caught dynamic
  import of a bare specifier:

  ```typescript
  let enterpriseModule: EnterpriseModuleShape | undefined;
  try {
    enterpriseModule = await import("@knowhow/enterprise");
  } catch {
    enterpriseModule = undefined; // not present in this image variant — the expected free-tier case
  }
  ```

  Node's own module resolution is the discovery mechanism: the import resolves when
  `node_modules/@knowhow/enterprise` exists (the `-enterprise` image variant) and fails with a
  plain module-not-found error otherwise (every other image variant) — no registry call, no
  network access, no credential, ever, inside a running container.
- **Managed mode always builds with `@knowhow/enterprise` present** — since managed is exclusively
  the vendor's own operated SaaS (`docs/ops/hosting.md`), the same distinction "self-hosted-free vs.
  self-hosted-enterprise" doesn't apply to it; there is one managed image, and it is always the
  `-enterprise` variant. This is why Gate 2 below treats managed mode differently from self-hosted.

### Gate 1 — attempt the load only where the module can exist

The dynamic `import()` above is attempted unconditionally in every image variant; whether it
*resolves* is entirely a function of which image is running, decided at build time, not by any
runtime license check. Attempting a bare-specifier import that legitimately doesn't exist in
`node_modules` is a normal, cheap, side-effect-free Node operation (a filesystem resolution
failure) — there is nothing sensitive about attempting it.

### Gate 2 — the composition root's license gate (external, per Security review)

Whether a *resolved* module is actually **activated** (wired into the composition root's port
map, replacing `NoOpSsoProvider`) is gated by `packages/licensing`'s existing
`LicenseStatusProvider`, reused rather than duplicated:

- **Self-hosted-enterprise image:** at boot, after the module resolves, call
  `licenseStatusProvider.getStatus(TIER1_BOOT_TENANT_ID)` once, where `TIER1_BOOT_TENANT_ID` is a
  fixed, documented sentinel string (not a real tenant) — safe because
  `SelfHostedTokenSource.resolve` structurally ignores its `tenantId` argument (Context, above);
  the sentinel exists only so the call site is self-documenting about *why* an arbitrary string is
  legal here, mirroring this repo's existing discipline of commenting non-obvious-but-correct calls
  (e.g. `licensing.config.ts`'s own header comment on `LICENSING_MODE`'s absent field). Reuse
  `decideLicenseGateOutcome` (`packages/licensing`) exactly as `accounts/adapters/http/
  llm-usage-handlers.ts` already does (the Tier 2 gate's current live call site, since commit
  `a8de954` narrowed license gating out of `mcp-server`'s and `wiki`'s core request paths and
  into that handler instead): `valid` or `warning` → activate the real provider; `disabled` or
  `error` (the port call itself throwing) → do not activate; keep `NoOpSsoProvider` wired.
- **Managed-enterprise image:** the module is always present (above), and Tier 1 entitlement is
  inherently per-tenant in managed mode (`ManagedTenantSource`), which a one-time boot-level check
  cannot resolve — there is no single "the deployment's" license to ask about when different
  tenants may have different entitlement. This ADR therefore does **not** gate managed-mode
  *activation* at the composition root at all: the real provider is always wired in for managed. Per-
  tenant enforcement is pushed to the same layer every other Tier 1/Tier 2 capability already
  enforces it at: `accounts/app`'s port-calling use cases (Phase 3 of the parent roadmap, when it
  refactors the seven OIDC use cases onto `SsoProvider`) must call
  `licenseStatusProvider.getStatus(tenantId)` themselves before delegating to the real
  `SsoProvider`, via the same `decideLicenseGateOutcome` pattern `accounts/adapters/http/
  llm-usage-handlers.ts` already uses for the Tier 2 gate.
  **This is the resolution to `spec-tier1-sso-extraction-port.md`'s open "License-tier gating"
  question**: the plugin-*loading* decision (this ADR) is deployment/build-variant-scoped, never
  per-tenant; per-tenant Tier 1 *entitlement enforcement* for a specific capability like SSO is that
  capability's own port-calling code's job, unchanged in shape from how `mcp-server`/`wiki` already
  gate their own Tier 2 capabilities today. This ADR states the requirement (Requirement PL5); the
  actual `accounts/app` call sites are Phase 3's to write.
- This is explicitly the **external gate**: "attempt activation only if licensed" (self-hosted) or
  "always wire in, enforce per call" (managed) — distinct from, and not a substitute for, the
  plugin's own internal check below.

### `knowhow-enterprise`'s own internal license check (defense-in-depth)

Per ADR 0003's own requirement ("it still carries its own license check internally as defense in
depth, not as the only protection"), this ADR imposes the following **on `knowhow-enterprise`
itself** — verified by that repo's own test suite when Phase 3 builds it, not by `knowhow`'s CI,
since it is a separate repository:

- Every real port implementation `knowhow-enterprise` exports (e.g. its real `SsoProvider`) MUST
  independently verify a currently-valid license before activating, using its **own**, separately
  implemented check against the license material available to it — not by trusting a boolean or
  "already checked" flag passed in by whatever constructed it. Defense-in-depth means an
  independent implementation, not a shared call to the exact code path Gate 2 already ran: a single
  bug or bypass in `packages/licensing`'s gate (or in main.ts's own wiring) must not also defeat this
  layer.
- Concretely: `knowhow-enterprise` bundles its own copy of the same public-key verification logic
  `packages/licensing`'s `JwtLicenseValidator` uses for self-hosted mode (same license-token format,
  independently re-verified) and reads the license token/public keys directly from the composition
  root's constructor injection *and* is written so that constructing it with an invalid, missing, or
  unverifiable license still produces a working object, not a thrown error — one whose every method
  degrades to the exact same fail-closed defaults `NoOpSsoProvider` uses (per
  `spec-tier1-sso-extraction-port.md`'s "No-op default" table: `resolveLoginMethod` →
  `{method:'password'}`, `isSsoEnforced` → `false`, every mutating call → `{ok:false,
  reason:'unavailable'}`).
- This must hold **regardless of how the object was constructed** — including a stale build, a
  manual `import()` in a test or debugging session, or a bug in `apps/server`'s own gating logic
  that activates it without a valid license. The plugin's own refusal is what makes it safe to be
  wrong about Gate 2, not a substitute for getting Gate 2 right.

### Registry and credential handling

- The GitHub Packages token used to publish/consume `@knowhow/enterprise` is scoped under a
  dedicated config namespace, `TIER1_PLUGIN_*`, independent of `LICENSING_*` and `ACCOUNTS_*`
  (architecture rule 13). Unlike every other `*.config.ts` file in `apps/server/src/config/`,
  **this namespace is never read by `apps/server`'s own runtime code at all** — the credential
  (`TIER1_PLUGIN_REGISTRY_TOKEN`) is consumed exclusively by the vendor-internal build pipeline that
  produces the `-enterprise` image variants, supplied via Doppler to that pipeline only (never to
  any deployed container's environment, per the top-level project convention that "env vars come
  from Doppler only"), and via BuildKit's `--secret` mount at the Docker build step that runs `npm
  install` — never as a Docker `ARG`/`ENV`, so it never lands in any image layer or layer history. A
  deployed container, self-hosted or managed, therefore has no way to leak this credential in a log
  or error message, because it never has the credential to begin with — the strongest form of "never
  in the open repo's config surface, logs, or error messages" this ADR's Security review item can
  offer.
- `TIER1_PLUGIN_ENABLED` (boolean, default `true`) is the one runtime member of the `TIER1_PLUGIN_*`
  namespace apps/server does read, at boot, alongside every other kill switch this repo already uses
  (`TOON_ENCODING_ENABLED`, `SEARCH_INFER_CONTEXT`, `INDEXING_RECURRING_WINDOWS`). Setting it to
  `false` forces the no-op default regardless of image variant or license state — an operator-facing
  incident-response lever (e.g. a suspected plugin bug) that needs no redeploy, image swap, or
  license change to use.

### Package integrity

- `knowhow-enterprise`'s build manifest pins `@knowhow/enterprise` — and its own dependency on
  `@knowhow/tier1-ports` — to an **exact version string, never a floating range or dist-tag**
  (mirrors `spec-tier1-sso-extraction-port.md` Requirement EP9's identical requirement for the
  `tier1-ports` side of the same relationship).
- The `-enterprise` image build's install step uses ordinary `npm`/`pnpm` install behavior against
  GitHub Packages, which serves standard npm registry manifests including a `dist.integrity`
  SHA-512 tarball hash; the build must not pass any flag that disables integrity verification
  (e.g. no `--no-verify`-equivalent), and the resulting lockfile (committed in the vendor-internal
  build tooling, not in the public `knowhow` repo) pins that hash. A compromised registry credential
  or a MITM during fetch cannot silently substitute a different tarball for the pinned version
  without the install step failing its own integrity check.
- If the registry additionally supports package provenance/signature attestation (e.g. npm
  provenance-style signing), the build SHOULD verify it; this ADR does not block on that being
  available today, per the plan's own "if the registry supports it" phrasing — checksum
  verification above is the non-negotiable baseline, signature verification is a should-have that
  strengthens the same guarantee.

### Observability

One OTel meter, `@knowhow/tier1-plugin`, created at the composition root the same way
`licensingMeter`/`connectorsWebhookMeter`/`searchMeter` already are, emitting exactly one measurement
per boot attempt:

- `tier1_plugin_load_total{outcome}` — a counter incremented once at boot, `outcome` one of:
  - `"absent"` — module not found in `node_modules` (free-tier image variant) **or** Gate 2 declined
    to activate (self-hosted, no valid license) **or** `TIER1_PLUGIN_ENABLED=false`. All three
    collapse into this one bucket deliberately: from an operator's perspective, "nothing is
    activated" is the single, unremarkable, expected free-tier-or-disabled state, matching the
    plan's own framing ("no license/plugin absent" is one expected case, not three to distinguish).
  - `"loaded"` — module resolved, Gate 2 activated it (or managed mode always-activate), and the
    plugin's own internal check (above) passed.
  - `"load_failed"` — the module resolved and Gate 2 determined it *should* be active (self-hosted
    with a valid license; any managed boot), but import, construction, or the plugin's own internal
    check threw or otherwise failed. This is the one operator-actionable outcome: someone is paying
    for Tier 1 and not getting it.
- On `"load_failed"`, a single structured `console.error("tier1-plugin: failed to load
  @knowhow/enterprise", { reason, imageVariant })` at boot, matching this repo's existing structured-
  log shape (`console.error("licensing: ...", {...})` in `main.ts`) — the log payload MUST NOT
  include the registry token (which, per above, `apps/server` never has at runtime anyway) or any
  license token material.

### The no-op default (checkable acceptance criterion)

**`apps/server` MUST complete its boot sequence (process starts, health check passes, HTTP server
accepts connections) and serve password-only login — `ResolveLoginMethod` resolving to
`{method: 'password'}` for every email — in every one of these cases, without crashing, hanging, or
degrading any non-Tier-1 functionality:**

1. `@knowhow/enterprise` is absent from `node_modules` (the free-tier self-hosted or, hypothetically,
   any future non-enterprise image variant).
2. `@knowhow/enterprise` is present but no valid Tier 1 license exists (self-hosted-enterprise image,
   `LicenseStatusProvider` reports `disabled` or throws).
3. `@knowhow/enterprise` is present, a license is present, but the module throws during import,
   construction, or its own internal check (the `"load_failed"` case above).
4. `TIER1_PLUGIN_ENABLED=false`, regardless of image variant or license state.

This is the same "no-op default must fail closed" requirement `spec-tier1-sso-extraction-port.md`
already states at the port level (Design principle 6, Requirement EP6); this ADR states it as the
composition root's own boot-level contract so Phase 3 can write a single integration/E2E test
against it (mirroring that spec's own Testing section, "apps/server boots and serves password-only
login successfully when knowhow-enterprise is entirely absent — ... verified end-to-end").

### Trust boundary

`knowhow-enterprise` is a **fully trusted, same-privilege, in-process plugin — not a sandboxed
one.** It runs in the same Node process, same event loop, same memory space, with the same
filesystem/network/database access as every other module `apps/server` wires at its composition
root; nothing in this ADR's mechanism (dynamic `import()`, license gating, the internal check above)
provides runtime isolation, and none is intended to. The real security boundary is **access control
and code review on the private `knowhow-enterprise` repository itself** — restricting who can push
code that will eventually run in-process inside every licensed customer's `apps/server` — exactly
the posture `knowhow-enterprise/README.md` already states ("loaded by the open core through an
extension port," in-process, same runtime). A reader of this ADR should not infer sandboxing,
capability restriction, or reduced trust from the word "plugin"; it means "separately repository,
separately built, separately versioned," not "isolated."

## Requirements

**PL1.** `apps/server`'s open-repo `package.json`/`pnpm-workspace.yaml` never declares
`@knowhow/enterprise` as a dependency. *Acceptance:* `pnpm install` against a clean clone of the
public `knowhow` repo succeeds with zero network calls to GitHub Packages or any private registry.

**PL2.** The composition root performs exactly one bounded `try { await import("@knowhow/enterprise")
} catch {}` at boot; a resolution failure (module absent) is treated identically to "not licensed"
for observability purposes (the `"absent"` bucket, Observability above) and never logged as an
error. *Acceptance:* booting `apps/server` from an image with no `@knowhow/enterprise` in
`node_modules` emits `tier1_plugin_load_total{outcome="absent"}` and no `console.error`.

**PL3.** No runtime environment of any deployed `apps/server` container — self-hosted-free,
self-hosted-enterprise, or managed — ever holds `TIER1_PLUGIN_REGISTRY_TOKEN` (or any credential
capable of authenticating to the private registry). *Acceptance:* review of the Doppler
project(s)/scopes injected into each deployed container's environment (per `docs/ops/hosting.md`)
confirms `TIER1_PLUGIN_REGISTRY_TOKEN` is present only in the vendor-internal build-pipeline's
Doppler project, never in any project referenced by `infra/ansible/roles/knowhow/`.

**PL4.** Self-hosted activation is gated by `licenseStatusProvider.getStatus(TIER1_BOOT_TENANT_ID)`
via `decideLicenseGateOutcome`; `valid`/`warning` activate the real provider, `disabled`/`error`
leave `NoOpSsoProvider` wired. *Acceptance:* a boot-time unit/integration test constructs the
composition-root wiring against a fake `LicenseStatusProvider` returning each of the four
`LicenseGateOutcome` kinds and asserts the resulting port instance is the real adapter only for
`valid`/`warning`.

**PL5.** Managed-mode activation is unconditional at the composition root (the real provider is
always wired in); per-tenant Tier 1 entitlement enforcement for any capability the plugin backs
(e.g. SSO) is that capability's own port-calling code's responsibility, using
`licenseStatusProvider.getStatus(tenantId)` + `decideLicenseGateOutcome` at the same call sites
`mcp-server`/`wiki` already use for their own gated capabilities. *Acceptance (Phase 3, when
`accounts/app`'s OIDC use cases are refactored onto `SsoProvider`):* a managed-mode integration test
asserts a tenant with `disabled` license status gets `resolveLoginMethod` → `{method:'password'}`
and `isSsoEnforced` → `false` even though the real `SsoProvider` is activated process-wide.

**PL6.** `knowhow-enterprise`'s real port implementations perform their own independent license
verification at construction/activation time and degrade every method to the same fail-closed
defaults `NoOpSsoProvider` uses when that check fails, regardless of how they were constructed.
*Acceptance (that repo's own test suite, Phase 3):* constructing the real `SsoProvider` with a
deliberately invalid/expired/missing license and calling every method still yields the exact
`spec-tier1-sso-extraction-port.md` "No-op default" table's results, not a thrown error and not a
"real" answer.

**PL7.** `@knowhow/enterprise` and `@knowhow/tier1-ports` are each pinned to an exact version in
every manifest that depends on them — no `^`, `~`, `*`, or dist-tag. *Acceptance:* review of
`knowhow-enterprise/package.json` and the vendor-internal `-enterprise` image build manifest.

**PL8.** The `-enterprise` image build's package install step verifies standard npm tarball
integrity (`dist.integrity`) and fails the build if verification fails or is disabled.
*Acceptance:* the build pipeline's install command contains no integrity-bypass flag; a build
against a tampered/substituted tarball (integration test in the vendor-internal build pipeline, not
`knowhow`'s own CI) fails rather than silently installing.

**PL9.** Boot emits exactly one `tier1_plugin_load_total{outcome}` measurement, `outcome ∈
{"absent","loaded","load_failed"}`, and a structured `console.error` on `"load_failed"` only,
containing no registry credential or license token material. *Acceptance:* a table-driven test over
the four no-op-default scenarios (PL's "no-op default" section) plus the "module present, license
valid, loads successfully" case asserts the counter value and presence/absence of the error log for
each.

**PL10.** `apps/server` boots successfully and serves `{method:'password'}` from
`ResolveLoginMethod` in every one of the four no-op-default scenarios listed above ("The no-op
default"). *Acceptance (Phase 3, per this ADR's own cross-reference to
`spec-tier1-sso-extraction-port.md`'s Testing section):* one E2E test per scenario, driving
`apps/server`'s real HTTP boot sequence, not a unit-level fake.

**PL11.** `TIER1_PLUGIN_ENABLED=false` forces the no-op default regardless of image variant or
license state, checked before Gate 1's import attempt. *Acceptance:* a boot-time test with
`TIER1_PLUGIN_ENABLED=false` set against an image that has `@knowhow/enterprise` present and a
valid license still results in `NoOpSsoProvider` being wired and `outcome="absent"`.

## Consequences

- Three image variants exist where two did before: self-hosted-free (unchanged), managed (unchanged
  in what it ships, gains the Gate 2/PL5 per-tenant enforcement obligation once Phase 3 lands it),
  and a new self-hosted-enterprise variant. `docs/ops/hosting.md` and the vendor-internal build
  pipeline both need updates to produce and distribute the third variant — tracked as Phase 3 work
  (extraction), not this ADR.
- The open `knowhow` repo's own build, test, and `pnpm install` are completely unaffected by this
  ADR — no new dependency, no new config file read by `apps/server` at runtime beyond
  `TIER1_PLUGIN_ENABLED`, no new network call in CI. This is deliberate: the mechanism's entire
  design goal is that the public repo's contributor/build experience never changes.
- `packages/tier1-ports` gains a genuine external consumer contract the moment it's published
  (public npm registry) — any breaking change to it is now a real breaking-API-change concern
  (`docs/rules/architecture.md`'s "Designing for extraction" section, "change it with the same care
  as a breaking API change"), reachable outside this monorepo's own version control for the first
  time in this repo's history.
- Phase 3 (extraction) inherits eleven concrete, testable requirements (PL1–PL11) to build and test
  against, plus the two port-level requirements (`spec-tier1-sso-extraction-port.md`'s EP1–EP10)
  this ADR cross-references rather than restates. Nothing in Phase 3 needs to re-derive the
  plugin-loading design from scratch.
- If a future Tier 1 capability needs a second port (e.g. if the admin-plane open item resolves to
  "yes, build it"), it is added to `packages/tier1-ports`'s barrel and to `knowhow-enterprise`'s
  exports; this ADR's mechanism (one module, one set of gates, one observability counter) does not
  need to change shape per port — the same `enterpriseModule` import surfaces however many ports
  `@knowhow/enterprise` chooses to export.

## Alternatives considered

- **Live runtime `import()`/fetch against the registry at container startup**, rather than
  populating `node_modules` at image-build time. Rejected: requires a real registry credential
  inside every self-hosted-enterprise container at runtime (directly working against the Security
  review's credential-leak concern — a credential that exists at runtime can eventually appear in a
  log or crash dump even with the best intentions), makes boot depend on a live network call to an
  external registry (violating the no-op-must-still-boot requirement's spirit — a registry outage
  should never be able to affect boot), and re-fetches on every restart for no benefit over a
  baked image.
- **A separate Tier 1 microservice, called over HTTP/gRPC**, instead of an in-process plugin.
  Rejected: contradicts the trust-boundary decision already fixed by
  `knowhow-enterprise/README.md` and ADR 0003 (in-process, same runtime, not "shared across
  products" like `license-server`); adds a network hop and a new failure mode to
  `spec-sso.md`'s login-critical-path NFR budgets, which assume an in-process call.
- **A private git dependency (git+ssh URL) instead of a registry package.** Rejected: git-based npm
  installs bypass the standard npm tarball `dist.integrity` check this ADR relies on for package
  integrity (Requirement PL8); a git tag can be force-moved to point at different content without
  changing the "version" a manifest pins, which is a materially weaker pinning guarantee than a
  registry-published, checksummed tarball.
- **Baking `@knowhow/enterprise` into the single existing self-hosted image, gated only by a
  runtime license check** (no separate image variant). Rejected outright: this is exactly the
  vulnerability ADR 0003's own revision extracted Tier 1 into a separate repo to fix — code present
  in a distributed artifact can be read and patched out by anyone with the image, regardless of how
  the runtime gate is written. A separate image variant, where the code is genuinely absent from
  every non-enterprise artifact, is the entire point.

# Licensing — Technical PRD

**Status: decided.** **Owner:** knowhow core/architecture maintainers — sign-off on the token
format and key-management approach (Decision 1, and the key-compromise response added below), and
on the anti-tamper mechanisms added by the 2026-08-04 security review (the clock-rollback
watermark and state-integrity tag, Decisions 1 and 3; the signed phone-home response, Decision 2),
is required before implementation begins, given the security sensitivity of a forgeable-license
bug. **Last updated:** 2026-09-08 — see "Changelog" at the end of this document for what changed
and why; prior revisions were not separately dated.

This spec fixes `licensing/`, the **one** module enforcing product
entitlement everywhere knowhow runs — self-hosted customer deployments (`spec-self-hosted.md`'s
distribution model) and our own shared, multi-tenant SaaS hosting alike — so the two hosting
models never grow diverging implementations of "is this allowed to serve." It implements
*within* boundaries other specs already fix and does not re-decide them:

- `spec-modules.md` fixes the shared-module pattern (`tenancy/`, `identity/`) this module
  follows, the data-ownership rule, and the composition-root wiring list.
- `spec-tenancy.md` fixes tenant identity and the `tenant_id` + RLS mechanics
  `licensing.tenant_state` follows. `licensing/` consumes no `tenancy/` port: its one
  tenant-scoped table is pinned to the default pool (the same placement exception `identity/`'s
  credential store and `accounts/`'s schema already use), because entitlement is checked at the
  request edge *before* any `db_target`-routed connection exists — see Decision 4 and Schema.
- `spec-identity.md` and `spec-mcp-server.md` fix how `mcp-server/` and `wiki/adapters/http`
  resolve a caller's `tenantId` at the request edge before calling `search/app` — this spec adds
  one more request-edge check alongside that resolution, never inside it.
- `spec-self-hosted.md` fixes how the software is packaged and distributed for self-host
  (bundled, minified images). This spec is independent of that one architecturally for the
  *mechanism* — the licensing mechanism works the same regardless of how the image reached the
  customer — but the two were designed together and a self-hosted deployment needs both. One
  narrow, explicit dependency was added by the 2026-08-04 security-review amendments below:
  self-hosted's build now needs a distinct build variant baking in `LICENSING_MODE` (Decision 4)
  the same way it already bakes in Decision 1's key set — see the amendment to
  `spec-self-hosted.md`'s Decision 1 under "Required amendments to other specs."
- `spec-accounts.md` (accepted, not yet implemented) is amended by this spec — see "Composing
  with `accounts/`" (Decision 5) and that document's own updated sections.

## Problem

Two problems neither the codebase nor any other spec answers:

1. **What stops someone running the software without paying.** Nothing today distinguishes a
   licensed deployment from an unlicensed one — no license artifact, no verification, no
   enforcement. Decided: an offline-verifiable signed token as the primary mechanism for
   self-hosted deployments, a weekly best-effort online check for revocation, a 30-day warning
   period, and disablement of query-time functionality only (never data ingestion) beyond that
   (Decisions 1–3).
2. **One mechanism, two hosting models.** The same software runs two ways: shipped to
   self-host customers, and run by us as shared, multi-tenant SaaS hosting
   (`spec-tenancy.md`'s default shared-schema-plus-RLS model). Both need the same answer to "is
   this allowed to serve," but from different sources of truth — a customer-supplied signed
   token for self-host, our own billing/control-plane state (including a free-trial grant at
   signup, Decision 5) for SaaS tenants. Building these as two separate modules, or two code
   paths inside one, would mean fixing the same bug and drifting the same policy (grace period,
   disable scope) twice. Decision 4 resolves this with one module and one pluggable-source
   axis — the same shape `identity/`'s credential adapters and `llm-provider/`'s
   per-environment `ChatModel` adapters already use in this codebase.

This spec defines the token format, the verification/enforcement mechanism, the `licensing/`
module and its two pluggable entitlement sources, and how it composes with `accounts/`'s
self-service signup flow. It does **not** define the commercial purchase/checkout flow, the
internal tool that mints self-hosted license tokens, or the billing/control-plane integration
that feeds managed-mode subscription lapses — see Non-goals.

**Success signal.** This work is done when: (1) every self-hosted deployment and every managed
tenant has an enforceable, offline-first entitlement check with no window where "no answer"
silently behaves as "always allowed"; (2) zero query-time requests are ever served to a
deployment/tenant in `disabled` state, and zero ingestion/connector requests are ever refused
for licensing reasons, in any state; (3) an at-risk deployment or tenant (`warning` state, or
repeated phone-home failures) is identifiable from telemetry alone, without waiting on a
customer support ticket (see the new "Observability and operational signals" section) — **for
managed-mode tenants, and for any self-hosted deployment with phone-home reachability at all; a
fully air-gapped self-hosted deployment is invisible to the vendor by design (Decision 1's
offline guarantee), and this signal does not, and cannot, claim otherwise for that case, stated
explicitly per the 2026-08-04 security review rather than left as an implicit overclaim**. All
three are verified by the scenarios in "Behavioral acceptance criteria" below, not left as an
unmeasured aspiration. There is no revenue/adoption metric target here — that belongs to the
commercial motion this spec explicitly excludes (see Non-goals) — this is an engineering
completeness signal, not a business KPI.

## Decisions

### 1. License artifact — DECIDED: offline-verifiable signed token

A license is a signed JWT (Ed25519, via the `jose` library — small keys/signatures, no RSA
padding footguns, well-supported for Node), carrying:

```typescript
interface License {
  licenseId: string       // opaque identifier, matched against phone-home responses
  licenseeName: string    // display-only
  products: string[]      // which products this license covers — shape and semantics owned by
                           // license-server/docs/wire-contract.md (the locked wire contract);
                           // see "Amended (2026-09-08, ...)" below for what knowhow does with it
  notBefore: Date
  notAfter: Date          // the license's term end — the offline-verifiable expiry
  keyVersion: string      // which embedded public key verifies this token's signature
}
```

**Amended (2026-09-08, `plan-knowhow-conversion-phase-0-1.md`):** `products` above is new — the
wire shape itself is not redecided here, only pointed at: `license-server/docs/wire-contract.md`
is the locked wire contract for this claim (`products: string[]`, non-empty, drawn from
`knowhow`/`kungu`/`fabrikant`), and this spec adds no shape of its own beyond that pointer.
`LicenseValidator.verify`'s contract (Ports, below) is amended to match: a structurally valid,
unexpired token whose `products` claim is absent, malformed, or doesn't include `"knowhow"` is
`{ ok: false, reason: 'invalid_signature' }` — reusing the existing reason value rather than
introducing a new one, since the caller-observable outcome (this deployment/tenant is not
entitled to serve) is the same either way. This check runs only *after* signature and
`notBefore`/`notAfter` validation succeed, never before: a forged token still fails on signature
first and never learns, from the response alone, whether it would have passed the `products`
check too — the same "don't leak more than the caller needs to know" posture `spec-mcp-server.md`
already applies to `NOT_FOUND`/`ACCESS_DENIED`. This claim exists because `license-server` is now
shared across `knowhow`/`kungu`/`fabrikant` (one issuer, one token format) — without it, a token
issued for a different product would verify as valid here too, since nothing else in this token's
shape is product-specific.

The signing **private** key never leaves the vendor's issuance process (out of scope here — see
Non-goals). One or more **public** keys, indexed by `keyVersion`, are baked into the image at
build time — never customer-configurable, never read from an env var or mounted file. A
customer cannot forge or substitute a license by pointing the verifier at their own key; only a
new image build (ours) can add a key version, which is how rotation works without invalidating
already-issued tokens.

"Baked in" means, concretely: the key set is a build-time constant handed to
`JwtLicenseValidator` at the composition root (plain constructor injection), never a
module-level hard-code and never part of any config namespace. That one seam is deliberate —
it is what lets unit tests construct the validator with fixture key pairs and lets the E2E
boot the real process with a test-signed token (see Testing implications), without a
customer-facing configuration surface ever existing.

**Key compromise is a distinct case from routine rotation, and is handled differently.** Routine
rotation (above) deliberately preserves already-issued tokens' validity when a new `keyVersion`
is added. A **compromised** private key must not get that treatment: if a signing key leaks, the
fix is to ship a new image whose embedded key set marks the compromised `keyVersion` as revoked
(a small allow-list → deny-list flip on the same build-time constant `JwtLicenseValidator`
already receives) — any token whose `keyVersion` matches a revoked version fails verification
immediately (`invalid_signature`), regardless of its own `notAfter`. This is an operational/
build-time response using the same mechanism rotation already provides, not a new runtime port
or a new decision — recorded here because compromise response is exactly the kind of thing
that's easy to leave implicit until it's needed under pressure. Coordinating *when* to treat a
specific `keyVersion` as compromised (vs. merely superseded) is an ops judgment call, parallel to
the existing "License issuance tooling and key management" Open question — this paragraph fixes
only that the verification mechanism already supports it, so no future spec change is needed to
act on a compromise.

**This offline remediation path is now backed by a faster online one for any instance that isn't
fully air-gapped.** Decision 2's phone-home request now carries enough for the vendor to resolve
the checking-in token's `keyVersion` server-side; marking that `keyVersion` compromised in the
vendor's own records makes every phone-home-reachable instance receive `{ result: 'revoked' }` on
its next weekly check, without waiting for that instance to pull a new image. Only genuinely
air-gapped instances still depend solely on the image-upgrade path above — an accepted,
unavoidable cost of the offline-first design (Decision 1), not a new gap.

Verification requires **no network access** — signature check against the embedded public key,
then `notBefore <= now <= notAfter`. This is what makes the license "offline": an air-gapped
deployment runs correctly, indefinitely, on a still-valid token, with zero calls out.

**Offline verification is clock-dependent, and clock rollback is a distinct residual risk from
key compromise — addressed, not eliminated.** Both this decision's `notBefore <= now <= notAfter`
check and Decision 3's `warning`/`disabled` derivation trust the host's system clock. A
self-hosted operator, who by definition also controls the host running the container, can roll
that clock backward to keep an expired token inside its validity window indefinitely, or hold
`now` just under the 30-day disable threshold forever. V1 raises the floor without claiming to
eliminate this: `RefreshLicenseState` persists a monotonic watermark (`highest_observed_at`,
Schema) alongside `not_valid_since`, and every clock read feeding this decision's expiry check and
Decision 3's derivation uses `max(system_clock_now(), highest_observed_at)`, never the raw system
clock — so the effective time can only move forward regardless of what the host clock reports on
any single run. This defeats casual clock rollback on its own. **It does not defend against an
operator who rolls the clock back *and* edits `licensing.deployment_state` in the same session**
— at that point the operator has strictly greater access than any offline mechanism can
technically exclude, and the residual risk is accepted deliberately, on the same reasoning
`spec-self-hosted.md` already applies to code obfuscation: a fully-privileged operator of their
own infrastructure is a legal question (the license/EULA's audit-rights and no-tamper terms), not
one this module can close with more cryptography. Stated here so the boundary is explicit, not
silently assumed away.

The customer supplies the token via `LICENSING_LICENSE_TOKEN` (the JWT string) or
`LICENSING_LICENSE_FILE_PATH` (a mounted file containing it); if both are set, the file wins.
Read once at boot — **changing the token requires a restart**, the same load-once-at-boot
convention every other module's config namespace already follows in this repo (`IDENTITY_*`,
`TENANCY_*`).

### 2. Phone-home check — DECIDED: weekly, best-effort, additive only

Once a week (`LICENSING_PHONE_HOME_INTERVAL_MS`, default `604800000`), the running instance
posts `{ licenseId }` to a fixed vendor licensing endpoint, with a request timeout of
`LICENSING_PHONE_HOME_TIMEOUT_MS` (default `10000`, non-configurable by the customer like the
endpoint itself), and expects `{ result: 'active' }` or `{ result: 'revoked' }`. Authentication
to this endpoint, if any, is the vendor issuance/ops process's concern — the same deferral as key
management in Open Questions, not a customer-facing configuration surface — this spec fixes only
the request/response contract above and the timeout that bounds it. **The endpoint URL is baked
into the image at build time, not exposed as
a customer-configurable env var** — a configurable endpoint would let a customer point it at a
server that always answers `active`, trivially defeating the one channel that can catch
revocation before a token's own `notAfter`. (This is a floor-raise, not a guarantee — a
determined actor can still patch a baked-in URL out of a JS bundle; the token's own bounded
`notAfter` caps the worst case to the remaining license term regardless.) The same
constructor-injection rule as Decision 1's key set applies: `HttpLicenseCheckClient` receives
the endpoint URL at the composition root from a build-time constant — which is also what lets
its contract test point it at a mocked HTTP server.

**Network unreachability is never treated as invalidity.** If the check times out, the endpoint
is unreachable, or the response is malformed, the instance logs it and keeps running on the last
known-good result — this is the property that keeps Decision 1's "offline" claim honest for
customers with restricted egress: losing a connection to our licensing server must never be
indistinguishable from an actually-invalid license. Only an explicit `{ result: 'revoked' }`
response, or the token's own offline expiry (Decision 1), starts the not-valid clock in
Decision 3.

The first offline verification (Decision 1) runs synchronously at boot — fast enough (local
signature check) not to matter for startup latency. The first phone-home attempt fires
asynchronously right after; the process never blocks readiness on a network round-trip to a
server outside the customer's control.

**Phone-home responses are now signed, not trusted as plain JSON.** As originally specified,
`{ result: 'active' | 'revoked' }` traveled over the endpoint's transport security alone, with the
endpoint's own authentication explicitly deferred as an ops concern — leaving the response
forgeable by anyone on-path (a hostile network, a hijacked or misconfigured DNS resolver) in
**either** direction: forging `active` extends a bypass past a real revocation, and forging
`revoked` wrongfully trips a paying customer's 30-day disable clock, a sabotage/denial-of-service
vector against knowhow's own customers, not just a freeloading one. V1 closes this: the vendor
endpoint signs its response (Ed25519 via `jose`, the same library as Decision 1) under a
**phone-home response key**, deliberately distinct from the license-signing key so a compromise of
one doesn't compromise the other. `HttpLicenseCheckClient` verifies the signature against an
embedded public key — baked in at the same constructor-injection seam as the endpoint URL —
before trusting `result`; an unsigned or badly-signed response is treated as `unreachable`,
folding a forgery attempt into this decision's existing fail-open-on-connectivity-trouble handling
rather than letting it succeed as a new attack.

**An unrecognized `licenseId` now gets a defined, fail-closed response.** The original contract
left the endpoint's behavior for a `licenseId` it has never issued unspecified — a gap that
matters because that's exactly what a forged token (signed under a leaked private key with a
fabricated `licenseId`, Decision 1's key-compromise scenario) would trigger. The endpoint now
returns `{ result: 'revoked' }` for any `licenseId` it cannot resolve to an issued license, never
`unreachable` and never a bare error — an unknown ID is closer to "never valid" than to
"temporarily can't tell," and treating it as `unreachable` would hand a forged token exactly the
fail-open treatment this decision reserves for real connectivity trouble.

**Phone-home now carries a per-installation `instanceId`, closing part of the no-seat-binding
gap.** `RefreshLicenseState` generates a random `instanceId` (UUID) on first boot, persists it in
`licensing.deployment_state` (Schema), and sends it alongside `licenseId` on every check —
`LicenseCheckClient.check(licenseId, instanceId)` (Ports). This adds no new enforcement inside
`licensing/` itself — the response is still only `active`/`revoked`/`unreachable` — but it gives
the vendor's (out-of-scope, see Non-goals) issuance/ops process the data it needs to detect one
`licenseId` checking in from many concurrent `instanceId`s, which was previously undetectable even
in principle. Building the server-side dedup/alerting that consumes this is not designed here, the
same deferral already applied to the rest of the issuance/ops process.

### 3. Grace period and disablement — DECIDED: 30-day warning, then disable query-time paths only

```typescript
type LicenseStatus =
  | { state: 'valid' }
  | { state: 'warning'; reason: NotValidReason; notValidSince: Date; disablesAt: Date }
  | { state: 'disabled'; reason: NotValidReason; notValidSince: Date }

// Shared by both LicenseSource implementations (Decision 4) — self-hosted contributes the
// first four; managed contributes the rest. One enum, not one per source, so the state
// machine below never has to know which source produced a reason.
type NotValidReason =
  | 'not_installed' | 'invalid_signature' | 'expired' | 'revoked'   // self-hosted
  | 'subscription_lapsed' | 'suspended' | 'trial_expired'            // managed
```

- **`notValidSince` may be written in the future, not only in the past or present.** The
  derivation below is one formula regardless of which:
  - `notValidSince` is `NULL`, or later than `now`: **`valid`**.
  - `0 <= now - notValidSince < 30 days`: **`warning`**.
  - `now - notValidSince >= 30 days`: **`disabled`**.

  Each reason fixes *which* timestamp gets written: `expired` writes the token's own
  `notAfter` — not the moment the expiry was observed — so a deployment booted with a token
  that lapsed 31+ days ago is `disabled` immediately rather than harvesting a fresh 30-day
  warning window from a long-dead token (this is also what makes `disabled` reachable through
  public entry points alone — see Testing implications). `revoked` writes the time the
  revocation response was received; `not_installed`/`invalid_signature` write
  first-observed-absence/failure. Managed mode's billing-driven lapse/suspend writes pass
  their own `asOf` the same way.
  A **scheduled trial expiry** (Decision 5) is the one case that writes a *future*
  `notValidSince` up front — "valid until this date, then the ordinary warning clock starts" —
  reusing this exact mechanism rather than inventing a second "trial" concept the state machine
  has to special-case.
- **`notValidSince` is persisted in Postgres, never held only in memory and never reset by a
  restart.** Once written, it stays fixed until an explicit clearing write restores validity —
  restarting the container must not buy another 30 days. This is the same anti-bypass
  discipline `spec-tenancy.md` applies to `FORCE ROW LEVEL SECURITY`: the guard fails closed
  against the obvious workaround, not just against the happy path.
  - **Token removal or swap does not reset the clock.** While the state is already not valid,
    removing or swapping the token may change the reason (e.g. `expired` to `not_installed`)
    but `notValidSince` never moves later: the earlier stamp is kept. Consequence support
    will see: a deployment that has been `not_installed` for more than 30 days and then
    installs an expired token stays `disabled` (before this rule the stamp moved to the
    token's `notAfter`). Only a valid token, or phone-home `active` clearing a `revoked`
    reason, clears the stamp.
- **`warning` (0–30 days since `notValidSince`): full functionality continues.** A persistent
  banner appears on every rendered wiki page and as a field on `mcp-server` tool responses,
  naming the reason and the disable date. Nothing is blocked.
- **`disabled` (30+ days since `notValidSince`): only query-time paths refuse to serve.**
  `mcp-server` tool calls return a new error code (amendment to `spec-mcp-server.md`, see
  Required amendments) instead of executing a search; `wiki/`'s HTTP adapter serves a static
  "license expired/invalid" page instead of rendering content. **Connectors, ingestion, and
  enrichment keep running unaffected in every state.** This is a deliberate choice: the license
  mechanism must never be the reason a customer's content stops being captured or a connector's
  cursor stalls — data loss or a silent gap in coverage is a worse outcome (for the customer and
  for us) than a temporarily-blocked read path, and it means renewing instantly restores full
  service with nothing to backfill.
- **Returning to `valid`** (renewal, the next phone-home returning `active` after a prior
  `revoked`, or a billing-driven `clear` — Decision 5) sets `notValidSince` back to `NULL` at the
  next refresh — no separate "reset" step.
- **No license token installed at all** (self-hosted mode) is `not_installed`, entering the
  same `warning` state starting from first-observed-absence (persisted the same way) — there is
  no separate grace period ahead of the 30-day clock for a missing token; see Non-goals on
  self-hosted trial/evaluation licenses. This is distinct from managed mode's "no
  `licensing.tenant_state` row" case — see Decision 4.

**Persisted state is now tamper-evident, not just restart-proof.**
`licensing.deployment_state`'s `not_valid_since`/`not_valid_reason`/`license_id` columns are the
sole input to this state machine, and an operator has every incentive to edit them directly —
self-hosted's Postgres is inside the customer's own administrative boundary, and this table
carries no RLS to lean on (it's a deployment-wide singleton, not tenant-scoped). A new
`state_integrity_tag` column (Schema) holds an HMAC-SHA256 over `(license_id, not_valid_since,
not_valid_reason)`, keyed by a build-time secret baked into the image at the same
constructor-injection seam as Decision 1's public keys — never derived from, or stored alongside,
the row it protects. `RefreshLicenseState` recomputes and compares the tag on every read; a
mismatch means the row was edited outside the app, and the row's claimed state is discarded —
state is rederived from the installed token from scratch, exactly as if no persisted state
existed. This closes the cheapest version of direct database tampering (editing
`not_valid_since`/`not_valid_reason` in place via SQL) without claiming to close all of it.

**Row deletion is a different, only partially closable attack, and is documented as residual risk
rather than assumed away.** The integrity tag above detects *modification* of an existing row; it
cannot detect *deletion* — a deleted row leaves nothing to compare against, and the app cannot
distinguish "freshly installed, no history yet" from "history erased to reset the grace-period
clock" using only its own database. This is the same fundamental limit as Decision 1's
clock-rollback residual risk, for the same reason: the operator controls the whole stack this
state lives in. It matters specifically for `not_installed`, `invalid_signature`, and `revoked`,
whose `not_valid_since` is a first-observed wall-clock timestamp with no other source of truth to
re-derive it from — it does **not** matter for `expired`, which was always re-derived from the
token's own signed `notAfter` regardless of what's persisted (the dating rule above), making
`expired` the one reason immune to both this and the clock-rollback risk. Mitigation here is
operational, not cryptographic: `RefreshLicenseState` logs at `error` severity, feeding the
alerting in "Observability and operational signals," whenever it has to *insert* a
`licensing.deployment_state` row where none existed at boot — a genuine first-ever boot and a
wiped table are indistinguishable to the app in the moment, but the former should be rare in a
fleet's aggregate log volume while the latter, repeated on one deployment, is the detectable
pattern. As with clock rollback, the real backstop for an operator willing to combine DB access
with repeated deletion is the license/EULA's audit-rights terms (`spec-self-hosted.md`), not a
technical guarantee this spec can make.

**"Disabled" gates this product's query surface, not data flow in general — stated explicitly so
it isn't mistaken for a broader guarantee.** Keeping ingestion and connectors running through
every license state (above) is deliberate, but it means a customer who configures a connector —
including `connectors/webhook`'s generic push receiver — to mirror ingested content to
infrastructure they control retains a read channel that never touches the licensed
`mcp-server`/`wiki` surface at all. Gating ingestion/connector *configuration* on license state
would directly contradict the reason ingestion is exempted (never let licensing cause data loss or
a coverage gap) and connector configuration is `spec-connectors.md`'s concern, not this module's —
so this is accepted, not fixed, and recorded here so it isn't mistaken for an oversight.

**Note (2026-09-08, `plan-knowhow-conversion-phase-0-1.md`): no "audit logging" capability exists
anywhere in this codebase today.** Verified by a repo-wide search for `audit`/`AuditLog`/
`audit-trail`/`activity-log` across `packages/` — the only hits are this module's own internal
tamper-detection auditing (the integrity-tag and clock-rollback mechanics above) and
`reconciliation/`'s unrelated `fact_conflicts` table, neither of which is a customer-facing
audit-logging feature. Tier 2 enforcement in this round (see "Required amendments to other specs"
below) covers only the usage/cost dashboard (`spec-llm-usage-dashboard.md`'s four routes) — it is
not a general-purpose "gate anything that looks Tier 2" mechanism. A future audit-logging feature
must be gated the same way this round gates the usage/cost dashboard: at its own routes, with its
own `LicenseStatusProvider.getStatus` call designed in from day one, never retrofitted onto a
whole-product gate the way `mcp-server/`/`wiki/` were gated before this revision.

### 4. New module — DECIDED: `licensing/`, one module, two pluggable entitlement sources

A shared module positioned beside `tenancy/`/`identity/` in `spec-modules.md`'s module list.
**One `LicenseStatusProvider` port, one `LicenseStatus`/`NotValidReason` state machine, one
30-day-warning-then-disable policy (Decision 3) — reused unmodified by both hosting models.**
What differs between self-hosted and our own shared SaaS hosting is only *where the underlying
entitlement comes from*, captured as a second, driven port with two implementations — the exact
shape `identity/`'s pluggable `IdentityResolver` credential adapters (API-key vs. wiki-ingress)
and `llm-provider/`'s per-environment `ChatModel` adapters (lm-studio/bedrock/vertex) already
establish in this codebase: one stable contract, swappable implementation, selected once at the
composition root.

```typescript
interface LicenseSource {
  resolve(tenantId: string): Promise<RawEntitlement>
}

interface RawEntitlement {
  notValidSince: Date | null
  notValidReason: NotValidReason | null
}
```

- **`SelfHostedTokenSource`** (`LICENSING_MODE=self_hosted`) — Decisions 1–2's mechanism,
  unchanged: the offline signed JWT plus weekly phone-home. Deployment-wide — `tenantId` is
  accepted for interface uniformity but ignored; every tenant hosted by this deployment shares
  the one entitlement. Depends on nothing (a true leaf, exactly as originally designed).
- **`ManagedTenantSource`** (`LICENSING_MODE=managed`) — used only by our own shared,
  multi-tenant SaaS hosting. Reads a **tenant-scoped** row (`licensing.tenant_state`,
  `tenant_id` + `FORCE ROW LEVEL SECURITY` per `spec-tenancy.md` decision 1, but **pinned to
  the default pool, never `db_target`-routed** — the same placement `identity/`'s credential
  store and `accounts/`'s schema use, because entitlement is control-plane state checked at the
  request edge *before* any routed query work begins, and pinning both sides is what keeps the
  FK to `tenancy.tenant` valid where `spec-tenancy.md` forbids FKs on routable tables) written
  by our billing/control-plane process **or** by `accounts/`'s `RegisterAccount` (Decision 5) —
  no signed token or phone-home involved, since there is no untrusted customer boundary to
  verify across on our own infrastructure. Depends on nothing — like `SelfHostedTokenSource`,
  a true leaf; it never consumes `TenantResolver`.

  **No row for a given `tenantId` resolves to `valid`, not to a not-valid reason.** This is the
  deliberate asymmetry with `SelfHostedTokenSource`, where absence means `not_installed` and
  starts the warning clock immediately: a self-hosted deployment installing zero token is
  suspicious (nobody else provisions that instance), but — absent Decision 5's trial grant ever
  having run — a `tenancy.tenant` row with no `licensing.tenant_state` row is simply "no
  restriction recorded yet." A row only ever gets written by an explicit
  `TenantEntitlementWriter` call (Decision 5); until one exists, the tenant is unrestricted.
  This mirrors `spec-identity.md`'s own honestly-stated asymmetry (`accessLevel` owned by
  `identity/` for API keys, supplied by the transport for wiki) rather than forcing a false
  symmetry with the self-hosted case.

**A missing tenant-context session variable is now a hard error, not a silent "no rows" that
this decision's own "no row = valid" default would then interpret as unrestricted.**
`spec-tenancy.md`'s `FORCE ROW LEVEL SECURITY` is designed so a missing `SET LOCAL app.tenant_id`
fails closed for data confidentiality — it returns zero rows rather than another tenant's. But the
"no row = valid" default immediately above means that same zero-row result, read by
`PostgresTenantLicenseStore`, was previously indistinguishable from "this tenant genuinely has no
entitlement restriction" — turning a tenancy-layer confidentiality safeguard into a licensing-layer
fail-*open* bypass whenever tenant context is missing (a connection-pool session-variable leak, a
missed `SET LOCAL`, non-transactional session reuse under a pooler — a known class of Postgres
pooling bug, not a hypothetical one). `PostgresTenantLicenseStore.read(tenantId)` now asserts
`current_setting('app.tenant_id', true) = tenantId` itself before treating an empty result as "no
row exists" — if the session variable is unset or mismatched, it throws rather than returning
`null`, and `ManagedTenantSource` propagates that as a hard failure up through
`LicenseStatusProvider.getStatus` rather than resolving to `valid`. Callers (`mcp-server/`,
`wiki/adapters/http`) already handle port-call failures explicitly per architecture rule 12; this
is one new instance of that existing discipline, not a new port-failure contract. A dedicated
integration test (Testing implications) asserts a missing `SET LOCAL` throws from
`PostgresTenantLicenseStore`, not just that it returns zero rows.

**2026-08-04 (delivery-plan review) — an ordinary Postgres outage is not the same failure as the
RLS-mismatch case above, and now has its own defined, bounded answer.** The hard-error rule just
above exists for a specific, narrow failure: tenant context itself is missing or wrong, a
configuration bug this module must never paper over. It says nothing about a plain connectivity
failure — a timeout, a dropped connection, a genuine Postgres outage — which is a different
failure with a different correct answer, and was previously undefined here: `ManagedTenantSource`
could propagate it as an uncaught rejection, meaning the query-time gate's fail-open-or-closed
behavior during a real outage was unspecified for every managed tenant, not just the one that
happened to trigger it. This is now fixed the same way Decision 2 already treats phone-home
unreachability — **a connectivity failure never counts as invalidity** — extended to this
adapter's own read path: `ManagedTenantSource` caches the last successfully-read
`RawEntitlement` per tenant (the same cache `LICENSING_STATUS_CACHE_TTL_MS` already describes,
Ports), and on any read failure that is *not* the RLS-mismatch hard error, serves that cached
value instead of propagating the failure, bounded by a new `LICENSING_STATUS_STALE_ON_ERROR_MS`
(default: same order of magnitude as Decision 2's phone-home interval, i.e. days, not weeks — a
constant fixed at the composition root like every other timing constant in this module, per
Composition root wiring). Once a tenant's cached value is older than that bound with no
successful refresh, `resolve` rethrows rather than serving indefinitely-stale data — at which
point it is handled by the *same* mechanism as the RLS-mismatch case: the caller (`mcp-server/`,
`wiki/adapters/http`) already has to handle a `getStatus` failure explicitly (architecture rule
12), and both amendments' fourth branch treats an unresolvable status as a temporary refusal
(the same posture as `disabled`, logged distinctly so it's greppable apart from an ordinary
license lapse), never a silent `valid`. No new `LicenseStatus` state or `NotValidReason` value is
introduced — this is entirely a resilience property of `ManagedTenantSource`'s own read path, not
a change to the state machine Decision 3 already fixes. Applied following the same review path as
this document's other 2026-08-04 amendments, since it changes a customer-observable failure mode
during an outage.

**Every `tenancy.tenant` row must be paired with an entitlement decision, and the absence of one
is now a monitored condition, not a silent permanent grant.** `RegisterAccount` is the only v1
caller that creates a `tenancy.tenant` row (Decision 5), so this is currently theoretical — but
the "no row = valid" default means *any* future tenant-creation path that doesn't also call
`TenantEntitlementWriter` produces a permanently unrestricted tenant with no signal to anyone.
This is now an explicit rule, not an implicit consequence of the schema: **every code path that
inserts into `tenancy.tenant` must, in the same use case, call `TenantEntitlementWriter`**
(`grantTrial` for a real signup, or an equivalent explicit decision for an internal/ops-created
tenant) — architecture rule 9 (no cross-module transactions) means this is two calls, not one
transaction, so it's enforced by review/convention plus the following backstop, not by the
database. A new metric, `licensing_tenant_state_missing_total` (labeled by tenant-age bucket), is
emitted by a lightweight periodic reconciliation query comparing `tenancy.tenant` against
`licensing.tenant_state`, and a `tenancy.tenant` row older than one hour with no matching
`licensing.tenant_state` row is a third alertable condition (see "Observability and operational
signals").

**`LICENSING_MODE` is a build-time constant for self-hosted images, not a customer-facing
environment variable — closing the gap the rest of this decision would otherwise leave open.**
Every other self-hosted-sensitive constant in this spec (the public key set, Decision 1; the
phone-home endpoint, Decision 2) is explicitly baked into the image and never read from an env
var, precisely because a customer-configurable value defeats the mechanism it's supposed to gate.
`LICENSING_MODE` was originally specified as an ordinary `LICENSING_*` env var alongside
`LICENSING_LICENSE_TOKEN` — which, since `spec-self-hosted.md` shipped one bundled image
containing both `LicenseSource` implementations, would let a self-hosted operator set
`LICENSING_MODE=managed` and land on `ManagedTenantSource`'s "no row = valid" default (above) with
zero further effort: no forged token, no DB access, no timing. This is now corrected: self-hosted
images are a **distinct build variant** (an amendment to `spec-self-hosted.md`'s Decision 1 — see
"Required amendments" below) that compiles in only `SelfHostedTokenSource` and hardcodes
`LICENSING_MODE='self_hosted'` at the same composition-root constructor-injection seam as the key
set — `ManagedTenantSource`, `PostgresTenantLicenseStore`, and the `licensing.tenant_state` schema
are absent from that build entirely, not merely unreachable by config. The managed-mode build (the
vendor's own SaaS deployment, never distributed to customers) is the only place `LICENSING_MODE`
remains an ordinary composition-root env var, because that deployment's composition root is not
customer-reachable.

`LICENSING_MODE` is a single composition-root choice per deployment (never both at once),
exactly the same shape as `LLM_PROVIDER`'s per-environment selection. In either mode
`licensing/` depends on no other module: both of its tables live on the default pool (see
Schema), so not even managed mode consumes `TenantResolver` — the whole module is a true leaf.

```
licensing/
  domain/       License, RawEntitlement, LicenseStatus, NotValidReason value objects;
                LicenseStatusProvider (driving port — mcp-server/, wiki/adapters/http, and
                accounts/ (Decision 5) call this, the first two per query-time request with
                the resolved tenantId, accounts/ as a read-only management-plane lookup);
                LicenseSource (driven port, two implementations above); LicenseValidator,
                LicenseCheckClient, TenantLicenseStore (driven ports each LicenseSource
                composes); TenantEntitlementWriter (driving port — accounts/ and our own
                billing/control-plane process call this, Decision 5). No framework/HTTP/DB
                types (rule 4).
  app/          RefreshLicenseState — the periodic loop (self-hosted mode) plus the boot-time
                synchronous first check (Decision 2); composes whichever LicenseSource is
                wired into the one LicenseStatus state machine (Decision 3). Also owns the
                anti-tamper mechanics added 2026-08-04: advancing highest_observed_at (Decision
                1), computing/verifying state_integrity_tag on every write/read (Decision 3),
                and generating instance_id once at first boot (Decision 2). The valid/warning/
                disabled derivation itself runs on every LicenseStatusProvider read against
                the current clock (see Ports). GrantTrial/SetLapsed/
                ClearEntitlement — the three narrow use cases behind TenantEntitlementWriter
                (Decision 5) — the managed-mode billing/control-plane process and accounts/'s
                RegisterAccount both call these; neither is designed/built here beyond the
                port itself where the caller is a future billing integration (see Non-goals).
  adapters/
    jwt/        JwtLicenseValidator — Ed25519 verification via `jose` against the embedded
                public key set, keyed by keyVersion. Self-hosted mode only.
    http/       HttpLicenseCheckClient — calls the vendor's fixed (non-configurable, per
                Decision 2) licensing endpoint; verifies the response signature before trusting
                it, treating an unsigned/badly-signed response the same as any other failure
                (2026-08-04 amendment); treats any failure as 'unreachable', never as
                'revoked'. Self-hosted mode only.
    postgres/   PostgresDeploymentLicenseStore (licensing.deployment_state, self-hosted mode)
                and PostgresTenantLicenseStore (licensing.tenant_state, managed mode) — both
                owned exclusively by licensing/adapters/postgres (rule 11); no other module,
                and no caller of TenantEntitlementWriter, ever touches either table directly.
                PostgresTenantLicenseStore additionally asserts the RLS session variable
                itself before treating an empty read as "no row" (2026-08-04 amendment,
                Decision 4).
```

**Consumed identically by `mcp-server/` and `wiki/adapters/http` at the request edge**,
regardless of which mode is wired: each already resolves `principal.tenantId` via `identity/`
(`spec-identity.md`) before calling `search/app`; it now also calls
`LicenseStatusProvider.getStatus(principal.tenantId)` and applies the same
serve/warn/refuse decision (Decision 3) either way. **`accounts/` is a third consumer** (Decision
5), reading the same port for a management-plane display, never for enforcement. Neither
transport, nor `search/`, `indexing/`, `connectors/*`, or any other module needs to know or care
which `LicenseSource` is behind the port — exactly the "consumer depends on the narrow port it
actually needs" guarantee architecture rule 14 exists to give, and what keeps this one module
from ever needing a second, diverging implementation.

The background loop (`RefreshLicenseState`'s periodic run, self-hosted mode only — managed
mode has no polling, it just reads billing-/`accounts/`-written rows) is a fourth instance of
this repo's existing "no shared scheduler, each module owns its own loop" pattern
(`spec-modules.md`, "Background work") — alongside `connectors/runtime/`'s sync scheduling,
`indexing/`'s Layer 3/5 batch builds, and `reconciliation/`'s sweep.

### 5. Composing with `accounts/` — DECIDED: third consumer; grants a 14-day trial at signup; exposes a management-plane status read

Two concrete integrations, both amendments to `spec-accounts.md` (applied there directly, since
`accounts/` is accepted but not yet implemented — see that spec's own updated sections and
Decision log #16–17):

- **`RegisterAccount` grants a 14-day trial, unconditionally.** Immediately after creating the
  `accounts.user` admin row (the existing step 2 of "Registration and the two-module write"),
  `accounts/app` calls `TenantEntitlementWriter.grantTrial(tenantId, now + 14 days)` as a third
  step. This writes a **future** `notValidSince` with reason `trial_expired` (Decision 3's
  generalization) — the tenant is
  `valid` until that date, then the ordinary 30-day warning clock starts automatically with no
  further write required, unless a billing process calls `clear` (paid) or `setLapsed` (payment
  failed) before then. `accounts/` calls this **unconditionally, regardless of
  `LICENSING_MODE`** — in self-hosted mode the write lands in a `licensing.tenant_state` table
  `SelfHostedTokenSource` never reads, so it has no effect; `accounts/` never needs to know
  which `LicenseSource` is active, preserving the same "consumer doesn't know which source is
  behind the port" property Decision 4 already establishes for `mcp-server/`/`wiki/`.
  **Idempotent-safe to retry (architecture rule 12):** `grantTrial` is only reachable once
  `RegisterAccount`'s own step 2 has succeeded, which — per that spec's `AlreadyRegistered`
  guard — happens at most once per tenant. Concretely, `grantTrial` writes via
  `INSERT INTO licensing.tenant_state (...) ON CONFLICT (tenant_id) DO NOTHING` — it only ever
  writes when no row exists yet for that `tenantId`. A retried call after a crash is therefore a
  true no-op if the first attempt already landed (never a second, later, or shorter trial
  window), and writes exactly once if it didn't — idempotency by construction, not by convention,
  and precise enough to assert directly in a test (see "Behavioral acceptance criteria"). If a
  crash
  occurs *between* step 2 and this step such that the grant never lands at all, the tenant is
  left unrestricted (Decision 4's "no row = valid" default) rather than mis-licensed — an
  accepted, honestly-documented edge case (a rare crash yields a longer-than-14-day effective
  trial, never a shorter one or a broken signup), consistent with this system's other
  fail-open-not-closed choices (Decision 2's phone-home unreachability) rather than building
  saga/compensation machinery for it. This crash window is now covered by the reconciliation
  metric/alert introduced under Decision 4's orphaned-tenant handling (2026-08-04 amendment) — a
  tenant stuck between step 2 and this step for more than an hour surfaces automatically, rather
  than being discoverable only by an attacker deliberately trying to trigger it.
- **A new management-plane read**, `GetLicenseStatus(tenantId)` in `accounts/app` — a thin
  wrapper matching the existing `IssueApiKey`/`ListApiKeys`/`RevokeApiKey` shape ("authorize,
  then call straight through to the corresponding port"): checks a new CASL rule,
  `can('read', 'TenantSettings')` (granted to **both** `admin` and `member` — informational, not
  a mutation, and comparably low-sensitivity to the existing unconditional `can('read',
  'Member')` grant, unlike `manage TenantSettings` which stays admin-only), then calls
  `LicenseStatusProvider.getStatus(tenantId)` directly and returns the result. No new schema, no
  new repository — `accounts/` never touches `licensing.tenant_state` itself (rule 11).

`TenantEntitlementWriter` (introduced narrowly in Decision 4) is refined here into three methods
rather than one generic status setter, matching this repo's established "several narrow
methods, not one god-call" convention (`spec-search.md`'s `IndexQuery`, architecture rule 14):

```typescript
interface TenantEntitlementWriter {
  grantTrial(tenantId: string, expiresAt: Date): Promise<void>   // schedules a future notValidSince
                                                                  // with reason 'trial_expired'
  setLapsed(tenantId: string, reason: 'subscription_lapsed' | 'suspended', asOf: Date): Promise<void>
  clear(tenantId: string): Promise<void>                          // renewed/paid — valid again, indefinitely
}
```

`grantTrial` is called by `accounts/`'s `RegisterAccount` (this decision) and, in principle, a
future billing tool granting a manual trial extension; `setLapsed`/`clear` are called only by
the (out-of-scope, see Non-goals) billing/control-plane integration — no v1 caller for those two
exists yet, mirroring how `identity/`'s `ApiKeyIssuer` shipped before `accounts/` became its
first real caller.

## Delivery phases

Decisions 1–5 above are the full v1 scope (all "DECIDED"), but not all pieces are equally safe
to defer or equally coupled to work outside this spec. This section orders them so a planning
agent does not have to guess sequencing, priority, or risk — a gap identified in PRD review.

**Phase 0 — MVP / walking skeleton (must, no external dependency).** `licensing/domain` +
`licensing/app` (the one `LicenseStatus` state machine, Decision 3) + `SelfHostedTokenSource`
(`jwt/` + `http/` adapters, Decisions 1–2) + `PostgresDeploymentLicenseStore`. A true leaf with
zero dependency on any other module (Decision 4), independently deployable and testable
end-to-end — a self-hosted deployment can boot, verify a token, and reach `disabled` after 30
days — without anything else in this spec existing yet. Ships first because it proves the state
machine and de-risks the hardest part (offline verification) before anything else builds on it.
**Acceptance:** the E2E smoke test (Testing implications — an expired token reaching `disabled`
through public entry points) and the unit-level property tests for Decisions 1–3 pass.

**Phase 1 — Query-edge enforcement (must, depends on Phase 0 only).** Wire
`LicenseStatusProvider` into `mcp-server/` and `wiki/adapters/http` (the "Required amendments" to
`spec-mcp-server.md` and `spec-wiki.md`). Depends on Phase 0 existing (the port must exist before
consumers can call it) but not on Phase 2 — self-hosted enforcement is fully functional and
independently shippable at this point. **Acceptance:** an `mcp-server` tool call against a
`disabled` self-hosted deployment returns `LICENSE_INVALID`; a `wiki/` request returns the
refusal page; both continue serving normally during `warning`.

**Phase 2 — Managed mode (must, buildable in parallel with Phase 1, but not "done" until
Phase 3).** `ManagedTenantSource` + `PostgresTenantLicenseStore` + the `licensing.tenant_state`
schema. Independently buildable alongside Phase 1 (both `LicenseSource` implementations are
selected exclusively by `LICENSING_MODE` and never co-deployed, Decision 4) — **but has no real
caller until `accounts/` (Decision 5) exists**, since nothing else in this spec's dependency list
writes to `licensing.tenant_state` in v1. **Risk:** `spec-accounts.md` is itself "accepted, not
yet implemented" (see this document's own opening cross-reference) — Phase 2 can be built and
unit-tested against a faked `TenantEntitlementWriter` caller ahead of `accounts/`, but its
end-to-end behavior (Decision 5's `grantTrial`-at-signup scenario) can't be verified until
`RegisterAccount` ships. Do not block Phase 0/1 on `accounts/`'s timeline; do treat Phase 2's
end-to-end acceptance as gated on it. **Acceptance:** `ManagedTenantSource` unit tests pass
against a faked `TenantLicenseStore`, and the RLS integration test (Testing implications) passes;
end-to-end acceptance is deferred to Phase 3.

**Phase 3 — `accounts/` integration (must, depends on Phase 2 and on `spec-accounts.md` being
implemented).** `RegisterAccount`'s `grantTrial` call and the `GetLicenseStatus` management-plane
read (Decision 5). Cannot land before `accounts/`'s own `RegisterAccount` use case exists to call
it from. **Acceptance:** `spec-accounts.md`'s registration→management E2E test exercises
`grantTrial` as part of `RegisterAccount`, and `GetLicenseStatus` returns the correct status for
both `admin` and `member` callers.

**Phase 4 — Admin UI surface (should, depends on Phase 3).** A `GetLicenseStatus`-consuming
screen in `packages/admin` (see "UX requirements" below). Not required for Phase 0–3's
enforcement guarantees to hold — a "should," not a "must," since `accounts/adapters/http`'s
response is consumable by any future admin client without blocking enforcement; this is also
where the admin-panel functionality gap noted in prior review gets closed. **Acceptance:** the
admin panel's license-status screen renders `valid`/`warning`/`disabled`, including loading and
error states, and meets the a11y/responsive bar in "UX requirements."

**Not phased — ops/out-of-scope work.** License issuance tooling, key rotation runbooks, and the
billing/control-plane integration calling `setLapsed`/`clear` remain Non-goals regardless of
phase; they are prerequisites for Phase 2/3 to matter commercially, not for them to be buildable
or testable.

**Residual-risk callout.** The phone-home endpoint's bypassability ("a determined actor can still
patch a baked-in URL out of a JS bundle," Decision 2) is an accepted residual risk, not a blocker
for any phase above — the token's own bounded `notAfter` already caps the worst case. No phase is
gated on hardening it further; a future phase could add tamper-evidence (e.g. code-signing the
check) if this risk is later judged unacceptable, but that is out of scope for v1.

## Observability and operational signals

Decisions 1–5 define correctness; this section defines how the team detects trouble in
production without a customer filing a ticket first — a gap identified in PRD review. Required
for each phase's own acceptance above, not deferred to a future spec.

- **State-transition logging.** Every `notValidSince`/`notValidReason` write, from either
  `LicenseSource`, logs a structured event: the relevant `tenantId` (managed) or deployment
  identity (self-hosted), plus previous/new `NotValidReason` and the derived
  `LicenseStatus.state`. `RefreshLicenseState` and the three `TenantEntitlementWriter` methods
  (`grantTrial`, `setLapsed`, `clear`, Decision 4/5) are the only write paths, so this is one
  logging call added at each — no new port. **2026-08-04 amendment:** two more events are logged
  at `error` severity from the same write paths — `RefreshLicenseState` inserting a
  `licensing.deployment_state` row where none existed at boot (the detectable trace of the
  row-deletion residual risk, Decision 3), and a `state_integrity_tag` mismatch on read (the
  detectable trace of direct-row-tampering, Decision 3).
- **Metrics.** Two counters emitted from the same write paths: transitions into each
  `LicenseStatus.state` (labeled by state and reason), and phone-home results (labeled
  `active`/`revoked`/`unreachable`) so repeated `unreachable` results are visible as a trend —
  Decision 2's fail-open behavior means this is the only production signal that phone-home is
  silently failing. A phone-home response that fails signature verification (2026-08-04
  amendment, Decision 2) is folded into the `unreachable` label functionally, but logs a distinct
  message so a MITM/forgery attempt is greppable separately from ordinary connectivity loss. A
  third counter, `licensing_tenant_state_missing_total` (labeled by tenant-age bucket,
  2026-08-04 amendment, Decision 4), is emitted by a periodic reconciliation query comparing
  `tenancy.tenant` against `licensing.tenant_state`.
- **Alerting.** Three alertable conditions, left to the operating team's existing alerting stack
  (no new alerting infrastructure is designed here, consistent with this spec's leaf-module
  scope): (1) a deployment/tenant entering `disabled` — a hard "we stopped serving someone"
  signal; (2) `N` consecutive `unreachable` phone-home results (default `N=3`, roughly 3 weeks)
  as an early warning ahead of a real revocation otherwise going unnoticed until a customer
  reports `disabled`; (3) *(2026-08-04 amendment)* a `tenancy.tenant` row older than one hour
  with no matching `licensing.tenant_state` row — catches both a missed `TenantEntitlementWriter`
  call on a new tenant-creation path and `RegisterAccount`'s accepted step-2/step-3 crash window
  (Decision 4, Decision 5) automatically, rather than leaving either discoverable only by an
  attacker deliberately trying to trigger it.
- Scoped to Phase 0/1 (self-hosted signals) and Phase 2/3 (managed signals) respectively; the new
  orphaned-tenant condition is Phase 2/3-scoped like the rest of managed mode's signals.

## UX requirements

The three user-facing surfaces this spec introduces — the wiki warning banner, the wiki refusal
page, and the admin `GetLicenseStatus` display — were previously specified only by *when they
appear*, not by their actual UX. This section fixes that without dictating visual design:
concrete, checkable requirements, not widget choices — the same altitude this repo's specs hold
for behavior elsewhere (see, e.g., Decision 3's banner requirement, which names content and
placement but not markup).

- **Design system reuse.** All three surfaces are built from this project's existing SynthesisUI
  `packages/ui` component set (`ds-alert` for the warning banner and any admin-panel status
  display, `ds-empty-state` for the wiki refusal page), per this repo's own design-system
  convention — no new one-off UI pattern is introduced for licensing.
- **States.** The admin `GetLicenseStatus` display (Phase 4) has an explicit loading state
  (`ds-skeleton` while the request is in flight), an error state (`ds-alert tone="danger"` if the
  read fails — network error, 500, expired session — with a retry action, consistent with
  `packages/admin`'s existing screens surfacing fetch failures rather than failing silently), and
  a success state for each of `valid`/`warning`/`disabled`. There is no "empty" state distinct
  from `valid` (Decision 4: no row simply means `valid`).
- **Content and remediation path.** The warning banner and refusal page each name the reason and
  disable date (Decision 3) **and** a next step: for self-hosted reasons (`expired`,
  `not_installed`), point at how to install/renew a token (documentation, not a purchase flow —
  that stays out of scope per Non-goals); for managed-mode reasons (`subscription_lapsed`,
  `suspended`, `trial_expired`), point at the tenant's billing/account management surface. Exact
  copy is an engineering/design call — this fixes only that a remediation pointer must exist, not
  its wording.
- **Accessibility.** The banner and refusal page meet this project's baseline (WCAG 2.1 AA,
  inherited from `packages/ui`'s existing `ds-alert`/`ds-empty-state` components rather than
  requiring new a11y work): keyboard-reachable remediation links, a semantic landmark for the
  banner (e.g. `role="status"` or equivalent, so it doesn't require a full-page screen-reader
  re-read), and the `warning`-vs-`disabled` distinction encoded by more than color alone.
- **Responsive.** Both surfaces render correctly at the breakpoints `wiki/`'s existing pages and
  `packages/admin`'s existing screens already support — inheritance from existing surfaces, not
  new design work.
- **Performance as UX.** The banner must not block or visibly delay wiki page render — it is
  populated from the same request-edge `LicenseStatusProvider.getStatus` call already on the
  request path (the "Required amendments" to `spec-wiki.md`), never a separate client-side fetch.

## Schema

Two tables, reflecting the two genuinely different entitlement shapes Decision 4 introduces —
one deployment-wide (self-hosted), one per-tenant (managed) — both owned exclusively by
`licensing/adapters/postgres` (rule 11):

```sql
CREATE SCHEMA IF NOT EXISTS licensing;

-- Self-hosted mode only. Singleton row: one deployment-wide entitlement, not tenant-scoped,
-- no RLS — same reasoning as tenancy.tenant and identity's credential store (this isn't
-- tenant data; it's deployment-wide state, restricted at the application layer, always the
-- default pool).
CREATE TABLE licensing.deployment_state (
  id                      BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),  -- enforces exactly one row
  license_token           TEXT,        -- the raw installed JWT, NULL if none installed
  license_id              TEXT,        -- decoded claim, once verified — display/debugging only
  instance_id             UUID NOT NULL,  -- generated once at first boot; sent with every
                                           -- phone-home check (Decision 2, 2026-08-04 amendment)
  not_valid_since          TIMESTAMPTZ, -- NULL while valid; may be future (unused in this mode)
                                        -- or past/present; never cleared by a restart (Decision 3)
  not_valid_reason         TEXT CHECK (not_valid_reason IN
                              ('not_installed', 'invalid_signature', 'expired', 'revoked')),
  highest_observed_at      TIMESTAMPTZ NOT NULL, -- monotonic watermark; effective "now" for
                                        -- Decisions 1/3 is max(system clock, this) — anti-
                                        -- rollback (Decision 1, 2026-08-04 amendment)
  state_integrity_tag      TEXT NOT NULL, -- HMAC over (license_id, not_valid_since,
                                        -- not_valid_reason), keyed by a build-time secret never
                                        -- stored in this row — tamper detection (Decision 3,
                                        -- 2026-08-04 amendment)
  last_phone_home_at       TIMESTAMPTZ,
  last_phone_home_result   TEXT CHECK (last_phone_home_result IN ('active', 'revoked', 'unreachable')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Read in managed mode only; written in EITHER mode (TenantEntitlementWriter is wired
-- regardless of LICENSING_MODE — Decision 5; self-hosted's LicenseSource simply never reads
-- it). Tenant-scoped with tenant_id + FORCE ROW LEVEL SECURITY per spec-tenancy.md
-- decision 1, but pinned to the default pool, never db_target-routed — the same placement as
-- identity's credential store and the accounts schema. Written only via
-- TenantEntitlementWriter (accounts/'s RegisterAccount, Decision 5, or our
-- billing/control-plane process — never directly); read per request by ManagedTenantSource
-- behind a short in-memory cache (see Ports).
CREATE TABLE licensing.tenant_state (
  tenant_id               UUID PRIMARY KEY REFERENCES tenancy.tenant(id),
                                        -- FK valid: both sides pinned to the default pool
                                        -- (same justification as identity.api_key's FK)
  not_valid_since          TIMESTAMPTZ, -- NULL while valid; may be FUTURE (a scheduled trial
                                        -- expiry, Decision 5) or past/present (an already-lost
                                        -- entitlement); same restart-proof rule (Decision 3)
  not_valid_reason         TEXT CHECK (not_valid_reason IN
                              ('subscription_lapsed', 'suspended', 'trial_expired')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE licensing.tenant_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE licensing.tenant_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON licensing.tenant_state
  USING (tenant_id = current_setting('app.tenant_id')::uuid);
```

`licensing.deployment_state` is chosen over a local state file on disk for the same reason as
before: self-hosted deployments already require Postgres for everything else, so there is no
marginal deployment cost, and it gives the restart-proof persistence Decision 3 needs for free.
`licensing.tenant_state` keeps the standard RLS mechanics (`FORCE ROW LEVEL SECURITY`,
`SET LOCAL app.tenant_id`) but takes the `identity/`/`accounts/` *placement*, not the
`indexing/`/`wiki/` one: pinned to the default pool, never `db_target`-routed. Entitlement is
checked at the request edge before any routed connection is opened, and `spec-tenancy.md` rules
out FKs on routable tables — pinning is what keeps `REFERENCES tenancy.tenant(id)` valid, and
what lets the trial-grant write (Decision 5) work identically in both modes with no
`TenantResolver` in the module at all.

**2026-08-04 amendment:** `PostgresTenantLicenseStore.read(tenantId)` additionally asserts
`current_setting('app.tenant_id', true) = tenantId` before treating an empty result as "no row" —
see Decision 4's "missing tenant-context session variable is now a hard error" paragraph. This
doesn't change the DDL above; it changes what the adapter does with a query that returns zero
rows, closing the interaction between `spec-tenancy.md`'s RLS fail-closed guarantee and this
module's own "no row = valid" default.

## Ports (owned by `licensing/domain`)

```typescript
interface LicenseStatusProvider {
  getStatus(tenantId: string): Promise<LicenseStatus>
}
```

`getStatus` is async, and Decision 3's valid/warning/disabled derivation runs **at call time
against the current clock** — never only when state was last refreshed — so the
`warning → disabled` flip lands on the right day even if nothing has been re-fetched since.
What differs per mode is only where the underlying `RawEntitlement` comes from:

- **Self-hosted:** served from the in-memory result of `RefreshLicenseState`'s last run (the
  boot-time check plus the weekly loop) — no per-request I/O.
- **Managed:** a single primary-key read of `licensing.tenant_state` on the default pool,
  behind a per-tenant in-memory cache (`LICENSING_STATUS_CACHE_TTL_MS`, default `60000`) so the
  query edge stays cheap. The freshness contract follows from the TTL: a
  `grantTrial`/`setLapsed`/`clear` write is visible at every query edge within one TTL. On a read
  failure that isn't the RLS-mismatch hard error, this cache also absorbs a Postgres outage —
  see Decision 4's `LICENSING_STATUS_STALE_ON_ERROR_MS` amendment.

`tenantId` is required, never null — every caller (`mcp-server/`, `wiki/adapters/http`,
`accounts/`) checks *after* tenant resolution, so it always has one. `SelfHostedTokenSource`
ignores the argument (Decision 4's interface uniformity, held to by a dedicated property test —
see Testing implications).

```typescript
// Driven port, two implementations (Decision 4) — see LicenseSource/RawEntitlement above.

// Composed by SelfHostedTokenSource only.
interface LicenseValidator {
  // Amended (2026-09-08, Decision 1): checked in this order — signature, then notBefore/notAfter,
  // then products. A token that is unsigned/wrong-signature or expired never reaches the products
  // check at all. Only once both of those pass is products consulted: absent, malformed, or
  // missing "knowhow" also yields 'invalid_signature' (not a new reason) — the caller can't tell
  // "bad signature" apart from "valid signature, wrong product" from the response alone.
  verify(token: string, now: Date):
    | { ok: true; license: License }
    | { ok: false; reason: 'invalid_signature' | 'expired' }
}

interface LicenseCheckClient {
  // instanceId: a random UUID generated once at first boot and persisted (Schema) — lets the
  // vendor's issuance/ops process detect one licenseId checking in from many instanceIds
  // (2026-08-04 amendment; see Decision 2). The response contract is unchanged: licensing/
  // still only ever sees active/revoked/unreachable, never anything instanceId-specific.
  check(licenseId: string, instanceId: string): Promise<
    | { result: 'active' | 'revoked' }
    | { result: 'unreachable' }
  >
}

interface DeploymentLicenseStore {   // self-hosted mode
  read(): Promise<PersistedDeploymentState>
  write(state: PersistedDeploymentState): Promise<void>
}

// Composed by ManagedTenantSource only.
interface TenantLicenseStore {
  read(tenantId: string): Promise<PersistedTenantState | null>
  write(tenantId: string, state: PersistedTenantState): Promise<void>
}

// The persisted shapes mirror their tables column-for-column (see Schema) — plain DTOs,
// per architecture rule 10.
interface PersistedDeploymentState {
  licenseToken: string | null
  licenseId: string | null
  notValidSince: Date | null
  notValidReason: 'not_installed' | 'invalid_signature' | 'expired' | 'revoked' | null
  lastPhoneHomeAt: Date | null
  lastPhoneHomeResult: 'active' | 'revoked' | 'unreachable' | null
  // 2026-08-04 amendments (Decisions 1 and 3):
  instanceId: string                 // generated once at first boot, stable thereafter
  highestObservedAt: Date            // monotonic watermark bounding effective `now`
  stateIntegrityTag: string          // HMAC over (licenseId, notValidSince, notValidReason),
                                      // keyed by a build-time secret never stored in this row
}

interface PersistedTenantState {
  notValidSince: Date | null
  notValidReason: 'subscription_lapsed' | 'suspended' | 'trial_expired' | null
}

// The managed-mode write surface (Decision 5) — accounts/'s RegisterAccount is the first
// real caller (grantTrial); the billing/control-plane caller of setLapsed/clear is out of
// scope (Non-goals), this is only the port it would call.
// SECURITY (2026-08-04): never expose this port on any HTTP route reachable by an authenticated
// end user — its only legitimate callers are RegisterAccount (in-process) and the
// billing/control-plane integration (network-authenticated, not an end-user session). A
// caller-controlled expiresAt/asOf on this port would be a direct privilege escalation.
interface TenantEntitlementWriter {
  grantTrial(tenantId: string, expiresAt: Date): Promise<void>
  setLapsed(tenantId: string, reason: 'subscription_lapsed' | 'suspended', asOf: Date): Promise<void>
  clear(tenantId: string): Promise<void>
}
```

Plain DTOs only cross these ports, per architecture rule 10 — no live connection, no raw HTTP
response object.

## Composition root wiring

Per architecture rules 5 and 13, under `licensing/`'s own `LICENSING_*` namespace:

- **`LICENSING_MODE`** (`'self_hosted' | 'managed'`) — the one switch selecting which
  `LicenseSource` implementation is wired; never both in the same deployment.
- **Self-hosted mode:** the embedded public key set, the fixed phone-home endpoint, the
  phone-home **response** verification key (2026-08-04 amendment, Decision 2), and the
  `state_integrity_tag` HMAC secret (2026-08-04 amendment, Decision 3) — all build-time
  constants passed to the `jwt/`/`http/`/`postgres/` adapters here by constructor injection,
  never env vars or mounts; `LICENSING_LICENSE_TOKEN` / `LICENSING_LICENSE_FILE_PATH` (file path
  wins if both set); `LICENSING_PHONE_HOME_INTERVAL_MS` (default `604800000`, i.e. 7 days).
  **`LICENSING_MODE` is also now a build-time constant here, hardcoded to `'self_hosted'`, not
  an env var** (2026-08-04 amendment, Decision 4) — the self-hosted build variant
  (`spec-self-hosted.md` amendment) never wires `ManagedTenantSource` at all, so there is no
  runtime switch to protect in the first place.
- **Managed mode:** `LICENSING_STATUS_CACHE_TTL_MS` (default `60000`) — the per-tenant status
  cache bound (see Ports). **2026-08-04 (delivery-plan review):** `LICENSING_STATUS_STALE_ON_ERROR_MS`
  (default: the same order of magnitude as `LICENSING_PHONE_HOME_INTERVAL_MS`, i.e. days) — the
  ceiling past which `ManagedTenantSource` stops serving a stale cached value on a Postgres read
  failure and rethrows instead (Decision 4's outage-handling amendment above).
- **Either mode:** `licensing/`'s own fixed connection to the `'default'` pool (both its tables
  are pinned — there is no `TenantResolver` dependency in any mode); the
  `PostgresTenantLicenseStore`-backed `TenantEntitlementWriter`, wired to `accounts/` in **both**
  modes (Decision 5's `grantTrial` is unconditional; in managed mode our billing/control-plane
  process is its second caller — out of scope, see Non-goals, the same treatment as the
  self-hosted issuance tool); and which `LicenseStatusProvider` implementation backs
  `mcp-server/`'s, `wiki/adapters/http`'s, and `accounts/`'s consumption — the same instance for
  all three, wired once, regardless of mode.

No module constructs its own `LicenseStatusProvider`, `LicenseSource`, or
`TenantEntitlementWriter`; every consumer receives what it needs injected at this one edge —
extracting `licensing/` into its own service later, or adding a third `LicenseSource` (e.g. a
marketplace-billing integration), is a wiring change, not a rewrite of `mcp-server/`, `wiki/`,
or `accounts/`.

## Required amendments to other specs — APPLIED

Same convention as `spec-tenancy.md`/`spec-identity.md`: applied to the target documents,
recorded here as the record of what changed.

1. **`spec-modules.md`** — added `licensing/` to the module list and dependency graph: a shared
   leaf consumed by `mcp-server/`, `wiki/adapters/http`, and `accounts/` at their respective
   request/management edges, depending on nothing in either mode (both its tables are pinned to
   the default pool — no `TenantResolver` edge exists). Added both schemas to "Data ownership"
   (`licensing.deployment_state` — no RLS, default pool, self-hosted mode;
   `licensing.tenant_state` — `tenant_id` + RLS, pinned to the default pool, read in managed
   mode, written in either). Added its periodic check to "Background work" (a fourth owned
   loop, self-hosted mode only). Added its wiring, including `LICENSING_MODE`, and the new
   `accounts/ → licensing/` dependency edge, to "Composition root." See its own "Amendments
   (2026-07-27, following `spec-licensing.md`)" entry.
2. **`spec-mcp-server.md`** — added a new error code, `LICENSE_INVALID`, returned when
   `LicenseStatusProvider` reports `disabled` (no query executed), and a non-error
   `license_warning` field on tool responses for the `warning` state. See its new "Licensing"
   section and Decision log #6. **SUPERSEDED (2026-09-08, `plan-knowhow-conversion-phase-0-1.md`,
   `docs/adr/0003-open-core-licensing-and-distribution-model.md` revision):** `mcp-server/` no
   longer consumes `LicenseStatusProvider` at all — it is core product surface, never
   license-gated (ADR 0003 item 3's "gate on capabilities that correlate with company size," not
   on core product surface, and `mcp-server/`'s tools serve neither a Tier 1 nor a Tier 2
   capability). `LICENSE_INVALID` and `license_warning` are removed from that spec.
3. **`spec-wiki.md`** — added a persistent warning-banner requirement (rendered on every page
   during `warning`) and a static refusal page (served instead of any content during `disabled`)
   to its rendering path. See its new "Licensing" section. **SUPERSEDED (2026-09-08, same
   revision as item 2 above):** `wiki/adapters/http` no longer consumes `LicenseStatusProvider`
   either, for the identical reason — it serves no Tier 1/Tier 2 capability. The banner/refusal
   page are removed from that spec.
4. **`docs/documentation_index.md`** — added rows for this spec and `spec-self-hosted.md`,
   updated the system overview, and added a row to the subsystem summary table for each.
5. **`spec-accounts.md`** — added `licensing/` as a new dependency (`LicenseStatusProvider` read
   + `TenantEntitlementWriter.grantTrial` write); added `GetLicenseStatus`, a new read-only
   management-plane use case; added `can('read', 'TenantSettings')` to the CASL ability rules
   (both roles); added a third step to "Registration and the two-module write" granting a
   14-day trial. See that spec's own updated sections and Decision log #16–17.
6. **`spec-self-hosted.md`** *(2026-08-04, following this spec's own security review)* — amended
   Decision 1 to add a distinct self-hosted-only build variant that hardcodes
   `LICENSING_MODE='self_hosted'` and excludes `ManagedTenantSource`/
   `PostgresTenantLicenseStore`/the `licensing.tenant_state` schema entirely, rather than merely
   leaving them unreachable by configuration. See that spec's own updated Decision 1 and Decision
   log #2.
7. **`spec-tenancy.md`** *(2026-08-04, following a delivery-plan review of this spec)* — added a
   new, narrow, additive port, `TenantLister.listCreatedBefore(cutoff)`, sibling to
   `TenantResolver`/`TenantProvisioner`, so the reconciliation job behind
   `licensing_tenant_state_missing_total` (Decision 4) can enumerate `tenancy.tenant` rows older
   than one hour without `licensing/` depending on `tenancy/` or either module reaching into the
   other's schema (architecture rule 11). See that spec's own "A UI or API for tenant CRUD"
   Non-goal amendment and Decision log #8.
8. **`spec-llm-usage-dashboard.md`** *(2026-09-08, `plan-knowhow-conversion-phase-0-1.md`,
   following the ADR 0003 revision that superseded items 2 and 3 above)* — gains a new
   "Licensing" section: its four `GET /api/accounts/llm-usage/*` routes are the concrete
   "usage/cost governance dashboard" Tier 2 capability ADR 0003 names, and are now the *only*
   code path this spec's gate covers. See that spec's own new "Licensing" section.

## Behavioral acceptance criteria

User-observable scenarios mapped to the Decisions/Phases above, added per PRD review — "Testing
implications" below is a strong pyramid-level test-case list but isn't a substitute for
scenarios a plan can act on directly. Each names its Delivery phase and roughly where it sits on
the pyramid (`docs/rules/rule-testing.md`); "Testing implications" is where the test-case detail
lives.

1. **Self-hosted license verifies offline and blocks nothing while valid.** *(Phase 0, e2e)*
   Given a self-hosted deployment boots with a token whose `notAfter` is in the future, when any
   query-time or ingestion request is made, then it succeeds normally and no network call to the
   vendor is required for the request to succeed.
2. **Expired token degrades to warning, not disabled, for 30 days.** *(Phase 0, unit for the
   state machine, plus one e2e smoke test)* Given a token whose `notAfter` was 10 days ago, when
   a wiki page is requested, then the page renders normally with a banner naming `expired` and
   the date it will become `disabled`.
3. **Long-expired token is disabled immediately, not after a fresh 30-day window.** *(Phase 0,
   unit + e2e)* Given a token whose `notAfter` was 31+ days ago and the process has never run
   before, when a wiki page or `mcp-server` tool call is made, then it is refused (`disabled`) on
   the very first request — the E2E smoke test already named in "Testing implications" is what
   implements this scenario.
4. **Ingestion and connectors are never blocked, in any license state.** *(Phase 0/1, e2e)*
   Given a deployment/tenant in `disabled` state, when a connector sync or ingestion job runs,
   then it completes normally — only `mcp-server` and `wiki/adapters/http` refuse to serve.
5. **Phone-home unreachability never advances the disable clock.** *(Phase 0, unit property test,
   already named in Testing implications)* Given a valid token and a phone-home endpoint that is
   unreachable for several consecutive weekly checks, when each check runs, then `notValidSince`
   stays `NULL` and the deployment remains fully functional throughout.
6. **A new managed-mode tenant is unrestricted until a trial is granted.** *(Phase 2/3,
   integration)* Given a `tenancy.tenant` row with no `licensing.tenant_state` row, when
   `GetLicenseStatus` is read, then it returns `valid`, not `not_installed` or any other
   not-valid reason.
7. **Registration grants a 14-day trial that later lapses into the ordinary warning clock.**
   *(Phase 3, e2e — `spec-accounts.md`'s own registration→management E2E, extended)* Given a
   brand-new tenant completes `RegisterAccount`, when 14 days pass with no billing action, then
   `GetLicenseStatus` transitions from `valid` to `warning` with reason `trial_expired`
   automatically, with no further write required.
8. **Retried trial grant never shortens or duplicates the trial.** *(Phase 3, unit, already named
   in Testing implications)* Given `RegisterAccount`'s `grantTrial` step is retried after a crash
   (the same tenant, a second call), when both calls are processed, then exactly one trial window
   is recorded via the `ON CONFLICT DO NOTHING` upsert, matching the first call's expiry.
9. **Admin sees license status, including while the read is loading or fails.** *(Phase 4,
   e2e/manual — the surface introduced by "UX requirements")* Given an admin opens the
   license-status view in `packages/admin`, when the `GetLicenseStatus` request is in flight,
   loading UI is shown; when it fails, an error state with a retry action is shown, never a blank
   or silently-stuck screen; when it succeeds, the current state and (if not `valid`) the
   remediation pointer are shown.
10. **`licensing/` can be built and deployed (Phase 0/1) before `accounts/` exists.** *(Phase 0/1
    → Phase 3 ordering, integration)* Given `spec-accounts.md` is not yet implemented, when Phase
    0/1 (self-hosted enforcement) is built and deployed, then it functions completely on its
    own — proving the "Delivery phases" ordering above is real, not aspirational.
11. **A revoked signing-key version is rejected regardless of a token's own expiry.** *(Phase 0,
    unit — the key-compromise response added under Decision 1)* Given a token signed with a
    `keyVersion` that has since been marked compromised/revoked in a new image build, when it is
    verified, then verification fails with `invalid_signature` even if
    `notBefore <= now <= notAfter` would otherwise hold.

## Testing implications (per `docs/rules/rule-testing.md`)

- **Unit (majority):** `JwtLicenseValidator`'s signature/expiry logic against fixed test key
  pairs and a fake clock (valid, expired, wrong signature, unknown `keyVersion`). The one
  `LicenseStatus` state machine (`valid → warning → disabled` and every reset path, including a
  **future** `notValidSince` staying `valid` until it arrives) tested against a fake clock and
  faked `LicenseSource` implementations — no real Postgres or network — covering both
  `SelfHostedTokenSource` (composed from faked `LicenseValidator` + `LicenseCheckClient` +
  `DeploymentLicenseStore`) and `ManagedTenantSource` (composed from a faked
  `TenantLicenseStore`), proving the *same* state-machine code path handles both. A dedicated
  property test for Decision 2's load-bearing rule: **an `'unreachable'` phone-home result never
  advances `notValidSince`** — the same kind of explicit non-obvious-invariant test this repo's
  other specs call out (e.g. `spec-identity.md`'s "caller-supplied `tenant_id` is ignored" test).
  A second property test for Decision 4: **`SelfHostedTokenSource` ignores its `tenantId`
  argument**, while `ManagedTenantSource` requires and uses it — proving the mode dispatch never
  silently cross-wires the two. A third for Decision 5: **`grantTrial` called twice in quick
  succession (simulating a retry) never shortens or duplicates the trial** — asserted via a fake
  clock, not real elapsed time. A fourth for Decision 3's dating rule: **a token whose
  `notAfter` is more than 30 days past yields `disabled` on first observation** —
  `notValidSince` equals the token's `notAfter`, never the time of observation. And for managed
  mode's cache (see Ports): a `tenant_state` change becomes visible through `getStatus` once
  `LICENSING_STATUS_CACHE_TTL_MS` elapses on the fake clock, never later. **2026-08-04
  amendments:** a fifth property test for the clock-rollback watermark (Decision 1) — effective
  `now` never decreases across a simulated system-clock rollback, on a fake clock. A sixth for
  Decision 3's integrity tag — a `state_integrity_tag` mismatch forces full re-derivation from the
  installed token rather than trusting the persisted `notValidSince`/`notValidReason`. A seventh
  for Decision 2 — an unrecognized `licenseId` maps to `revoked`, never `unreachable`, against a
  faked `LicenseCheckClient`. **2026-08-04 (delivery-plan review):** an eighth for `ManagedTenantSource`'s
  outage-handling amendment (Decision 4) — against a faked `TenantLicenseStore` and a fake clock,
  a store that starts throwing (not the RLS-mismatch case) after a successful read keeps serving
  the last good value until `LICENSING_STATUS_STALE_ON_ERROR_MS` elapses, then rethrows rather
  than continuing to serve stale data or silently resolving to `valid`.
- **Integration (few, one per adapter):** one test of `PostgresDeploymentLicenseStore` against
  real Postgres, proving the singleton-row constraint actually holds and that state survives a
  fresh connection. One test of `PostgresTenantLicenseStore` against real Postgres with RLS
  actually enabled (`FORCE ROW LEVEL SECURITY` included), proving a missing `SET LOCAL` **throws
  from the adapter (2026-08-04 amendment, Decision 4) rather than silently returning zero rows**
  — the same fail-closed correctness property `spec-tenancy.md`'s integration suite mandates for
  every tenant-owning module, now also verified not to collide with this module's own "no row =
  valid" default. *(2026-08-04 amendment)* One reconciliation-query test seeding a
  `tenancy.tenant` row with no matching `licensing.tenant_state` row and asserting it's surfaced
  by the `licensing_tenant_state_missing_total` metric past the one-hour threshold (Decision 4).
  One contract test of `HttpLicenseCheckClient` against a mocked HTTP server (never a live vendor
  endpoint) proving the request/response shape, that non-2xx/timeout map to `'unreachable'`, never
  `'revoked'`, **and — 2026-08-04 amendment — that a response with a missing or invalid signature
  is also treated as `'unreachable'`, never trusted (Decision 2)**.
- **E2E (fewest):** no new system E2E beyond `spec-accounts.md`'s own new registration→management
  E2E (which now also exercises the trial grant as part of `RegisterAccount`). One small smoke
  test exercising the `disabled` state through the public entry points only: the harness boots
  the process with a token signed by a fixture key pair whose `notAfter` is more than 30 days
  past — supplying the fixture public keys through the same composition-root constructor
  parameter production's build-time constant uses (Decision 1), and the token through the
  ordinary `LICENSING_LICENSE_TOKEN` surface. Decision 3's dating rule (an expired token's
  clock starts at its own `notAfter`, not at first observation) is what makes `disabled`
  reachable this way — no `licensing.*` row is seeded and no clock is faked inside the process,
  honoring `docs/rules/rule-testing.md`'s "E2E tests only exercise public entry points" rule.
  Assert an `mcp-server` tool call returns the new error code and a `wiki/` request returns the
  refusal page.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | How is a license verified? | Offline: a signed Ed25519 JWT checked against an embedded public key, no network required (Decision 1) |
| 2 | How is revocation caught before a token's own expiry? | A weekly, best-effort phone-home to a fixed (non-configurable) endpoint; unreachability never counts as invalid (Decision 2) |
| 3 | What happens when a license lapses? | 30 days of full-functionality warning, then query-time paths only are disabled; ingestion/connectors are never blocked; the clock survives restarts; the same field may be scheduled into the future for a trial (Decision 3) |
| 4 | Where does this live architecturally? | New module `licensing/`, consumed by `mcp-server/`/`wiki/adapters/http`/`accounts/`; a true leaf — depends on nothing in either mode, both tables pinned to the default pool (Decision 4, Schema) |
| 5 | How do self-hosted and our own managed SaaS hosting share one implementation? | One `LicenseStatusProvider` port and state machine; two pluggable `LicenseSource` adapters (`SelfHostedTokenSource`, `ManagedTenantSource`) selected by `LICENSING_MODE` — never a second module or a forked code path (Decision 4) |
| 6 | What does a newly `spec-accounts.md`-registered tenant's license status default to before any write exists? | `valid` — a missing `licensing.tenant_state` row is *not* the same as `not_installed` (Decision 4's `ManagedTenantSource` note) |
| 7 | Does `RegisterAccount` grant anything at signup? | Yes — a 14-day trial via `TenantEntitlementWriter.grantTrial`, unconditional of `LICENSING_MODE` (Decision 5) |
| 8 | Is a license/subscription status read added to the management plane? | Yes — `GetLicenseStatus` in `accounts/app`, gated by a new `can('read', 'TenantSettings')` CASL rule open to both roles (Decision 5) |
| 9 | Is `getStatus` synchronous? | No — `Promise<LicenseStatus>`, with the valid/warning/disabled derivation run at call time against the current clock. Self-hosted serves in-memory state from `RefreshLicenseState`; managed does a per-request PK read behind a `LICENSING_STATUS_CACHE_TTL_MS` (default 60s) cache, so entitlement writes are visible at the query edge within one TTL (Ports) |
| 10 | When does an expired token's not-valid clock start? | At the token's own `notAfter`, not at first observation — a long-dead token can't harvest a fresh 30-day warning window, and `disabled` stays E2E-reachable through public entry points (Decision 3) |
| 11 | Is `TenantEntitlementWriter` wired in self-hosted mode? | Yes — in either mode; `accounts/`'s unconditional `grantTrial` lands a real row in `licensing.tenant_state`, which self-hosted's `LicenseSource` simply never reads (Decision 5, Composition root wiring) |
| 12 | How is a compromised signing key handled, vs. routine rotation? | Ship a new image marking that `keyVersion` revoked; verification fails immediately regardless of `notAfter` (new subsection under Decision 1) |
| 13 | What must be observable in production? | Structured logs plus two metrics (state transitions, phone-home results) plus two alertable conditions, required per phase, not deferred ("Observability and operational signals") |
| 14 | What order do the pieces ship in? | Five delivery phases: self-hosted core (Phase 0) → query-edge enforcement (Phase 1) → managed mode (Phase 2) → `accounts/` integration (Phase 3) → admin UI (Phase 4); Phase 2 is buildable early but not "done" until `accounts/` exists ("Delivery phases") |
| 15 | What UX do the banner/refusal page/admin read need? | Reuse `packages/ui` `ds-*` components; explicit loading/error states for the admin read; WCAG 2.1 AA inherited from those components; a remediation pointer; no separate client-side fetch for the banner ("UX requirements") |
| 16 | How is `LICENSING_MODE` protected in self-hosted deployments? | Baked into a distinct self-hosted-only build variant at the same composition-root seam as the key set/endpoint — never a customer-facing env var; the managed-mode build is vendor-internal only (Decision 4 amendment, `spec-self-hosted.md` amendment) |
| 17 | How is host clock rollback handled? | A persisted monotonic watermark bounds effective `now` for both Decision 1's expiry check and Decision 3's derivation; combined clock-rollback-plus-database-tampering by a fully-privileged self-hosted operator is accepted residual risk, on the same reasoning as `spec-self-hosted.md`'s legal-not-technical enforcement boundary (Decision 1 amendment) |
| 18 | How is direct database tampering with persisted license state handled? | A build-time-keyed HMAC integrity tag over the persisted row detects in-place edits and forces full re-derivation from the installed token; row *deletion* is a documented, only partially closable residual risk with operational (alerting) mitigation, not a cryptographic guarantee (Decision 3 amendment) |
| 19 | Is the phone-home response trustworthy? | Now signed (Ed25519, a key distinct from license signing) and verified before use; an unrecognized `licenseId` is a defined `revoked`, not an implicit `unreachable`; a compromised `keyVersion` can now be remotely revoked over phone-home for any reachable instance instead of only via image upgrade (Decision 1 and 2 amendments) |
| 20 | Can a missing tenant-context session variable silently grant unrestricted access in managed mode? | No — `PostgresTenantLicenseStore` now asserts the RLS session variable itself and throws rather than returning `null`/"no row" on a mismatch, closing the interaction with this decision's own "no row = valid" default (Decision 4 amendment) |
| 21 | What stops a `tenancy.tenant` row from ever getting a permanently-unrestricted "orphan" status? | Convention (every tenant-creation path must call `TenantEntitlementWriter`) plus a reconciliation metric/alert on orphaned tenants older than one hour, which also covers Decision 5's accepted crash-window edge case (Decision 4 amendment) |
| 22 | What does `ManagedTenantSource` do on an ordinary Postgres read failure (not the RLS-mismatch case)? | Serves the last successfully-cached `RawEntitlement` for that tenant, bounded by `LICENSING_STATUS_STALE_ON_ERROR_MS`; past that bound it rethrows, handled by the same query-time-gate failure branch as the RLS-mismatch case — no new `LicenseStatus`/`NotValidReason` value (Decision 4 amendment, 2026-08-04 delivery-plan review) |
| 23 | How does a periodic job enumerate `tenancy.tenant` rows for reconciliation without `licensing/` depending on `tenancy/` or reaching into its schema? | A new, narrow, additive `tenancy/` port, `TenantLister.listCreatedBefore(cutoff)`, consumed only by a composition-root-adjacent job outside every module's own package — `spec-tenancy.md` amendment, 2026-08-04 delivery-plan review |
| 24 | Which product(s) does a given (now cross-product) license token cover, and which capabilities does `licensing/` gate at all? | A new `products: string[]` claim (shape owned by `license-server/docs/wire-contract.md`), checked by `LicenseValidator.verify` only after signature and `notBefore`/`notAfter` succeed, folding a missing/wrong `products` claim into the existing `invalid_signature` reason; and, per the ADR 0003 revision this implements, `licensing/` now gates only Tier 2 capabilities (`spec-llm-usage-dashboard.md`'s four routes) — `mcp-server/`/`wiki/` are core product surface and no longer call `LicenseStatusProvider` at all (Decision 1 amendment, "Required amendments to other specs" items 2/3/8) |

## Open questions

- **Registry distribution channel.** Whether images are pulled from a public registry (with all
  enforcement happening at runtime, per this spec) or a gated/private registry requiring
  customer-specific pull credentials is a distribution-channel decision — see
  `spec-self-hosted.md`.
- **Entitlement granularity beyond binary valid/not-valid.** Tenant-count caps, seat limits, or
  per-connector/per-feature tiers are a natural extension of the `License` claims (Decision 1)
  and the `LicenseStatusProvider` port, but are not designed here — revisit if a tiered pricing
  model needs enforcement beyond "is this deployment/tenant licensed at all."
- **Self-hosted trial/evaluation licenses.** V1 has no separate trial period for self-hosted —
  an instance with no token installed enters the same 30-day warning clock as an expired one
  (Decision 3). Managed-mode tenants *do* get a trial (Decision 5); whether self-hosted should
  get an analogous "run unlicensed for N days" grace is a distinct, unresolved product question.
- **License issuance tooling and key management.** How the vendor actually mints a signed
  token, rotates the signing keypair, and manages `keyVersion` history is an internal ops
  process, not designed here — parallel to how `spec-tenancy.md` and `spec-identity.md` defer
  their own provisioning/rotation runbooks as ops content rather than architecture.
- **Managed-mode grace/disable timing.** Decision 3's 30-day warning window is shared,
  unmodified, by both `LicenseSource` implementations and by the trial-expiry case (Decision 5)
  — deliberately, so nothing drifts apart. Whether SaaS subscription dunning (as opposed to a
  trial ending) actually wants the same 30 days is unresolved; revisit if that need becomes
  concrete, without forking the state machine to do it — a configurable grace window shared by
  every case, not a second one, is the extension to reach for.
- **Billing/control-plane integration.** What actually calls `setLapsed`/`clear` for paying
  managed-mode tenants (a Stripe webhook handler, an internal admin tool, a sync job) is not
  designed here — this spec fixes only the ports such a system calls, the same way it fixes the
  token format without designing the self-hosted issuance tool that produces one.

## Non-goals

- **The commercial purchase/checkout flow** (pricing page, payment processing, invoicing) —
  entirely out of scope. This spec defines the token format a future issuance system must
  produce and what the shipped software does with it, not how a license is sold.
- **The license-issuance tool itself** (whatever mints and signs self-hosted tokens) — an
  internal, non-shipped tool; not part of this module or this spec.
- **The billing/control-plane integration that calls `setLapsed`/`clear`** for managed-mode
  tenants — this spec fixes only the ports it calls; `grantTrial`'s one v1 caller
  (`accounts/RegisterAccount`) is designed, the rest is not.
- **Drafting the EULA/license-agreement text** — see `spec-self-hosted.md`, which frames the
  license/EULA terms (not code obfuscation) as the real enforcement boundary for distribution;
  not authored here either.
- **A customer-facing license-management UI or CLI beyond `GetLicenseStatus`** — installing/
  rotating a self-hosted token is an env-var/mounted-file operation (Decision 1); anything
  richer is a separate concern, mirroring `spec-tenancy.md`'s and `spec-identity.md`'s identical
  non-goals for their own CRUD surfaces.
- **Fine-grained entitlement enforcement** (tenant/seat/feature tiers) — see Open questions.
- **Hot-reloading a changed self-hosted license token without a restart** — config is read once
  at boot, consistent with every other module's namespace in this repo.
- **Self-hosted trial/evaluation licenses** — see Open questions; managed mode has one
  (Decision 5), self-hosted does not in v1.

## Changelog

- **2026-08-04** — Amended following PRD review: added document owner/date metadata; a
  "Success signal" paragraph to Problem; a key-compromise response under Decision 1; a phone-home
  timeout constant and an authentication note under Decision 2; a precise `ON CONFLICT DO
  NOTHING` idempotency rule under Decision 5 (replacing prose "almost-identical timestamp"
  language); three new sections — "Delivery phases" (sequencing, priority, and risk flags across
  five phases), "Observability and operational signals," and "UX requirements" for the
  banner/refusal-page/admin-read surfaces; a new "Behavioral acceptance criteria" section (11
  user-observable scenarios mapped to phases and pyramid level); and Decision log rows 12–15
  recording the above. No prior Decision (1–5), schema, port, or amendment was reversed or
  narrowed by this revision — all changes are additive clarification, sequencing, and NFR
  coverage identified as missing by review, not new product scope.
- **2026-08-04 (security review)** — Amended following an adversarial security-architect review
  of the initial PRD-review revision above. Closed or explicitly documented as residual risk:
  `LICENSING_MODE` was a customer-reachable env var that could switch a self-hosted deployment
  onto `ManagedTenantSource`'s fail-open default (now a build-time constant behind a distinct
  self-hosted build variant, Decision 4, `spec-self-hosted.md` amendment); host clock rollback
  could defeat both offline expiry and the grace-period derivation (now bounded by a persisted
  monotonic watermark, Decision 1, with the residual combined-clock-plus-DB-access case
  documented rather than assumed away); direct database edits to persisted license state were
  undetectable (now HMAC-tamper-evident, Decision 3, with row *deletion* specifically documented
  as residual risk); a missing RLS session variable in managed mode fell through this module's
  own "no row = valid" default into a silent bypass (now a hard error, Decision 4); phone-home
  responses were unsigned and forgeable in both directions, and unrecognized `licenseId`s had
  undefined behavior (both fixed, Decision 2); there was no seat/instance binding (partially
  addressed via a new `instanceId` on phone-home, Decision 2, with server-side dedup left to the
  out-of-scope issuance/ops process); orphaned managed-mode tenants and `RegisterAccount`'s
  accepted crash window had no detection (both now covered by one reconciliation metric/alert,
  Decision 4); and the "identifiable from telemetry alone" success signal overstated what's true
  for a fully air-gapped self-hosted deployment (scoped explicitly in "Problem"). Two findings
  from that review were recorded as accepted, out-of-scope tradeoffs rather than spec changes:
  "disabled" not gating connector/ingestion-side data flow (Decision 3 — a deliberate consequence
  of never letting licensing cause data loss, `spec-connectors.md`'s concern if it needs closing)
  and v1 managed mode remaining enforcement-inert for `setLapsed`/`clear` until the (already
  out-of-scope) billing integration exists. No Decision's original intent was reversed — every
  change here tightens an existing mechanism or makes an existing risk explicit, consistent with
  how the PRD-review revision above already extended this document.
- **2026-08-04 (delivery-plan review)** — Amended following a seven-dimension review of
  `docs/plans/plan-deliver-licensing.md` (the phase/component decomposition of this spec), which
  surfaced two gaps this spec itself had left underspecified rather than the plan mis-decomposing
  something already fixed: (1) `ManagedTenantSource`'s behavior on an ordinary Postgres read
  failure — distinct from the RLS-session-variable-mismatch hard error, Decision 4's prior
  2026-08-04 amendment — was undefined, leaving the query-time gate's fail-open-or-closed behavior
  during a real outage unspecified for every managed tenant; now fixed by extending Decision 2's
  "connectivity trouble never counts as invalidity" principle to this adapter's own read path
  (bounded stale-cache-serve via a new `LICENSING_STATUS_STALE_ON_ERROR_MS`, then the same
  failure-handling as the RLS-mismatch case — no new `LicenseStatus`/`NotValidReason` value,
  Decision 4, Decision log #22). (2) Decision 4's reconciliation job (behind
  `licensing_tenant_state_missing_total`) never had an owning component or a defined way to read
  `tenancy.tenant` without violating architecture rule 11's one-data-owner rule; now fixed via a
  new, narrow, additive `tenancy/` port (`TenantLister.listCreatedBefore`, added as
  `spec-tenancy.md`'s own Decision log #8) consumed by a composition-root-adjacent job, not by
  `licensing/` or `tenancy/` importing each other — recorded here as this spec's own Decision log
  #23 below, a distinct row number in *this* document's log, not a second citation of
  `spec-tenancy.md`'s numbering.
  Neither change reverses a prior Decision — both fill a gap the plan review found while
  implementing what Decision 4 already fixed at the port level.
- **2026-09-08** — Amended per `docs/plans/plan-knowhow-conversion-phase-0-1.md` Phase 1,
  implementing the 2026-09-07 revision of
  `docs/adr/0003-open-core-licensing-and-distribution-model.md`: Decision 1's `License` interface
  gains a `products: string[]` claim (shape owned by the now-shared `license-server`'s
  `docs/wire-contract.md`, pointed at rather than redefined here), and `LicenseValidator.verify`'s
  contract is amended so a structurally valid, unexpired token whose `products` claim is absent,
  malformed, or doesn't include `"knowhow"` fails with the existing `invalid_signature` reason,
  checked only after signature and `notBefore`/`notAfter` succeed. "Required amendments to other
  specs" items 2 and 3 (`spec-mcp-server.md`, `spec-wiki.md`) are marked **SUPERSEDED** — neither
  module serves a Tier 1/Tier 2 capability, so neither consumes `LicenseStatusProvider` anymore —
  and a new item 8 records `spec-llm-usage-dashboard.md` gaining a "Licensing" section, now the
  *only* code path this spec's gate covers. A new note under Decision 3 records that no
  audit-logging capability exists anywhere in this codebase today, so this round's Tier 2
  enforcement is scoped to the usage/cost dashboard only; a future audit-logging feature must be
  gated the same way, at its own routes, from day one. Decision log row 24 records the above. No
  prior Decision's state machine, schema, or enforcement mechanism (Decisions 2–5) changed — this
  is a narrowing of *which* request paths ever call `LicenseStatusProvider`, plus the new
  product-scoping claim Decision 1's token now needs now that `license-server` is shared across
  more than one product, not a reversal of anything already decided.

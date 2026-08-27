# Billing/Control-Plane Integration for Licensing — PRD

**Status: Draft.** **Owner:** knowhow core/architecture maintainers (same sign-off group as
`spec-licensing.md`). **Last updated:** 2026-08-18.

This PRD closes the one item `spec-licensing.md` deliberately left undesigned in its Non-goals
and Open Questions: **what actually calls `TenantEntitlementWriter.setLapsed`/`.clear`** for
managed-mode tenants. `spec-licensing.md` already fixes the port those two methods live on
(`packages/licensing/src/domain/tenant-entitlement-writer.ts`), their idempotency/overwrite
semantics (Decision 5), and the security constraint that this port must never be reachable from
an authenticated end-user session (its own header comment). This document decides — for the
first time — which concrete caller exercises `setLapsed`/`clear` in v1, and specs that caller.

It implements *within* boundaries `spec-licensing.md` already fixed and does not re-decide them:
- The `TenantEntitlementWriter` port, its two methods' signatures, and their overwrite semantics
  are fixed by `spec-licensing.md` Decision 5 and are not changed here.
- `licensing.tenant_state`'s schema (`spec-licensing.md` "Schema") is not changed here — no new
  column, no new migration.
- `spec-licensing.md`'s "no row = valid" managed-mode default, and self-hosted mode's complete
  lack of a `setLapsed`/`clear` caller (`apps/server/src/main.ts` already throws if either is
  invoked in self-hosted mode — see "Non-goals" below), are unchanged.

## Problem & Goal

**What can't happen today.** A managed-mode tenant whose subscription lapses (non-payment,
voluntary cancellation, a support suspension) keeps full, unrestricted product access
indefinitely — `spec-licensing.md`'s "no row = valid" default means the *absence* of a
`licensing.tenant_state` row is indistinguishable from "currently paying." There is no code path
in this repository, anywhere, that can write a `not_valid_since`/`not_valid_reason` row for an
existing tenant. Symmetrically, once a tenant's access has been correctly marked lapsed, there is
also no way to restore it — `clear()` has never been called either. Today, both directions
require an engineer to hand-write SQL against production `licensing.tenant_state`, with no
tooling, no guardrail against targeting the wrong `tenant_id`, and no consistent log/metric trail
distinguishing that write from anything else.

**Why this matters to the people it actually affects.** Two distinct groups are harmed by the gap,
not one:
- **The business's ability to enforce its own product/payment exchange** — the entire point of
  `licensing/` (`spec-licensing.md`'s "Problem") is that a deployment or tenant that isn't
  entitled shouldn't keep being served. Right now that guarantee holds for self-hosted (signed
  token expiry) and for the trial window (`grantTrial`, already wired), but not for the ordinary
  "a paying tenant stopped paying" case — the single most common reason a managed-mode tenant
  would ever need to become not-valid post-trial.
- **Tenants who *have* paid and are wrongly stuck lapsed** — without a `clear()` caller, a tenant
  incorrectly marked lapsed (a billing error, a false-positive suspension, a resumed
  subscription) has no path back to `valid` except a manual database edit. This is the sharper,
  more urgent end-user harm: it directly blocks a paying customer's product access with no
  self-service or supported-ops recovery.

**Goal.** Give an authorized internal operator a safe, auditable, minimal-surface way to apply an
already-made-elsewhere billing decision (a tenant stopped paying / a tenant is paying again) to
`licensing.tenant_state`, closing both gaps above, without inventing a new cross-tenant
authorization model or committing this repository to a specific billing vendor before one has
been chosen.

**Success signal.** An operator can, from a shell with normal ops/deploy access to a managed-mode
knowhow deployment, mark a specific tenant lapsed or clear a lapsed tenant, see a clear
before/after confirmation, and have that action show up in structured logs and the existing
`licensing_tenant_entitlement_write_total` metric — with zero new HTTP-reachable route, zero new
authorization model, and zero schema change. This is an engineering-completeness signal (the port
`spec-licensing.md` designed finally has a real caller), not a business/commercial-motion KPI —
matching how `spec-licensing.md` itself scoped its own "Success signal."

## Scope

### In scope
1. A standalone CLI script, `apps/server/src/tooling/licensing-admin-cli.ts` (root script
   `licensing:admin`, run via `tsx`, the same class of tool as the existing `wiki:admin`/
   `migrate:apply` scripts), that can:
   - Show a tenant's current persisted entitlement state (`status` command).
   - Mark a tenant lapsed with a reason (`set-lapsed` command).
   - Clear a tenant's lapsed state back to valid (`clear` command).
2. A `--confirm` guard on both mutating commands (see "Requirements") and a `status`-first
   workflow, so an operator can verify the target tenant before mutating it.
3. Wiring the CLI's mutating commands through the *existing* `TenantEntitlementWriter` port
   (`TenantEntitlementWriterImpl` + `PostgresTenantLicenseStore`, both already built) — no new
   port, no new adapter class.
4. Reusing the *existing* `licensing_tenant_entitlement_write_total` OTel counter convention
   (`main.ts`'s `onWrite` callback shape) so this CLI's writes are visible in the same metric
   `RegisterAccount`'s `grantTrial` calls already populate.
5. A managed-mode-only guard: the CLI refuses to run (clear, actionable error, exit 1) unless
   `LICENSING_MODE=managed`, matching `main.ts`'s existing self-hosted stub-throw behavior for
   the same two methods.
6. Unit tests for the CLI's dispatch logic (`runLicensingAdminCli`) against hand-rolled fakes —
   the same shape `wiki-admin-cli.test.ts` already establishes for this class of tool.

### Out of scope
- **Any specific billing provider integration** (Stripe or otherwise) — `spec-licensing.md`'s
  Open Questions row on this is **not** resolved by this PRD; it remains open. This PRD ships the
  "internal admin tool" candidate that same row named, explicitly instead of a provider webhook,
  because no billing provider is chosen yet and committing to one is a business decision outside
  this PRD's authority. If/when a provider is chosen, that becomes its own future PRD, and it can
  either replace this CLI or call the same underlying port directly — this work doesn't foreclose
  either.
- **A new cross-tenant "platform operator" role, credential, or web UI.** Authorization is by
  possession of ops/deploy-level shell access to run the script at all — the exact model
  `wiki-admin-cli.ts` already uses for its own admin actions (`ApproveStructureChange`,
  `RejectStructureChange`, the Confluence export trigger). Building a real cross-tenant
  authenticated web surface is a materially larger PRD-worthy feature on its own (see the
  "Tool surface" decision below) and is not attempted here.
- **Any schema change to `licensing.tenant_state`.** No `updated_by`/actor column, no audit
  table. Accountability is structured console logging only (see NFR/Observability) — recording
  who ran the command is an ops/access-log concern (who could SSH/deploy-exec at that time),
  identical in kind to every other script in `apps/server/src/tooling/`.
- **Bulk/batch operations** (e.g., "mark these 50 tenants lapsed from a CSV"). v1 is one tenant
  per invocation; nothing here precludes adding a batch mode later if real operational volume
  justifies it.
- **Self-hosted mode.** `setLapsed`/`clear` remain meaningless there (no per-tenant
  `licensing.tenant_state` concept exists in self-hosted licensing) — unchanged from
  `spec-licensing.md`.
- **Fine-grained entitlement enforcement** (seat/feature tiers) — unrelated to this PRD, already
  tracked as its own open question in `spec-licensing.md`.

### Priority
Single unit of work (see "Phases / Units" — this is deliberately not decomposed further). Must:
the `status`/`set-lapsed`/`clear` commands, the `--confirm` guard, the managed-mode guard, and
unit tests. Nothing is marked should/could — the scope above is already the minimum slice that
closes the gap; anything smaller would ship a mutating command with no way to safely target it
(no `status`) or no guard against a mistyped `tenantId` (no `--confirm`).

## Requirements

Numbered, atomic, each independently testable.

1. **R1 — `status <tenantId>`.** Reads `licensing.tenant_state` for the given tenant via
   `TenantLicenseStore.read` and prints whether the tenant currently has a row, and if so its
   `notValidSince`/`notValidReason`. A tenant with no row prints a clearly-labeled "valid, no row
   (default)" state — matching Decision 4's asymmetric default — never a bare `null` dump.
2. **R2 — `set-lapsed <tenantId> <reason> --confirm`.** `reason` must be exactly
   `subscription_lapsed` or `suspended` (the two values `TenantEntitlementWriter.setLapsed`
   already accepts) — any other value is a validation error, exit 1, no write attempted. Without
   `--confirm`, the command prints the action it *would* take (current state → target state) and
   exits 0 without writing. With `--confirm`, it performs the write via
   `TenantEntitlementWriter.setLapsed(tenantId, reason, now)` and prints a confirmation including
   the new state.
3. **R3 — `clear <tenantId> --confirm`.** Same confirm/no-confirm split as R2, calling
   `TenantEntitlementWriter.clear(tenantId)`.
4. **R4 — `asOf` is always "now."** Neither `set-lapsed` nor `clear` accepts an operator-supplied
   timestamp; the write always uses the CLI process's current time. (A caller-controlled `asOf` is
   the exact privilege-escalation vector `tenant-entitlement-writer.ts`'s own security note warns
   about for an HTTP-reachable caller; for this trusted-operator CLI the risk is lower, but
   backdating has no legitimate v1 use case and removing the option removes an entire class of
   operator mistake — assumption pending validation, flagged below as A1.)
5. **R5 — Unknown/malformed `tenantId`.** `set-lapsed`/`clear` against a `tenantId` that isn't a
   valid UUID fails validation before any query runs. A syntactically valid UUID with no matching
   `tenancy.tenant` row is allowed to proceed to the write (the port itself, per its existing
   contract, doesn't require the tenant to already have a `licensing.tenant_state` row — the same
   "no row yet" case `grantTrial` already handles) — this CLI does not add a tenant-existence
   check the port doesn't already have, to avoid a second source of truth about tenant existence.
6. **R6 — Managed-mode guard.** On startup, before connecting to Postgres, the CLI checks
   `process.env.LICENSING_MODE === "managed"`. If not, it prints
   `licensing-admin: this tool requires LICENSING_MODE=managed (setLapsed/clear have no effect in
   self-hosted mode — see spec-licensing.md Non-goals)` and exits 1.
7. **R7 — Every command's output is script-parseable-adjacent but human-first.** Following
   `wiki-admin-cli.ts`'s convention: single-line human-readable summaries for state changes,
   `JSON.stringify(..., null, 2)` only for the `status` command's structured read. No new output
   format is invented.

## Non-Functional Requirements

### Performance, Security, Reliability, Scale
- **Performance:** not a driver — this is a manually-invoked, one-tenant-at-a-time ops tool, not
  a request-serving path. No target beyond "responds in a few seconds," bounded entirely by one
  Postgres round-trip.
- **Security:**
  - The CLI is never bound to any HTTP port and exposes no network listener — it is a local
    process an operator runs directly, connecting to Postgres exactly the way
    `wiki-admin-cli.ts`/`run-migrations-cli.ts` already do (`POSTGRES_HOST`/`PORT`/`DB`/`USER`/
    `PASSWORD` env vars).
  - Authorization is entirely by possession of the credentials needed to run the script against
    a real deployment (DB credentials + shell access) — identical in kind and in residual risk to
    every other tool already in `apps/server/src/tooling/`. This PRD does not raise or lower that
    bar; it is a deliberate, explicit scope decision (see "Tool surface" below), not an oversight.
  - `--confirm` is a mistake-guard, not a security control — it does not gate on identity, only
    on operator intent, exactly like a `git push --force` confirmation.
  - No secrets are logged. `POSTGRES_PASSWORD` is read from env, never echoed.
- **Reliability:** `setLapsed`/`clear` are already idempotent at the port level
  (`TenantLicenseStore.write` uses `DO UPDATE`, deliberately overwriting semantics per Decision
  5) — a retried CLI invocation after a crash/network blip is safe to re-run with the same
  arguments.
- **Scale:** one tenant per invocation (see Scope, "Out of scope" — bulk mode deferred).

### Privacy / Compliance
No new personal data is read, written, or logged. `tenantId` (a UUID, not directly identifying)
and the fixed `reason` enum are the only values this tool ever handles or prints.

### Observability
- Reuses the existing `licensing_tenant_entitlement_write_total` OTel counter
  (`licensingMeter.createCounter(...)` in `main.ts`) — this CLI creates its own instance of the
  same counter name/description from `metrics.getMeter("@knowhow/licensing")`, the same pattern
  `wiki-admin-cli.ts` already follows for reusing meter names across separate composition roots.
  Every completed (non-throwing) write increments it, labeled by `action` (`setLapsed`/`clear`),
  identical to `main.ts`'s own `onWrite` callback shape passed into `TenantEntitlementWriterImpl`.
- Every completed write also logs one structured `console.info` line:
  `licensing-admin: tenant entitlement write { tenantId, action, reason? }` — matching `main.ts`'s
  existing `"licensing: tenant entitlement write"` log line for `grantTrial`, so both callers'
  writes are visible in the same log shape.
- No new alert/threshold is defined here — `spec-licensing.md`'s existing observability section
  already covers `licensing_tenant_entitlement_write_total` as a signal; this PRD only adds a
  second caller to it.

### Rollout & Release Safety
- **No schema migration** — nothing to sequence, expand, or contract.
- **No behavior change to any existing request-serving code path.** `main.ts`'s own
  `TenantEntitlementWriterImpl` wiring, `grantTrial`'s existing caller, and every request-edge
  license gate are untouched.
- **No feature flag needed.** The CLI is inert until explicitly invoked by an operator; there is
  no "on by default" behavior to gate. The managed-mode guard (R6) is the only conditional
  behavior, and it already matches the existing self-hosted/managed split everywhere else in
  `licensing/`'s wiring.
- **Rollback:** deleting the script (or simply not running it) fully reverts this change — it
  owns no state of its own outside the pre-existing `licensing.tenant_state` table.

## UX & Design
N/A — no user-facing UI surface. This feature is entirely a CLI tool for internal operators; its
"UX" requirements (confirm/no-confirm flow, human-readable summaries, clear error messages) are
covered under Requirements R1–R7 and NFR/Security above rather than a separate design section.

## Stakeholders & Sign-off
- **Owner:** knowhow core/architecture maintainers (same group `spec-licensing.md` names).
- **Sign-off:** engineering only — no design/QA/legal review needed given no UI surface, no new
  data collection, and no schema change. A brief security-minded read of the "Security review"
  section below before merge is the one recommended check, given this tool can affect a paying
  tenant's product access.
- **Acceptance criterion (whole PRD):** an operator can run `pnpm run licensing:admin status
  <tenantId>`, then `pnpm run licensing:admin set-lapsed <tenantId> subscription_lapsed
  --confirm`, observe the tenant's `GetLicenseStatus` read (already built,
  `spec-licensing.md`/`spec-accounts.md`) reflect `disabled` after the grace window (or
  immediately, per existing Decision 3 semantics), then run `pnpm run licensing:admin clear
  <tenantId> --confirm` and observe it return to `valid` — against a real Postgres instance, no
  manual SQL involved at any step.

## Phases / Units

This PRD is small enough to ship as a single unit — splitting it further would create
artificial phase boundaries with no independent deployability gain (a partially-built CLI missing
`clear` is not safely shippable, since it would let operators lock a tenant out with no supported
way back).

**Unit 1 — `licensing-admin-cli.ts` (the whole PRD).**
- Depends on: nothing new — `TenantEntitlementWriterImpl`, `PostgresTenantLicenseStore`,
  `TenantLicenseStore.read` all already exist and are already exported from `@knowhow/licensing`.
- Risk: low. No new port, no new adapter, no schema change — the only genuinely new code is CLI
  argument parsing/dispatch and the confirm-guard logic, the same risk class as
  `wiki-admin-cli.ts`'s own dispatch logic.
- Assumption vs. decision:
  - **Decided** (this PRD + user's own answers): internal CLI, not a billing-provider webhook or
    sync job; no new cross-tenant role/UI; managed-mode only; read-before-write with an explicit
    `--confirm` guard.
  - **Assumption pending validation (A1):** `asOf` is always "now," no backdating flag (R4) —
    revisit if a real operational need for backdated effective dates ever surfaces.
  - **Assumption pending validation (A2):** structured-log-only accountability, no `--actor`
    argument and no persisted actor column — revisit if an audit requirement emerges that
    ops/deploy access logs don't already satisfy.
- Acceptance criterion: the "Stakeholders & Sign-off" acceptance criterion above, run against a
  real Postgres instance.

## Security review

One pass across the only new trust boundary this PRD introduces:

- **Who can trigger it:** anyone with shell access to run `tsx
  apps/server/src/tooling/licensing-admin-cli.ts` (or `pnpm run licensing:admin`) against a
  managed-mode deployment's Postgres credentials. This is intentionally the same trust boundary as
  every other script in `apps/server/src/tooling/` (`run-migrations-cli.ts`,
  `lint-schema-rls.ts`, `wiki-admin-cli.ts`) — this PRD does not introduce a new *kind* of trust
  boundary, only a new script inside an already-accepted one.
- **With what input:** a `tenantId` (UUID) and, for `set-lapsed`, a `reason` restricted to the
  port's existing two-value enum. No free-text field is ever passed to a query or persisted.
- **Worst case:** an operator (or someone who has obtained ops/deploy credentials) marks the
  wrong tenant lapsed, or clears a tenant that should stay lapsed. Mitigated by R1's
  `status`-first workflow and R2/R3's `--confirm` guard (a no-`--confirm` invocation is always
  side-effect-free and shows the operator exactly what would change) — but not prevented outright,
  by design (see "Tool surface" decision — a heavier authorization model was explicitly rejected
  as out of proportion for this PRD's scope).
- **Authn/authz:** none beyond existing ops/deploy credential possession — see NFR/Security above.
  This is a conscious scope boundary, not a gap this PRD failed to notice: the alternative (a real
  cross-tenant "platform operator" role) is explicitly deferred as its own future PRD if/when a
  billing provider integration needs one.
- **Injection classes:** all queries go through the existing parameterized
  `TenantLicenseStore`/`TenantEntitlementWriter` implementations — no raw SQL is added by this
  PRD.
- **Secrets handling:** `POSTGRES_PASSWORD` read from env only, never logged — identical to every
  existing script in this directory.
- **Resource exhaustion:** not applicable — a manually-invoked, single-tenant, single-Postgres-
  connection process.
- **Cross-tenant/PII exposure:** `status` reads only the target tenant's own
  `licensing.tenant_state` row (RLS-scoped, `tenant_id` set explicitly per invocation) — no
  cross-tenant read is added. No PII is touched (see Privacy/Compliance above).

## Compatibility & rollout
No existing API, schema, or config contract changes. `LICENSING_MODE`, `licensing.tenant_state`,
and the `TenantEntitlementWriter` port are all consumed as-is. Rollout is simply "merge and the
script becomes available" — no migration ordering, no dual-write, no flag sequencing, because
nothing this PRD adds is on any existing request-serving path.

## Testing / Key Scenarios

Pyramid levels per `docs/rules/rule-testing.md` (unit = majority, fakes/mocks only at ports;
integration = few, real Postgres; e2e = fewest, full CLI process). All scenarios below cover
Unit 1 (there is only one unit).

1. **Happy path — mark a tenant lapsed, then clear it.** *(R2, R3 — unit, against a hand-rolled
   `TenantEntitlementWriter`/`TenantLicenseStore` fake, mirroring `wiki-admin-cli.test.ts`'s own
   style)*
   Given a tenant with no existing `licensing.tenant_state` row, when the operator runs
   `status <tenantId>`, then the CLI prints "valid, no row (default)". When the operator then runs
   `set-lapsed <tenantId> subscription_lapsed --confirm`, then `TenantEntitlementWriter.setLapsed`
   is called once with reason `subscription_lapsed` and the current time, and the CLI prints a
   confirmation showing the new lapsed state. When the operator then runs
   `clear <tenantId> --confirm`, then `.clear` is called once and the CLI confirms the tenant is
   valid again.

2. **Preview path — no `--confirm` never writes.** *(R2, R3 — unit)*
   Given any tenant state, when the operator runs `set-lapsed <tenantId> suspended` (no
   `--confirm`), then the CLI prints the current state and the state it *would* transition to, and
   `TenantEntitlementWriter.setLapsed` is never called. Same shape for `clear` without `--confirm`.

3. **Invalid `reason` rejected before any write.** *(R2 — unit)*
   Given `set-lapsed <tenantId> some_other_reason --confirm`, when the CLI parses arguments, then
   it exits 1 with a validation error naming the two accepted values, and
   `TenantEntitlementWriter.setLapsed` is never invoked.

4. **Malformed `tenantId` rejected before any query.** *(R5 — unit)*
   Given `status not-a-uuid`, when the CLI parses arguments, then it exits 1 with a validation
   error and neither `TenantLicenseStore.read` nor any write method is called.

5. **Well-formed but non-existent `tenantId` still proceeds.** *(R5 — unit, against a fake that
   throws no error for an unknown-but-valid UUID)*
   Given a syntactically valid UUID with no matching `tenancy.tenant` row, when the operator runs
   `set-lapsed <tenantId> subscription_lapsed --confirm`, then the CLI does not perform its own
   existence check and delegates entirely to the port (matching how `grantTrial` already handles
   a first-write case) — verified by asserting the fake write method is still invoked rather than
   short-circuited.

6. **Self-hosted mode refuses to run.** *(R6 — unit, `LICENSING_MODE` unset/`self_hosted` in the
   test environment)*
   Given `LICENSING_MODE` is not `managed`, when the operator runs any command, then the CLI exits
   1 with the message naming `spec-licensing.md` Non-goals, before attempting a Postgres
   connection (asserted by the fake `buildDeps`/pool constructor never being called).

7. **Idempotent retry after a crash.** *(NFR Reliability — unit, against
   `TenantEntitlementWriterImpl`'s existing test suite, not new coverage — cited here only to
   confirm no NEW idempotency logic is needed in the CLI itself)*
   Given `set-lapsed <tenantId> subscription_lapsed --confirm` is run twice in a row (simulating a
   retried invocation after a network blip), when both calls complete, then the persisted state is
   identical to a single successful call — already guaranteed by `TenantLicenseStore.write`'s
   existing `DO UPDATE` semantics (Decision 5), not re-tested here.

8. **Full round trip against real Postgres.** *(Acceptance criterion in "Stakeholders &
   Sign-off" — manual verification only, no new automated test file)*
   Given a real Postgres instance with `LICENSING_MODE=managed`, when the operator runs
   `status` → `set-lapsed --confirm` → `status` → `clear --confirm` → `status` in sequence, then
   each `status` call reflects the write immediately prior, proving the CLI's composition wiring
   (`buildDeps`) is correct end-to-end. No new integration or e2e test file is added for this:
   `buildDeps()` here is intentionally thin (a `Pool` plus one already-covered adapter pair) —
   the exact "not-independently-unit-tested pg wiring" status `wiki-admin-cli.ts`'s own header
   comment assigns to `run-migrations-cli.ts`/`lint-schema-rls.ts`, and unlike
   `wiki-admin-cli.ts`'s `export-confluence` command (which earned a real subprocess-spawn e2e
   because its `buildDeps()` wires a genuinely complex, previously-unproven stack — embedder,
   chat model, search, a fake external server), this CLI's two adapters
   (`PostgresTenantLicenseStore`, `TenantEntitlementWriterImpl`) already have their own dedicated
   integration suites covering the real SQL. Re-proving that SQL through a second harness would
   violate `rule-testing.md` rule 7 ("do not re-test business logic here"). This scenario is the
   pre-merge manual check named in "Stakeholders & Sign-off," not a pyramid layer.

## Open Questions (carried forward, not resolved by this PRD)

- **Billing provider choice and any future webhook/sync-job integration** — decided as Paddle
  since this PRD was written. `spec-modules.md`'s "Amendments (2026-08-18, reserving `billing/`
  ahead of its own PRD)" now reserves the *module boundary* for that future work (a new
  `billing/` module, owning its own vendor-customer-id ↔ `tenant_id` mapping, depending only on
  this PRD's same `TenantEntitlementWriter` port) — but the integration itself (event mapping,
  checkout-time linkage, retry/replay handling) is not designed and has no PRD yet. This PRD's
  CLI is not a placeholder that must be removed once that integration exists; it is a legitimate
  permanent path for manual overrides/corrections even after an automated integration exists
  (mirroring how `grantTrial`'s automated path and a hypothetical manual override could
  coexist).
- **Bulk operations** — deferred (see Scope, "Out of scope"); revisit only if real operational
  volume justifies it.
- **A real cross-tenant "platform operator" authorization model** — deferred; would be its own
  PRD if a future feature (e.g., a self-service internal support console) needs one. This PRD
  deliberately does not build toward it.

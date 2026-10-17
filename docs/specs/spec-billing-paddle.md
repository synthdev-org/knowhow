# Paddle Billing Integration — PRD

**Status: Draft.** **Owner:** knowhow core/architecture maintainers (same sign-off group as
`spec-licensing.md` and `spec-licensing-billing-integration.md`). **Last updated:** 2026-08-20.

This PRD closes the second of the two gaps `spec-licensing.md`'s Non-goals left in
`TenantEntitlementWriter.setLapsed`/`.clear` — the automated half.
`spec-licensing-billing-integration.md` already shipped the manual half (an internal
`licensing-admin-cli`, not yet implemented) as "a legitimate permanent path for manual
overrides/corrections even after an automated integration exists," explicitly not a placeholder
this PRD retires. `docs/specs/spec-modules.md`'s 2026-08-18 amendment already reserved the
*module boundary* for this work — a new `billing/` module, owning one table (a
vendor-customer-id ↔ `tenant_id` mapping), with exactly one dependency edge into `licensing/`'s
already-built `TenantEntitlementWriter` port — but explicitly deferred every implementation-level
decision (event mapping, checkout-time linkage, retry/replay handling, config namespace, HTTP
port) to "that future `spec-billing-paddle.md`." This is that document. The vendor itself (Paddle)
was decided by the user before this PRD was written; see the former roadmap (removed 2026-10-17).

It implements *within* boundaries already fixed elsewhere and does not re-decide them:
- **`spec-modules.md`**'s 2026-08-18 amendment fixes the module boundary (`billing/`, one table,
  one dependency edge into `licensing/`) — not re-litigated here, only filled in.
- **`spec-licensing.md`** Decision 5 fixes `TenantEntitlementWriter`'s three methods, their
  signatures, and their overwrite/idempotency semantics — unchanged. Its own security note
  ("never expose this port on any HTTP route reachable by an authenticated end-user session")
  is the load-bearing constraint this PRD's webhook receiver must satisfy: the *caller* changes
  (a signature-verified Paddle webhook rather than an internal CLI operator), but the
  never-end-user-reachable rule holds regardless of caller.
- **`spec-licensing.md`** Decision 3 fixes the shared valid/warning/disabled state machine and
  its 30-day grace window — this PRD's webhook handler writes into that state machine exactly
  like every other caller; it does not add a second one or shorten/lengthen the window for
  billing-driven lapses.
- **`spec-licensing-billing-integration.md`** fixes the manual CLI as a co-existing, permanent
  path — this PRD does not replace or deprecate it. An operator can still run `licensing:admin
  set-lapsed`/`clear` for a case the automated path can't reach (a support override, a Paddle
  outage, a disputed charge) exactly as before.
- **`spec-accounts.md`**'s existing management-plane conventions (thin `accounts/app` wrappers,
  CASL `manage`/`read` ability pairs, `accounts/adapters/http`'s shared error-mapping table) are
  reused verbatim for this PRD's one new management-plane entry point — no new pattern is
  invented.
- **`spec-webhook-connector.md`**'s inbound-webhook design (token/signature verification, rate
  limiting, response-code taxonomy, kill switch, tenant-bootstrap-before-RLS-context pattern) is
  the direct structural precedent for this PRD's Paddle webhook receiver — reused, not
  reinvented, adapted only where Paddle's own contract differs (see "Design").

## Problem & Goal

**What can't happen today.** Two related gaps, not one:
1. **No automated payment-to-entitlement path exists at all.** `licensing.tenant_state` today has
   exactly two writers: `accounts/RegisterAccount`'s unconditional 14-day `grantTrial`, and the
   manual `licensing-admin-cli` (`spec-licensing-billing-integration.md`, not yet implemented).
   Nothing reacts to a real payment event. A managed-mode tenant whose trial converts to a paying
   subscription, whose card is charged successfully every month, or whose subscription lapses
   from non-payment, sees **no change to their entitlement state** unless an operator notices and
   runs the CLI by hand — for every tenant, every billing cycle, indefinitely.
2. **No in-product way to start paying exists at all.** There is no checkout entry point
   anywhere in this codebase — not in `packages/admin`, not in `packages/marketing`, not as an
   API. A tenant whose 14-day trial (`spec-licensing.md` Decision 5) is about to expire has no
   product-driven way to convert to a paying relationship; the only paths are an as-yet-unbuilt
   manual sales process or nothing.

**Why this matters to the people it actually affects.**
- **The end user (a tenant's admin) who wants to keep using the product they've already
  onboarded into.** `spec-accounts.md`'s registration flow already promises a working trial
  experience; today that experience has no next step. An admin who wants to pay, at the moment
  they want to pay, cannot — the product's own self-service story (`spec-accounts.md`'s entire
  design principle) stops at the trial wall. This is the sharper end-user harm: it directly
  blocks a willing customer from continuing to use a product they've already adopted.
- **The business's ability to enforce its own product/payment exchange** — the same "problem"
  `spec-licensing.md` itself names for its own existence. That guarantee holds for the trial
  window (`grantTrial`) and for the rare case an operator manually intervenes
  (`licensing-admin-cli`), but not for the ordinary, high-volume "subscription renews" /
  "subscription lapses" case — the single most common state transition a managed-mode tenant
  will ever go through.

**Goal.** A tenant admin can start paying from inside the product, and from that point forward
their entitlement state (`valid`/`warning`/`disabled`, `spec-licensing.md` Decision 3) tracks
their real Paddle subscription status automatically — renewal keeps them `valid`, a lapsed
subscription starts the existing 30-day warning clock, a cured lapse clears it — with zero
operator involvement in the ordinary case, while the manual CLI remains available for the
exceptional one.

**Success signal.** (1) A tenant admin can click "Upgrade" in `packages/admin`, complete a Paddle
checkout (sandbox in dev/test, live in production), and `GetLicenseStatus` reflects `valid` within
seconds of Paddle's confirming webhook, with no operator action. (2) A tenant whose subscription
is canceled or paused in Paddle has their tenant's `licensing.tenant_state`
`notValidSince`/`notValidReason` written automatically within seconds of the corresponding
webhook, starting the existing 30-day warning clock with no operator action. (3) A tenant who
cures a lapse (reactivates or updates a failed card) in Paddle is returned to `valid` automatically
the same way. All three are engineering-completeness signals (mirroring how `spec-licensing.md`
and `spec-licensing-billing-integration.md` both scope their own "Success signal"), not a
revenue/conversion KPI — this PRD does not own or measure business outcomes, only whether the
mechanism works.

## Scope

### In scope
1. **New module `billing/`**, filling in `spec-modules.md`'s already-reserved boundary:
   `domain`/`app`/`adapters` per `docs/rules/architecture.md`'s directory template, owning one
   table (`billing.paddle_customer`) exclusively, depending on nothing except `licensing/`'s
   `TenantEntitlementWriter` port (the one edge `spec-modules.md` already fixed).
2. **Checkout-session creation.** A new `accounts/app` thin wrapper, `CreateCheckoutSession`,
   mirroring the existing `IssueApiKey`/`CreateWebhookContainer` shape (authorize via a new CASL
   rule, call straight through to `billing/app`), gated `manage 'Billing'`, admin-only. Calls
   Paddle's Transactions API server-side to create a draft transaction with `tenant_id` stamped
   into `custom_data`, reusing the tenant's existing `paddle_customer_id` if one is already
   mapped. Returns a transaction reference `packages/admin` uses to open Paddle's client-side
   checkout overlay.
3. **Paddle webhook receiver** (`billing/adapters/http`, its own dedicated HTTP listener per
   `spec-modules.md`'s "HTTP surface topology" rule): verifies `Paddle-Signature`
   (HMAC-SHA256 over `{timestamp}:{raw_body}`), resolves the event's subscription resource,
   derives entitlement from its `status` field, and calls `TenantEntitlementWriter.setLapsed`/
   `.clear` accordingly (see "Event → entitlement mapping").
4. **Customer↔tenant mapping**, created lazily on the first webhook event that carries
   `custom_data.tenant_id` (there is no `paddle_customer_id` to write before Paddle assigns one at
   checkout, so no proactive write is possible — see "Design").
5. **Out-of-order/duplicate delivery handling** via a per-mapping `last_event_occurred_at`
   staleness guard (Paddle does not guarantee delivery order — see "Design").
6. **A minimal `packages/admin` surface**: an "Upgrade" action (trial/lapsed tenants) and a
   read-only current-plan/status display, reusing `GetLicenseStatus` (already built) plus this
   PRD's new `CreateCheckoutSession`. Marked **should**, not **must** — see "Priority."
7. **Observability**: structured logs and OTel counters following the exact conventions
   `spec-webhook-connector.md`'s "Observability" section and `main.ts`'s existing
   `licensing_tenant_entitlement_write_total` counter already establish.
8. **Config namespace `BILLING_*`**, including a sandbox/production Paddle environment switch,
   the webhook signing secret, the server-side API key, and the client-side (publishable) token.
9. **Tests per the pyramid** (`docs/rules/rule-testing.md`) — see "Testing / Key Scenarios."

### Out of scope
- **Paddle's own hosted Customer Portal** (self-serve plan changes, cancellation, invoice
  history from inside Paddle) — v1 ships checkout-in, not a full self-service billing management
  surface. A tenant who wants to cancel or change plans uses Paddle's own portal (linked from
  `packages/admin`, not rebuilt here) or contacts support; nothing here blocks adding a portal
  link later.
- **Multiple/pluggable billing providers.** `LicenseSource`'s pluggable-adapter shape
  (`spec-licensing.md` Decision 4) is precedent for *how* a future second provider would slot in,
  but this PRD builds Paddle only — no provider-abstraction port is introduced speculatively.
- **Tiered/seat/usage-based entitlement.** `spec-licensing.md`'s Open Questions already defer
  "entitlement granularity beyond binary valid/not-valid"; this PRD ships against that same
  binary model, one plan, one price. A tiered pricing model is a `spec-licensing.md`-level change,
  not something this PRD works around.
- **Refunds, disputes, chargebacks.** `transaction.*` events are logged for observability only
  (see "Event → entitlement mapping") and never drive an entitlement write — a chargeback
  triggering a lapse is reachable only through Paddle's own subscription-status change (which
  Paddle itself derives from the chargeback), not a separate code path here.
- **Self-hosted mode.** `billing/` is wired only when `LICENSING_MODE=managed`, exactly the
  `ManagedTenantSource`-only precedent `spec-licensing.md` Decision 4 already establishes; a
  self-hosted build never wires this module at all (mirrors that build variant already excluding
  `ManagedTenantSource`/`PostgresTenantLicenseStore`).
- **Any change to `TenantEntitlementWriter`'s signature, `licensing.tenant_state`'s schema, or
  the shared 30-day grace window.** All three are `spec-licensing.md` Decision 3/5's territory,
  fixed and unchanged.
- **Replacing or deprecating `licensing-admin-cli`.** Stays a permanent parallel path per that
  PRD's own Open Questions — this PRD is the automated complement, not a successor.
- **A manual "link this Paddle customer to this tenant" ops command** for the case where a
  webhook arrives with no resolvable `tenant_id` at all (see "Unresolvable customer" in
  "Design"). Flagged as a known gap (see Open Questions), not built here — the existing CLI could
  grow this later if real operational volume justifies it, the same deferral
  `spec-licensing-billing-integration.md` already applied to its own bulk-operations Non-goal.

### Priority
**Must:** items 1–5, 7–9 above — the module, checkout creation, the webhook receiver, the
mapping/staleness mechanism, observability, config, and tests. Without all of these together the
feature is not safely shippable: checkout creation with no receiver leaves every paying tenant
stuck unmapped; a receiver with no staleness guard can un-clear a tenant on an out-of-order
retry.
**Should:** item 6, the `packages/admin` UI. `CreateCheckoutSession`/the webhook receiver are
fully functional and independently verifiable via direct API calls without it — the same
"backend port ships before the UI that calls it" relationship `spec-licensing.md`'s own Phase
3/4 split already established for `GetLicenseStatus`.

## Requirements

Numbered, atomic, each independently testable.

1. **R1 — `CreateCheckoutSession(tenantId)` (accounts/app → billing/app).** Authorizes
   `manage 'Billing'` (admin-only, new CASL rule — see "Design"). Looks up an existing
   `billing.paddle_customer` row for `tenantId`; if found, includes its `paddle_customer_id` in
   the Paddle Transactions API call so Paddle attributes the new subscription to the same
   customer record; if not found, omits it (Paddle creates a new customer). Always sets
   `custom_data: { tenant_id: tenantId }`. Returns `{ transactionId }` — never a raw Paddle API
   key or secret to the client.
2. **R2 — Webhook signature verification.** Every request to the receiver is rejected
   (`401`, no entitlement write attempted) unless `Paddle-Signature`'s `h1` value matches
   HMAC-SHA256 of `"{ts}:{raw_body}"` under the configured signing secret, computed via
   `crypto.timingSafeEqual` (no timing side-channel — same discipline
   `spec-webhook-connector.md`'s HMAC option already applies), **and** `ts` is within
   `BILLING_PADDLE_SIGNATURE_TOLERANCE_MS` (default 5000ms — Paddle's own documented tolerance
   range) of the receiver's clock. Verification runs against the **raw, unparsed** request body,
   before any JSON parsing (the exact raw-body pitfall documented for Paddle integrations).
3. **R3 — Entitlement derived from subscription `status`, not event `type`.** Paddle does not
   guarantee event-type delivery or ordering (`subscription.updated` is a documented catch-all
   for "renewals, upgrades, downgrades, pauses, resumes, cancellations," and any named
   subscription event may arrive out of the order implied by its name). The receiver reads
   `data.status` from the subscription resource embedded in **every** subscription-family event
   payload (`subscription.created/updated/activated/canceled/paused/resumed/past_due/trialing/
   imported`) and maps:
   - `status: "active"` → `TenantEntitlementWriter.clear(tenantId)`.
   - `status: "paused"` or `status: "canceled"` → `TenantEntitlementWriter.setLapsed(tenantId,
     "subscription_lapsed", occurredAt)`, where `occurredAt` is the event's own `occurred_at`
     field (never the receiver's own clock — matching `spec-licensing.md` Decision 3's existing
     "each reason fixes *which* timestamp gets written" rule).
   - `status: "past_due"` or `status: "trialing"` → no entitlement write (see R4 and "Event →
     entitlement mapping" for why).
   - Any other/unrecognized `status` value → no entitlement write; logged at `warn` (a forward-
     compatibility guard against a future Paddle status this PRD didn't anticipate, never a
     crash).
   - `transaction.*` events → no entitlement write, ever (see "Event → entitlement mapping").
4. **R4 — A single failed payment never starts the warning clock on its own.** Per the user's
   own decision during this PRD's interview: `transaction.payment_failed` and
   `subscription.past_due` are logged (see Observability) but never call `setLapsed`. Only a
   subscription actually reaching `paused`/`canceled` status (i.e., Paddle's own dunning/retry
   process concluding unsuccessfully) starts the 30-day warning clock — avoiding a transient
   declined card stacking Paddle's own retry grace on top of `spec-licensing.md`'s separate
   30-day window.
5. **R5 — Out-of-order and duplicate delivery are both handled by one staleness guard.** Before
   applying R3's derived write, the receiver compares the event's `occurred_at` against the
   mapping row's `last_event_occurred_at`. If the incoming event is not strictly newer, the
   event is acknowledged (`200`) but produces **no** entitlement write and no update to
   `last_event_occurred_at` — this covers both a genuine redelivery (identical `occurred_at`) and
   a late-arriving out-of-order event (older `occurred_at` than one already processed) with one
   rule. On a write, `last_event_occurred_at` is updated to the new event's `occurred_at` in the
   same statement.
6. **R6 — Customer↔tenant mapping is created lazily, from `custom_data`, on first sight.** There
   is no `paddle_customer_id` to write before Paddle assigns one at checkout, so no row is created
   at `CreateCheckoutSession` time (R1). On any webhook event, if no `billing.paddle_customer`
   row exists for the event's `data.customer_id`, the receiver looks for `custom_data.tenant_id`
   on the event payload (present on every event descended from a checkout this PRD's
   `CreateCheckoutSession` created — "Working with custom data," Paddle's own documented
   propagation from checkout → transaction → subscription) and creates the row before applying
   R3/R5.
7. **R7 — Unresolvable customer is a monitored gap, never a silent drop or a retry storm.** If
   R6 finds no existing mapping **and** no `custom_data.tenant_id` on the payload (an event Paddle
   generated through a channel this PRD's checkout flow never touched — see "Design" and Open
   Questions), the receiver acknowledges (`200`, so Paddle does not retry indefinitely — a retry
   cannot succeed where the same data is missing every time) but logs at `error` severity and
   increments `billing_unmapped_customer_events_total`, the alertable signal (see Observability).
8. **R8 — `billing/` is wired only in managed mode.** Mirroring `ManagedTenantSource`'s existing
   `LICENSING_MODE=managed`-only wiring (`spec-licensing.md` Decision 4): in a self-hosted build,
   none of `billing/`'s classes are constructed at all — not merely unreachable by config, the
   same "distinct build variant" treatment `spec-licensing.md`'s own `LICENSING_MODE` amendment
   already established for `ManagedTenantSource`.
9. **R9 — The receiver never blocks or is blocked by license state.** Unlike
   `spec-webhook-connector.md`'s ingestion receiver, this endpoint is **not** an ingestion path
   exempted by `spec-licensing.md` Decision 3's "connectors/ingestion never disable" rule — it is
   the mechanism *by which* license state changes, so it must keep accepting webhooks for a
   tenant already in `disabled` state (a `disabled` tenant reactivating is exactly the recovery
   path this PRD exists to automate). Stated explicitly because it is easy to mis-model this
   receiver as "just another connector" when it structurally isn't one.
10. **R10 — Sandbox/production environment is a deployment-time config choice, never
    request-derived.** `BILLING_PADDLE_ENVIRONMENT` (`sandbox` | `production`) selects which
    Paddle API base URL and which signing secret the adapter uses — a composition-root constant
    (architecture rule 13), never inferred from a request header or the payload itself (a
    request-controlled environment selector would let a sandbox-signed payload be replayed
    against production verification, or vice versa).

## Design

### Where it fits

```
packages/admin  ──"Upgrade" click──▶  accounts/adapters/http (session, CASL manage Billing)
                                          │
                                          ▼
                                     accounts/app.CreateCheckoutSession (thin wrapper)
                                          │ calls straight through, no logic of its own
                                          ▼
                                     billing/app.CreateCheckoutSession
                                          │
                                          ▼
                                     billing/adapters/paddle  ──▶  Paddle Transactions API
                                                                    (custom_data: tenant_id)

Paddle  ──POST webhook──▶  billing/adapters/http (own listener, Paddle-Signature verified)
                               │ 1. verify signature (R2)
                               │ 2. resolve tenant: existing mapping, or lazily from
                               │    custom_data.tenant_id (R6); else ack + alert (R7)
                               │ 3. staleness guard (R5)
                               │ 4. derive entitlement from subscription.status (R3/R4)
                               ▼
                          licensing/domain.TenantEntitlementWriter.setLapsed / .clear
                               (the same port accounts/RegisterAccount's grantTrial already
                               uses, and licensing-admin-cli's second, manual caller)
```

Module shape, per `docs/rules/architecture.md`'s directory template:

```
billing/
  domain/     PaddleCustomerMapping value object; PaddleCustomerStore port (driven — this
              module's own Postgres adapter implements it); PaddleClient port (driven — the
              vendor call, so domain/app never import a Paddle SDK type, architecture rule 4);
              CheckoutSessionRequester (driving port — accounts/app calls this).
              No framework/HTTP/Paddle-SDK types (rule 4).
  app/        CreateCheckoutSession (implements CheckoutSessionRequester; looks up existing
              mapping, calls PaddleClient, returns transaction reference).
              ReceiveWebhook (the request-path use case: verify → resolve tenant → staleness
              guard → derive status → call TenantEntitlementWriter). Composes
              TenantEntitlementWriter (licensing/'s existing port — the one dependency edge
              spec-modules.md already fixed) and PaddleCustomerStore.
  adapters/
    paddle/   PaddleApiClient — implements PaddleClient against Paddle's REST API (create
              transaction, sandbox/production base URL per BILLING_PADDLE_ENVIRONMENT).
    http/     the receiver endpoint: POST /webhooks/paddle. Signature verification (R2), raw-
              body handling, response-code mapping live here — no business logic (mirrors
              connectors/webhook/adapters/http's own division of labor).
    postgres/ billing.paddle_customer persistence (RLS + a SECURITY DEFINER resolution path
              for the pre-tenant-context webhook lookup — see Schema).
```

### Auth model — two different callers, two different trust mechanisms

Unlike every other module in this system, `billing/` has **two** distinct external callers with
**two** distinct trust mechanisms, not one:
- **`CreateCheckoutSession`** is called by an already-authenticated `accounts/` admin session —
  standard CASL-gated management-plane call, no new credential type.
- **The webhook receiver** is called by Paddle itself, authenticated by the HMAC signature (R2)
  — structurally the same shape as `connectors/webhook`'s token-based auth, except the "secret"
  lives in `billing/`'s own config (a build/deployment-time secret, not a per-tenant issued
  credential) rather than `identity/`'s credential store. This is a deliberate difference from
  `connectors/webhook`'s design, not an oversight: there is exactly **one** Paddle account (ours)
  and exactly **one** signing secret per environment, never a per-tenant credential — modeling it
  through `identity/`'s per-tenant credential machinery would add a layer of indirection with no
  corresponding real-world multiplicity. `spec-licensing.md`'s own `TenantEntitlementWriter`
  security note (never end-user-session-reachable) is satisfied by construction: the webhook
  route accepts no session cookie and no bearer token an end user could ever hold, only a
  signature only Paddle's signing secret can produce.

### Event → entitlement mapping (the full decision table)

Grounded in Paddle's documented event catalog and its own guidance to derive state from the
subscription resource's `status` field rather than switch on event-type name (see R3):

| Paddle subscription `status` | Entitlement action | Reasoning |
|---|---|---|
| `active` | `clear()` | Payment succeeded / subscription resumed / trial converted — fully entitled. |
| `paused` | `setLapsed(reason: "subscription_lapsed", asOf: occurred_at)` | Paddle's own dunning process concluded by pausing the subscription — the "wait for Paddle's dunning to conclude" policy (R4) treats this as the actual lapse signal. |
| `canceled` | `setLapsed(reason: "subscription_lapsed", asOf: occurred_at)` | Voluntary or involuntary cancellation — no longer entitled. |
| `past_due` | *(no write)* | Paddle is still retrying the charge — per R4, a single failed payment must not start the warning clock; `past_due` is dunning-in-progress, not dunning-concluded. |
| `trialing` | *(no write)* | v1 assumes no Paddle-side trial period is configured on the checkout price used by `CreateCheckoutSession` (see Open Questions) — `knowhow`'s own trial (`spec-licensing.md` Decision 5's `grantTrial`) is the only trial mechanism this system acts on. If Paddle-side trials are ever configured, this status remains a no-op by design: the tenant's entitlement is already whatever `grantTrial`/a prior `clear`/`setLapsed` last left it, and a Paddle trial starting doesn't change that. |
| any other/unrecognized | *(no write, logged `warn`)* | Forward-compatibility guard (R3). |
| — (all `transaction.*` events) | *(no write, logged only)* | `transaction.*` represents individual charges, not subscription state; `subscription.*`'s own `status` field is the sole entitlement authority (see "Out of scope," refunds/chargebacks). |

### Unresolvable customer (the one accepted gap)

A webhook can in principle arrive for a `paddle_customer_id` `billing/` has never seen, with no
`custom_data.tenant_id` on the payload either — e.g., a customer record created or modified
directly in the Paddle dashboard, entirely outside this PRD's `CreateCheckoutSession` flow. R7
fixes the behavior (ack + alert, never a silent drop, never an infinite retry loop) but does not
close the gap itself — there is currently no way to *link* such a customer to a tenant after the
fact without a manual database edit, mirroring exactly the gap
`spec-licensing-billing-integration.md` closed for `setLapsed`/`clear` directly. Recorded here,
not built here (see Open Questions) — the same "PRD fixes the ports/behavior, a future PRD can
extend the CLI" deferral pattern this repo already uses.

### Tenancy

Customer→tenant resolution runs before a tenant context exists — the identical chicken-and-egg
problem `identity/`'s credential resolvers, `connectors/webhook`'s token resolution, and
`licensing/`'s own `ManagedTenantSource` already solve. `billing.paddle_customer` gets the same
treatment: a `SECURITY DEFINER` `billing.resolve_paddle_customer(customer_id TEXT)` function for
the pre-context lookup (Schema), then standard `SET LOCAL app.tenant_id` + `FORCE ROW LEVEL
SECURITY` for everything after resolution (the R5 staleness read/write, R6's row creation).
`CreateCheckoutSession` (R1) never has this problem — it runs under an already-resolved
`accounts/` session, so it looks up `billing.paddle_customer` by `tenant_id` under normal tenant
context from the start.

### Licensing

`billing/`'s only interaction with `licensing/` is as `TenantEntitlementWriter`'s second
managed-mode caller (`spec-licensing.md` Decision 5 already named this integration as the
eventual second caller, unbuilt until now). `billing/` never reads `LicenseStatusProvider` itself
— it has no reason to know a tenant's *current* status, only to report a *new* one.

## Non-Functional Requirements

### Performance, Security, Reliability, Scale
- **Performance:** the webhook receiver is not a request-serving path any end user waits on —
  Paddle's own retry behavior (not a user-facing timeout) is the only latency consumer. Target:
  **ack-latency p99 < 500ms** under normal Postgres latency — slightly looser than
  `connectors/webhook`'s own measured **p99 < 300ms** ("Success metrics," that spec's decision
  log #15) because this path does strictly more work per request (signature verification over
  the full raw body, plus — unlike a already-mapped-container lookup — a `SECURITY DEFINER`
  customer resolution and a staleness-guard read before any write). `CreateCheckoutSession`
  (R1) has no comparable target of its own beyond "a few seconds," bounded entirely by one
  synchronous call to Paddle's own Transactions API — there is no local computation heavy enough
  to warrant a tighter number, and Paddle's own API latency is outside this PRD's control.
- **Security:**
  - R2's signature verification is the sole authentication for the webhook route — no session,
    no API key, no IP allowlist (Paddle's source IPs are not contractually stable enough to pin
    to, matching why `connectors/webhook` doesn't IP-allowlist either).
  - The Paddle server-side API key and webhook signing secret are `BILLING_*` composition-root
    secrets (Doppler-sourced per this repo's environment convention, "Environment" in
    `CLAUDE.md`) — never logged, never returned to any client. The client-side (publishable)
    checkout token is the one `BILLING_*` value deliberately exposed to `packages/admin`'s
    browser bundle — it authorizes opening a checkout overlay only, not any privileged API call
    (the same public/secret key split every major payment vendor's client SDK uses).
  - `TenantEntitlementWriter` is never exposed on any route an authenticated end-user session can
    reach (`spec-licensing.md`'s own security note) — `billing/adapters/http`'s webhook route
    accepts no session cookie at all, and `CreateCheckoutSession`'s CASL-gated route never calls
    `setLapsed`/`clear`, only `billing/app`'s own checkout-creation logic.
  - `asOf`/`occurred_at` is always Paddle's own event timestamp, never client- or
    operator-suppliable — closing the same caller-controlled-timestamp privilege-escalation
    vector `spec-licensing-billing-integration.md`'s R4 already named for its CLI, here enforced
    by construction (the value comes from a signature-verified payload, not a request parameter).
- **Reliability:** `setLapsed`/`clear` are already idempotent at the port level (Decision 5's
  `DO UPDATE` semantics) — combined with R5's staleness guard, a retried or redelivered webhook
  is always safe to reprocess.
- **Scale:** one webhook per Paddle subscription-state change, one checkout-session request per
  upgrade click — no batch/bulk path, consistent with `spec-licensing-billing-integration.md`'s
  own scale scoping.

### Privacy / Compliance
`billing.paddle_customer` stores `paddle_customer_id`/`paddle_subscription_id` (vendor-assigned
opaque identifiers) and `last_status` (a short enum) — no cardholder data, no payment method
detail, no name/email. Paddle, as Merchant of Record, holds all payment/PCI-scoped data; this
module never receives or stores it (the same "we never touch card data" boundary any
Checkout.js/Paddle.js-based integration relies on by design). `custom_data.tenant_id` is a UUID,
not directly identifying.

### Observability
Following `spec-webhook-connector.md`'s established shape and `main.ts`'s existing
`licensing_tenant_entitlement_write_total` counter convention:
- **`billing_webhook_requests_total`** (counter, labeled by response-code class:
  `200`/`401`/`422`/`500`) — mirrors `connectors_webhook_requests_total`'s 1:1 mapping onto a
  response-code table.
- **`billing_signature_failures_total`** (counter) — mirrors
  `connectors_webhook_signature_failures_total`; detection, not prevention.
- **`billing_unmapped_customer_events_total`** (counter, R7) — the alertable "we received an
  event we cannot attribute to any tenant" signal.
- **`billing_stale_event_skipped_total`** (counter, labeled by resulting `status`) — R5's
  staleness guard firing; a trend here indicates real out-of-order delivery volume, not itself
  an error.
- **Reuses `licensing_tenant_entitlement_write_total`** (Decision 5's existing counter,
  `main.ts`'s shape) as its `setLapsed`/`clear` calls' own instrumentation — `billing/` becomes
  this counter's third caller (after `accounts/RegisterAccount`'s `grantTrial` and
  `licensing-admin-cli`'s `setLapsed`/`clear`), labeled `action` exactly as those two already are.
- **Logging.** One structured line per webhook outcome (response code, `paddle_customer_id`,
  derived `status`, whether an entitlement write occurred) — never the raw signature or signing
  secret. `billing_unmapped_customer_events_total` increments are logged at `error` severity
  specifically (R7), matching `spec-licensing.md`'s own convention of logging the row-deletion/
  integrity-tag-mismatch cases at `error` for the same "should be rare in aggregate, alertable
  per-occurrence" reasoning.
- **Alerting** (deployment-configured, no new alerting infrastructure, same posture as every
  other module's own observability section): alert on sustained
  `billing_unmapped_customer_events_total` growth (R7's gap surfacing) and on sustained
  `billing_signature_failures_total` growth (a misconfigured secret, or a spoofing attempt).

### Rollout & Release Safety
- **Migration strategy.** One new table (`billing.paddle_customer`), one new schema
  (`billing`) — a pure addition, no existing table altered, no backfill required, standard
  forward-only migration under `billing/adapters/postgres/migrations` (this repo's per-module
  migration-ownership convention).
- **Kill switch.** `BILLING_ENABLED` (default: enabled in managed mode, absent/inert in
  self-hosted per R8), same `enabledUnlessLiterallyFalse` convention
  `CONNECTORS_WEBHOOK_ENABLED` already establishes. When disabled, both the webhook route and
  `CreateCheckoutSession` return `404`/are never registered — no existence oracle, matching
  `connectors/webhook`'s own posture for its kill switch.
- **No feature flag needed beyond the kill switch above** — there is no gradual-rollout
  dimension (a tenant either has a working "Upgrade" button or doesn't; there's no partial
  state to stage into).
- **Rollback:** disabling `BILLING_ENABLED` (or reverting the deploy) fully reverts new-request
  behavior; `billing.paddle_customer` rows and any `licensing.tenant_state` writes already made
  are unaffected (the same "already-written entitlement state persists regardless of rollback"
  property every other `TenantEntitlementWriter` caller already has).

## UX & Design

- **Design system reuse.** The `packages/admin` "Upgrade" action and plan/status display reuse
  this project's existing `packages/ui` SynthesisUI component set — `ds-button` (Upgrade CTA),
  `ds-card`/`ds-stat` (current plan/status display), `ds-alert` (checkout error state) — no new
  one-off UI pattern, per this repo's own design-system convention (already applied identically
  by `spec-licensing.md`'s own "UX requirements" for its `GetLicenseStatus` display).
- **States.** Loading (`ds-skeleton` while `CreateCheckoutSession` is in flight), error
  (`ds-alert tone="danger"` if checkout creation or the Paddle overlay itself fails, with a retry
  action), and success (redirect back into `packages/admin`, where the existing
  `GetLicenseStatus` display — already built — reflects the new state once the webhook lands).
  There is no separate "processing" state invented here: the interval between checkout completion
  and the webhook landing is a few seconds at most, covered by `GetLicenseStatus`'s own existing
  loading state on next read, not a new polling mechanism.
- **Abandoned checkout.** A tenant who opens the Paddle overlay and closes it without completing
  payment produces no Paddle event and therefore no entitlement change (see Security review,
  "Worst case, checkout creation") — the UI's own state for this is simply returning to
  whatever it showed before the click; no error is shown, since nothing failed. This is stated
  explicitly because it's the one flow-exit that isn't a loading/error/success state at all, and
  a reader could otherwise assume it needs its own handling.
- **Connectivity loss during checkout.** Once the Paddle.js overlay opens, it is Paddle's own
  hosted UI, not this project's — network failures or slow connections *inside* the overlay are
  Paddle's own UX responsibility, out of this PRD's control surface, the same boundary as any
  other vendor-hosted checkout embed. This PRD's own responsibility ends at `CreateCheckoutSession`
  succeeding or failing (already covered by the loading/error states above) and resumes only once
  a webhook lands or doesn't — there is no intermediate "checkout in progress" state this UI needs
  to track.
- **Non-admin (member) view.** `manage 'Billing'` is admin-only (R1) — a `member`-role tenant
  user does not see the "Upgrade" action at all (the same "hide, don't disable-and-explain"
  treatment this project's `packages/admin` already gives every other admin-only action gated by
  a CASL `manage` rule, e.g. API keys, webhook containers). The read-only plan/status display
  (backed by `GetLicenseStatus`, already gated `read 'TenantSettings'` for both roles) remains
  visible to members — only the mutating action is admin-gated, matching the existing
  read-vs-manage split every other `TenantSettings`-adjacent surface in this repo already uses.
- **Content and remediation path.** Mirrors `spec-licensing.md`'s existing UX requirement for the
  `warning`/`disabled` banner: for a `subscription_lapsed` reason, the remediation pointer is now
  concretely actionable — the same "Upgrade"/"Manage billing" entry point this PRD adds, not just
  documentation (closing the "point at the tenant's billing/account management surface" pointer
  `spec-licensing.md`'s UX requirements section left abstract pending this PRD).
- **Accessibility & responsive.** Inherits `packages/ui`'s existing WCAG 2.1 AA baseline and
  `packages/admin`'s existing breakpoints — no new a11y or responsive work, same inheritance
  `spec-licensing.md`'s own UX requirements already claim for its surfaces.
- **Performance as UX.** Opening the Paddle checkout overlay is a client-side Paddle.js call
  (industry-standard pattern) — `CreateCheckoutSession`'s one round-trip is the only new latency
  on the critical path, bounded by NFR/Performance above.

## Stakeholders & Sign-off
- **Owner:** knowhow core/architecture maintainers (same group `spec-licensing.md` and
  `spec-licensing-billing-integration.md` name).
- **Sign-off:** engineering, plus a security-minded read of "Design" (Auth model) and
  NFR/Security before merge, given this is the first module whose write path can move real money
  in each direction (entitling or de-entitling a paying tenant) driven by an external, public
  webhook endpoint. No design/QA/legal review beyond that is required — the UI surface is a
  single button plus a status display, both built from existing, already-reviewed components.
- **Acceptance criterion (whole PRD):** against a real Postgres instance with
  `LICENSING_MODE=managed` and Paddle's sandbox environment: an admin clicks "Upgrade," completes
  a sandbox checkout, and `GetLicenseStatus` reflects `valid` within seconds with no operator
  action; canceling that sandbox subscription in the Paddle dashboard results in
  `GetLicenseStatus` reflecting `warning` (with the correct `disablesAt`) within seconds, again
  with no operator action; reactivating it returns the tenant to `valid` the same way.

## Phases / Units

**Unit 1 — `billing/` module core (must).** `domain`/`app`, `PaddleCustomerStore` +
`billing.paddle_customer` schema (incl. the `SECURITY DEFINER` resolution function), `ReceiveWebhook`
(R2, R3, R4, R5, R6, R7, R9), the `BILLING_*` config namespace (R8, R10), the kill switch. No
external caller yet — independently unit- and integration-testable against a faked
`TenantEntitlementWriter` and a real Postgres instance, the same "buildable ahead of its own
caller" relationship `spec-licensing.md` Phase 2 already had with `accounts/`.
- Depends on: `licensing/`'s existing `TenantEntitlementWriter` port (no change to it).
- Risk: **medium** — the R3/R5 event-derivation and staleness logic is genuinely new business
  logic (unlike `spec-licensing-billing-integration.md`'s CLI, which composed only pre-built
  parts), and is the piece most likely to need real Paddle sandbox traffic to validate fully
  (see Testing).
- Assumption vs. decision:
  - **Decided** (this PRD + the user's own interview answers): in-app self-serve checkout
    linkage via `custom_data` (not sales-assisted/manual linking); wait for Paddle's own dunning
    to conclude before lapsing (not immediate reaction to a single payment failure); derive
    entitlement from subscription `status`, not event `type`; `billing/` is managed-mode only.
  - **Assumption pending validation (A1):** v1 assumes no Paddle-side trial period is configured
    on the checkout price (see "Event → entitlement mapping"'s `trialing` row) — this is a
    Paddle dashboard/product-configuration choice outside this codebase, not something this PRD
    can enforce in code; if a future price does configure a Paddle trial, `trialing`'s
    already-specified no-op behavior degrades gracefully rather than breaking, but the interaction
    hasn't been validated against real Paddle sandbox behavior.
  - **Assumption pending validation (A2):** R7's "unresolvable customer" gap has no manual
    linking tool in v1 (see "Out of scope") — revisit if real operational volume of unmapped
    events ever shows up in `billing_unmapped_customer_events_total`.
- Acceptance criterion: R1–R10 each individually testable per "Testing / Key Scenarios"; the
  full Unit 2 acceptance criterion below additionally exercises this unit end-to-end.

**Unit 2 — Checkout creation + `accounts/`/`packages/admin` wiring (must for R1;
should for the UI).** `CreateCheckoutSession` (`accounts/app` wrapper + `billing/app`
implementation + `billing/adapters/paddle`), the new `manage 'Billing'` CASL rule, the
`packages/admin` Upgrade action and status display.
- Depends on: Unit 1 (the module and its port must exist first).
- Risk: **low** for the backend wrapper (mirrors `IssueApiKey`'s already-proven shape exactly);
  **medium** for the `packages/admin` Paddle.js overlay integration specifically, since it's this
  repo's first client-side third-party payment-widget embed — the one piece of this PRD without a
  direct in-repo precedent to copy.
- Assumption vs. decision: none beyond Unit 1's.
- Acceptance criterion: the "Stakeholders & Sign-off" acceptance criterion above, run end-to-end
  including the `packages/admin` click-through — not just the backend API in isolation.

Not split further: a `CreateCheckoutSession` with no receiver to catch its resulting webhooks
would let a tenant pay Paddle with no corresponding entitlement change — deliberately not
independently shippable ahead of Unit 1.

## Security review

One pass across the new trust boundaries this PRD introduces (two: the checkout-creation call,
and the webhook receiver — different in kind from each other):

- **`CreateCheckoutSession` — who can trigger it, with what input:** any authenticated tenant
  admin (CASL `manage 'Billing'`), the identical trust boundary as every other admin-only
  `accounts/adapters/http` mutation. Input is nothing more than the caller's own already-resolved
  `tenantId` (never client-supplied — the standard `spec-tenancy.md`/`spec-identity.md`
  "never caller-supplied" rule, applied here to `CreateCheckoutSession` exactly as it already is
  to every other session-scoped `accounts/` mutation).
- **Webhook receiver — who can trigger it, with what input:** anyone on the public internet can
  `POST` to the URL, but R2's signature check means only possession of the signing secret (held
  only by Paddle and by this deployment's own `BILLING_*` config) produces a request the receiver
  will act on. Input is a Paddle-shaped JSON payload; R3 only ever reads a closed, typed set of
  fields (`data.status`, `data.customer_id`, `custom_data.tenant_id`, `occurred_at`) — no
  free-text field is ever passed to a query or persisted verbatim.
- **Worst case, checkout creation:** an admin accidentally starts a duplicate checkout — no
  entitlement changes until Paddle actually confirms payment via a signature-verified webhook, so
  this path alone can never grant entitlement by itself.
- **Worst case, webhook receiver:** a forged or replayed webhook. Forgery is closed by R2's
  signature check (the same bar `spec-webhook-connector.md`'s own HMAC option and
  `spec-licensing.md`'s phone-home response signing already hold vendor-originated payloads to).
  Replay of a *genuine, previously-processed* event is a no-op by R5's staleness guard. The
  residual worst case — Paddle's own signing secret is compromised — is out of this PRD's control
  surface entirely (the same "vendor-side compromise is not this module's threat model" boundary
  `spec-licensing.md`'s own phone-home design already accepts for its counterpart vendor
  endpoint); mitigated operationally by secret rotation, not a code-level control.
- **Injection classes:** none added — `PaddleCustomerStore` uses parameterized queries exactly
  like every other adapter in this codebase; no raw SQL.
- **Secrets handling:** the Paddle API key, webhook signing secret, and client-side token are all
  `BILLING_*` Doppler-sourced composition-root constants (per "Environment" in `CLAUDE.md`) —
  none logged; only the client-side token is ever sent to a browser, by design (see NFR/Security).
- **Cross-tenant/PII exposure:** `billing.paddle_customer` is `FORCE ROW LEVEL SECURITY`-scoped
  exactly like `licensing.tenant_state`; the webhook path's pre-context lookup uses the same
  `SECURITY DEFINER`-function pattern `identity/`'s and `licensing/`'s own bootstrap paths already
  establish, never a raw cross-tenant `SELECT`. No PII beyond an opaque vendor customer id is ever
  stored (see Privacy/Compliance).
- **Resource exhaustion:** the webhook route has no per-caller rate limit in v1 (unlike
  `connectors/webhook`'s per-token bucket) — there is exactly one legitimate caller (Paddle) and
  R2's signature check rejects everything else cheaply before any Postgres work happens; a
  dedicated rate limit is deferred as unnecessary defense-in-depth rather than omitted by
  oversight, revisit if `billing_signature_failures_total` ever shows sustained abuse traffic.

## Compatibility & rollout

No existing API, schema, or config contract changes to any other module. `TenantEntitlementWriter`
(`licensing/`), `licensing.tenant_state`'s schema, and `spec-accounts.md`'s existing CASL/HTTP
conventions are all consumed exactly as they exist today — this PRD adds a new caller and a new
module, not a new shape to anything already shipped. Rollout is additive: merging both units makes
checkout and automated entitlement tracking available; nothing existing changes behavior until an
admin explicitly clicks "Upgrade" for the first time.

## Testing / Key Scenarios

Pyramid levels per `docs/rules/rule-testing.md` (unit = majority, ports faked; integration = few,
real Postgres + a mocked Paddle HTTP endpoint for signature/API-shape contract tests; e2e =
fewest, full receiver process against a real signed payload).

1. **Happy path — checkout to `valid`.** *(R1, R3, R6 — unit against faked `PaddleClient`/
   `TenantEntitlementWriter`, plus one e2e)* Given an admin with no existing
   `billing.paddle_customer` row, when `CreateCheckoutSession` is called, then `PaddleClient` is
   invoked with `custom_data.tenant_id` set and no `customer_id`. Given a subsequent
   `subscription.activated` webhook for that same `tenant_id` (via `custom_data`) with
   `status: "active"`, when the receiver processes it, then a `billing.paddle_customer` row is
   created, `TenantEntitlementWriter.clear` is called once, and `last_event_occurred_at` is set.
2. **Lapse and recovery.** *(R3, R4, R5 — unit)* Given an existing mapping with `last_status:
   "active"`, when a `subscription.paused` webhook arrives with a newer `occurred_at`, then
   `setLapsed(tenantId, "subscription_lapsed", occurredAt)` is called once with the event's own
   timestamp. When a later `subscription.activated` webhook arrives with a still-newer
   `occurred_at`, then `.clear()` is called once.
3. **Payment failure alone never lapses.** *(R4 — unit)* Given `transaction.payment_failed` or
   `subscription.past_due` arrives, when the receiver processes it, then neither
   `setLapsed` nor `clear` is called, and the event is logged.
4. **Out-of-order delivery is a no-op.** *(R5 — unit)* Given a mapping with
   `last_event_occurred_at = T2`, when a webhook with `occurred_at = T1` (T1 < T2) arrives, then
   no entitlement write occurs, `last_event_occurred_at` is unchanged, and the response is still
   `200`.
5. **Duplicate delivery is a no-op.** *(R5 — unit)* Given a mapping with `last_event_occurred_at
   = T1`, when a webhook with `occurred_at = T1` (an exact redelivery) arrives, then no
   entitlement write occurs.
6. **Bad signature is rejected before any state read.** *(R2 — unit)* Given a payload whose
   `Paddle-Signature` doesn't verify (wrong secret, tampered body, or `ts` outside tolerance),
   when the receiver processes it, then the response is `401`, and neither
   `PaddleCustomerStore` nor `TenantEntitlementWriter` is ever called.
7. **Unresolvable customer is acknowledged and alerted, never retried forever.** *(R7 — unit)*
   Given a webhook for a `customer_id` with no existing mapping and no `custom_data.tenant_id`
   on the payload, when the receiver processes it, then the response is `200`,
   `billing_unmapped_customer_events_total` increments, and an `error`-level log line is emitted
   — no entitlement write, no row created.
8. **Lazy mapping creation from `custom_data`.** *(R6 — unit)* Given a webhook for a
   `customer_id` with no existing mapping but a valid `custom_data.tenant_id`, when the receiver
   processes it, then a `billing.paddle_customer` row is created for that tenant before R3/R5
   are applied.
9. **Existing customer reused on repeat checkout.** *(R1 — unit)* Given a tenant with an existing
   `billing.paddle_customer` row, when `CreateCheckoutSession` is called again, then
   `PaddleClient` is invoked with that row's `paddle_customer_id` set.
10. **A `member`-role caller cannot create a checkout session.** *(R1, UX/"Non-admin view" — unit,
    mirroring `spec-webhook-connector.md`'s own CASL-denial scenario for `CreateWebhookContainer`)*
    Given a caller whose resolved `role` is `member`, when `CreateCheckoutSession` is invoked,
    then the CASL check fails before `PaddleClient` is ever called, and the typed `Forbidden`
    error maps to `accounts/adapters/http`'s existing `403` response — no draft transaction is
    created on Paddle's side for a denied request.
11. **Self-hosted mode never wires this module.** *(R8 — unit/integration, mirroring
    `spec-licensing.md`'s own build-variant test)* Given a self-hosted build, when the
    composition root wires dependencies, then no `billing/` class is constructed and the webhook
    route is never registered.
12. **RLS actually blocks cross-tenant reads.** *(Tenancy — integration, real Postgres)* Given
    two tenants each with a `billing.paddle_customer` row, when a query runs under one tenant's
    `SET LOCAL app.tenant_id`, then only that tenant's row is visible — the standard
    `spec-tenancy.md`-required RLS proof every tenant-owning module's own integration suite
    already includes.
13. **`billing.resolve_paddle_customer` resolves before tenant context exists.** *(Tenancy —
    integration, real Postgres)* Given `app.tenant_id` is unset, when
    `billing.resolve_paddle_customer(customerId)` is called for a known customer, then it returns
    the correct `tenant_id` — the pre-context bootstrap path (mirrors
    `identity.resolve_webhook_token`'s own integration test).
14. **Kill switch.** *(Rollout — integration, boot-time route registration, mirroring
    `CONNECTORS_WEBHOOK_ENABLED=false`'s existing test)* Given `BILLING_ENABLED=false`, when a
    caller POSTs to the webhook URL or calls `CreateCheckoutSession`, then both return `404`
    with no distinguishable module-level error.
15. **Full round trip against Paddle's sandbox.** *(Acceptance criterion in "Stakeholders &
    Sign-off" — e2e, the one genuinely new external-dependency test class this PRD introduces)*
    Given a real Paddle sandbox account and a real Postgres instance with
    `LICENSING_MODE=managed`, when an admin completes checkout → subscription pauses/cancels in
    the Paddle sandbox dashboard → subscription reactivates, then `GetLicenseStatus` reflects
    `valid` → `warning` → `valid` at each step within seconds, with no operator action — the only
    scenario in this PRD that validates real Paddle behavior (webhook shape, `custom_data`
    propagation, `status` values) rather than a faked/mocked approximation of it, and therefore
    the one most worth re-running whenever Paddle's own webhook contract changes.

## Open Questions (carried forward, not resolved by this PRD)

- **Manual customer-linking tool for the unresolvable-customer gap (R7/A2).** No v1 command
  exists to hand-link a Paddle customer with no `custom_data.tenant_id` to a tenant after the
  fact; today that requires a direct database edit, mirroring the exact gap
  `spec-licensing-billing-integration.md` closed for `setLapsed`/`clear` directly. Revisit if
  `billing_unmapped_customer_events_total` shows real volume.
- **Paddle-side trial periods (A1).** Whether any Paddle price ever configured for checkout
  should carry a Paddle-native trial period (interacting with `knowhow`'s own `grantTrial`
  mechanism) is a product/pricing-configuration question outside this codebase — v1 assumes no,
  and degrades gracefully (a no-op) if that assumption is later violated, but the interaction is
  unvalidated against real Paddle sandbox behavior until Unit 1's sandbox testing (scenario 14)
  actually exercises it.
- **Paddle Customer Portal / self-serve plan management** — deferred (see Scope, "Out of
  scope"); revisit once there's a concrete need for in-app cancellation/plan-change beyond
  linking out to Paddle's own portal.
- **A rate limit on the webhook receiver** — deferred as unnecessary defense-in-depth given R2's
  signature check (see Security review, "Resource exhaustion"); revisit if abuse traffic is ever
  observed.

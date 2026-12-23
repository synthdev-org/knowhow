# Generic Incoming Webhook Connector — Technical PRD

**Status: decided (2026-08-03), amended (2026-08-05), further amended (2026-08-08) by
`docs/specs/spec-connector-health.md` (Decision log #23 — applied), and further amended
(2026-08-12) by `docs/plans/plan-webhook-completion.md` — this spec's three deferred/open items
(HMAC signature verification, batch payloads, manifest reconciliation) are now decided AND
**implemented**; see decision log entries #24–26, the "Optional HMAC signature verification" and
"Deletion correctness" sections (updated in place), and the new "Alerting" subsection.** **Owner:** knowhow core/architecture
maintainers, since this spec carries
an equivalent security/operability surface (a public HTTP endpoint gated only by token
resolution). All four original open questions are resolved — see "Open questions — RESOLVED" and
the decision log. Required amendments to other specs are listed at the end and are **applied**
(2026-08-03). A second, narrower amendment batch closing PRD-review build-readiness gaps —
success metrics, implementation sequencing, rollout/observability/privacy requirements, a
management-call error taxonomy, and a rewritten testing-plan acceptance layer — was applied
2026-08-05; see decision log entries #15–22 and the sections they reference for what changed and
why. This spec turns `spec-connectors.md`'s explicitly-deferred non-goal into a concrete
design: "Webhook/push ingestion. MVP is pull-based polling; push is listed post-MVP in
`spec-indexing.md` and the SPI below is shaped so push can be added without breaking pull (a
webhook handler becomes another producer of the same `SyncEvent`s)." It implements within
`spec-modules.md`/`docs/rules/architecture.md`'s boundaries and extends `spec-connectors.md`
rather than re-deciding it.

**Prior art:** `spec-connectors.md`'s four v1 connectors (confluence/slack/github/code) and its
microkernel pattern — this spec reuses that kernel rather than building a parallel one;
`spec-identity.md`'s pluggable credential-adapter axis — this spec adds a credential variant
rather than building a parallel token store; and, externally, the receiving-side design of
Slack incoming webhooks / Zapier catch hooks (token-in-URL as the baseline credential,
optional signing as an upgrade).

## Problem statement

Users increasingly automate with no-code tools (Zapier is the motivating example, but Make,
n8n, custom scripts, and anything else that can fire an HTTP POST all qualify) that have no
polling API of their own to write a pull `Connector` against. There's currently no ingestion
path that lets a tenant "point their tool at a URL" — every existing connector is pull-based
against one source's specific API.

## Goals

- **Generic.** Works for any tool that can POST JSON over HTTPS — no Zapier-specific code, no
  per-vendor branching.
- **Reuses the kernel.** Delivery-to-indexing, retry/backoff, per-document failure isolation,
  and fact-context default attachment come from `connectors/runtime`, unchanged — this connector
  adds one new entry point into that machinery, not a second implementation of it.
- **Reuses the credential machinery.** Token storage, hashing, resolution-before-tenant-context,
  and revocation come from `identity/` — this connector adds one credential variant, not a
  second credential store (decision 1).
- **Self-serve.** A tenant admin creates a webhook container (URL token + field mapping +
  fact-context defaults) **through the management plane at runtime** — no code change, no
  deploy, no operator involvement. This deliberately differs from the pull connectors'
  composition-root config (see "Container config" for why the YAML model cannot work here).
- **Durable acknowledgement.** A `202 Accepted` means knowhow has durably taken responsibility
  for the event — a subsequent crash or transient indexing failure must not lose it.
- **Tenant- and container-correct**, same as every other connector (`spec-tenancy.md`).

**Success metrics (2026-08-05 addition — closes a PRD-review gap; see decision log #15).** The
goals above are properties, not measurements — this subsection is what "shipped successfully"
means, checkable independent of any one implementation:

- **Durability:** zero acked (`202`) events lost to a crash, verified by an integration test
  asserting a killed-and-restarted drain loop still delivers every row (`spec-connectors.md`'s
  at-least-once guarantee, made measurable here rather than only asserted qualitatively).
- **Ack latency:** p99 time from request received to `202` returned (durable inbox write
  committed) under **300ms** at the default rate-limit ceiling (120 burst/token) — the receiver
  does no synchronous indexing work, so this bounds the credential-resolution + validation +
  inbox-insert path only, not the full ingest pipeline.
- **Drain lag:** p99 time from inbox insert to successful delivery under **60 seconds** under
  normal indexing load — the operational number "Observability" below alerts against.
- **Onboarding friction (v1-honest target):** creating a working container (`CreateWebhookContainer`
  → `IssueWebhookToken` → first successfully mapped event) requires no source code change and no
  deploy — already true structurally (see "Self-serve" above) — and, until the admin UI ships (see
  "Current gap"), no more than one support-engineer-assisted session per container. This is
  deliberately the *current*, backend-only-surface target, not the eventual self-serve
  experience's target, which is out of scope until that UI exists.

## Non-goals

- **Deletion-sweep parity with pull connectors.** No generic "enumerate everything currently at
  the source" capability exists for an arbitrary webhook sender — see "Deletion correctness."
- **A mapping/transform DSL beyond simple field paths.** No scripting, no expressions, no
  arbitrary code execution against inbound payloads — an injection surface with no v1
  justification. The `fieldMapping` grammar is deliberately closed (see "Field mapping").
- **Managing the caller's automation.** Knowhow owns the receiving side only; what Zapier/Make/
  etc. do upstream of the POST is out of scope. This includes never publishing a knowhow entry
  in Zapier's App Directory or an IFTTT Service — every caller uses that tool's own generic
  outbound-webhook action against the URL knowhow gives it (see "Exposing the endpoint to a
  caller's automation").
- **Delivery ordering guarantees beyond what HTTP itself provides.** Zapier doesn't guarantee
  ordered delivery either, so this connector doesn't promise to recover ordering it never had.
  (The runtime does serialize *its own* delivery per container — see "Durable inbox" — but
  concurrent POSTs racing each other at the caller is the caller's ordering, not ours.)
- **Batch payloads in v1** — since implemented (2026-08-12, decision log #25,
  `docs/plans/plan-webhook-completion.md` Phase 1): a top-level array body fans out to N inbox
  rows via N `IngestPushEvent` calls, all-or-nothing (one bad item `422`s the whole request,
  enqueues nothing), on-by-default (`CONNECTORS_WEBHOOK_BATCH_ENABLED`, default enabled — an
  intended fix for existing containers, not a regression) with a deployment-level item cap
  (`CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS`, default 100). See "Optional HMAC signature
  verification" for HMAC's own since-implemented status (decision 2).
- **Per-event fact-context from the payload.** `scopes`, `trust_tier`, and `sensitivity` come
  from container config only — never from the inbound body. `spec-fact-context.md` axis 4's
  rule ("never LLM-assigned" and never code-assigned — it's configuration) applies with extra
  force here, where the payload author is an arbitrary external tool: a caller must not be able
  to escalate its own trust tier or lower a document's sensitivity by posting fields.

## Design

### Where it fits

A new module, `connectors/webhook/`, a fifth connector-family module beside confluence/slack/
github/code — but structurally different from them: it does **not** implement the `Connector`
SPI (`fetchChanges`/`fetchAll`), because there is nothing to poll. Instead:

- `connectors/runtime/app` gains one new use case, **`IngestPushEvent`**, plus a drain loop
  (below), reusing the same delivery-to-indexing, fact-context default attachment,
  retry/backoff, and per-document failure isolation that `RunDueSyncs` already provides
  (`spec-connectors.md`, "The runtime (kernel) responsibilities," items 3–6) — but skipping
  scheduling (item 1) and cursor persistence (item 2), since a push event has neither a
  schedule nor a cursor.
- `connectors/webhook/adapters/http` is the receiver: normalizes the request into a
  `Credential`, resolves it through `identity/` (decision 1), maps the body to a `SyncEvent`,
  and calls `IngestPushEvent`. It owns no indexing logic itself, same separation
  `spec-connectors.md` draws between connectors and the runtime.

```
connectors/webhook ──implements nothing──▶  (no Connector SPI — push, not pull)
connectors/webhook ──resolves via──▶  identity/ (IdentityResolver, webhook_token credential)
connectors/webhook ──calls──▶  connectors/runtime/app.IngestPushEvent
connectors/runtime  ──calls──▶  indexing/app   (IndexDocument, DeleteDocument — unchanged)
```

Module shape, per `docs/rules/architecture.md`'s directory template:

```
connectors/webhook/
  domain/     WebhookContainer entity (fieldMapping, format, fact-context defaults, status);
              FieldMapping value object + PayloadMapper domain service (pure: JSON body in,
              SyncEvent-or-typed-mapping-error out); WebhookContainerStore port (driven, this
              module's own Postgres adapter implements it); WebhookContainerAdmin port
              (driving — accounts/'s management plane calls in, exactly as it calls
              identity/'s ApiKeyIssuer/Lister/Revoker today): create/update/disable, backing
              the three app-layer use cases below.
  app/        ReceiveWebhook (the request-path use case); CreateWebhookContainer,
              UpdateWebhookContainer, DisableWebhookContainer (implement WebhookContainerAdmin;
              accounts/app's thin wrappers call straight through — connectors/webhook holds no
              authorization logic of its own, per the same division identity/ already draws).
  adapters/
    http/     the receiver endpoint: POST /webhooks/incoming/{webhookToken}. Rate limiting,
              size/content-type enforcement, Credential normalization live here.
    postgres/ webhook_container persistence (RLS, resolve-then-acquire per spec-tenancy.md).
```

### Auth — the webhook token is an `identity/` credential (decision 1)

**Resolved: webhook-token → tenant resolution lives in `identity/` as a new credential
adapter,** not as a bespoke lookup inside `connectors/webhook`. `spec-identity.md` exists
precisely to prevent "two parallel identity systems that drift, duplicate the tenant-status
check, and each have to get [the rules] right independently" — and a bespoke webhook token
store would need every property `identity/`'s store already has: hashed-at-rest storage,
constant-time lookup, a `SECURITY DEFINER` resolution path that works before any tenant
context exists, RLS on the management path, revocation via `status`, and issue/revoke ports
for the `accounts/` management surface. Rebuilding all of that beside `identity/` is exactly
the drift that spec was written to prevent. The counter-argument in the original open question
— "the caller here is a container config, not a `Principal`" — is answered by the wiki
precedent: `identity/` already authenticates a non-person ingress (`wiki_request`) and already
tolerates per-adapter asymmetry in where `Principal` fields come from ("deliberate and
honest: the two credential models genuinely differ").

Concretely, `identity/` gains:

- A new `Credential` variant: `{ kind: 'webhook_token'; token: string }`.
- A new resolver, `WebhookTokenResolver`, implementing the same `IdentityResolver` port with
  the same skeleton (store lookup → `TenantResolver` usability gate → `Principal`).
- A new table, `identity.webhook_token`, same shape and rules as `identity.api_key`:

```sql
CREATE TABLE identity.webhook_token (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,     -- strong hash of the URL token; never the token itself
  container_id  UUID NOT NULL,             -- the webhook_container this token feeds (application-
                                           -- level reference; webhook_container is another
                                           -- module's data, so no FK — rule 11)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);
```

  Base-table RLS for the management path + a `SECURITY DEFINER`
  `identity.resolve_webhook_token(hash BYTEA)` for the resolution path, verbatim the pattern
  `spec-identity.md`'s "resolution-time subtlety" section fixes. Pinned to the default pool,
  never `db_target`-routed, for the same bootstrapping reason.
- Three narrow management ports mirroring the API-key trio `spec-accounts.md` already uses:
  `WebhookTokenIssuer` / `WebhookTokenLister` / `WebhookTokenRevoker`. The raw token is shown
  once at issuance and is unrecoverable afterward, same as API keys.

The resolved `Principal` for this variant: `tenantId` from the row, `subject` =
`webhook:{container_id}`, `accessLevel` stamped as the fixed floor `'public'`. The
`accessLevel` is **populated but never consumed**: the push path builds no `query_context` and
runs no query — stamping the least-privilege floor is defense in depth, not a live
authorization decision, and is documented as such rather than pretending the field is
meaningful for an ingestion credential. This is the same honest-asymmetry posture as the wiki
adapter.

The token *is* the credential — a URL path segment
(`POST /webhooks/incoming/{webhookToken}`) is the lowest common denominator every candidate
tool supports, including plain "Webhooks by Zapier," which can't set custom headers or compute
a signature. Token requirements: ≥ 128 bits of entropy from a CSPRNG (e.g. 32 base62 chars),
generated server-side at issuance, never logged (the receiver must redact the path segment in
access/error logs), and only ever transported over TLS.

The token resolves both `tenantId` and (via `subject`) the container — never caller-supplied,
same rule `spec-mcp-server.md` and `spec-identity.md` already apply to `tenant_id`/
`access_level`.

### Token rotation (decision 4)

**Resolved: overlap-during-rotation ships on day one** — because it is structurally free, not
because it's urgent. `identity.webhook_token` is many-rows-per-container by construction (the
unique key is `key_hash`, not `container_id`), so "rotation" is not a special mechanism: issue
a new token for the container, repoint the caller's automation at the new URL, revoke the old
token once `last_used_at` on the old row goes quiet. Two (or N) tokens being briefly active
for one container requires zero additional code. The alternative — a single-active-token
constraint — would have to be *added*, and would force every rotation into a
guaranteed-dropped-events window while a human edits the Zap, which for an ingestion feed
means silent data loss into the KB. `last_used_at` (already best-effort-touched by
`identity/`'s resolve path) is the operator's cutover-confidence signal. No cap on active
tokens per container; the management lister surfaces them with `last_used_at` so stale ones
are visible and prunable.

**Recovery from a lost or leaked token (2026-08-05 addition — closes a PRD-review gap; see
decision log #22).** A lost token has no recovery *of the same token* — it is unrecoverable after
issuance by design (same rule as API keys). The recovery path is issuance, not retrieval: call
`IssueWebhookToken` again for the affected container, repoint the caller's automation at the new
URL, then `RevokeWebhookToken` the old one once `last_used_at` confirms cutover — mechanically
identical to planned rotation above, not a separate procedure. For a *leaked* (not merely lost)
token, the same steps apply but the revoke should happen immediately rather than waiting for
cutover confirmation — accepting a brief ingestion gap over a longer exposure window, an explicit
trade-off stated here because the planned-rotation description above didn't cover the incident
case.

### Container config — DB-backed, management-plane-managed

The pull connectors' composition-root YAML model **cannot** satisfy the self-serve goal: on
managed SaaS hosting, tenants register
themselves through `accounts/` and never have access to deployment config, and even
self-hosted, "point Zapier at a URL" loses most of its value if it requires an operator config
edit and a restart. So webhook containers follow the **API-key model, not the YAML model**:
created and edited at runtime through management-plane use cases, gated by `accounts/`'s
admin CASL rules, persisted in a table this module owns.

`connectors/webhook/` owns `webhook_container` (rule 11 — sole writer/reader):

```sql
CREATE TABLE webhook_container (
  tenant_id     UUID NOT NULL,             -- +RLS, verbatim per spec-tenancy.md decision 1
  id            UUID NOT NULL DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,             -- human label, shown in management UI
  field_mapping JSONB NOT NULL,            -- the dot-path mapping, validated at write time
  format        TEXT NOT NULL CHECK (format IN ('markdown','plaintext','html')),
  scopes        TEXT[] NOT NULL,           -- fact-context defaults, same contract as every
  trust_tier    INT NOT NULL,              -- other connector (spec-fact-context.md,
  sensitivity   TEXT NOT NULL,             -- "population at ingest")
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
```

Notes:

- **`format` is fixed at config time** (`markdown` | `plaintext` | `html`, the same
  `DocumentFormat` enum as the SPI minus `code`/`thread`, which are pull-source-specific) —
  arbitrary payloads don't self-describe their format the way a source-specific API response
  does.
- **Validation moves from boot time to write time.** Pull connectors fail fast at composition-
  root startup; a runtime-created container gets the equivalent guarantee at
  `CreateWebhookContainer`/`UpdateWebhookContainer`: mapping paths syntactically valid,
  required mappings present (`sourceId`, `content`), `scopes` non-empty, `trust_tier`/
  `sensitivity` in range — rejected at the management call, never discovered at first POST.
- **Trust default: 3 (informal)**, same reasoning as `slack/` — an arbitrary automation feed
  is closer to chat than to an official curated space. Overridable per container like every
  other connector. Sensitivity defaults to `internal`, safe by construction, never inferred.
- The receiver looks the container up *after* `identity/` has resolved the tenant, so this
  table needs no bootstrap exception: standard resolve-then-acquire + `SET LOCAL
  app.tenant_id`, exactly like `connector_sync_state`.
- Disabling a container (`status = 'disabled'`) makes the receiver return `401` for its tokens
  (indistinguishable from a bad token, per the no-information rule) without revoking them —
  the pause switch, distinct from revocation.

### Management-call error taxonomy (2026-08-05 addition — closes a PRD-review gap; see decision
log #20)

This section previously said write-time validation is "rejected at the management call" without
specifying the shape. Resolved: these calls carry no taxonomy of their own — they reuse
`accounts/adapters/http`'s existing shared error contract verbatim
(`packages/accounts/src/adapters/http/contract.ts`'s `ErrorResponse { error: string; field?:
string }`, and the existing `ValidationError` → `{status: 400, body: {error: "validation_failed",
field: error.field}}` mapping every other mutating `accounts/adapters/http` endpoint already uses
— invitations, API keys, password reset). This is a deliberate consequence of "Where it fits"'s
existing design: `accounts/app`'s wrappers are thin pass-throughs holding no authorization or
validation logic of their own, so their error surface is `accounts/adapters/http`'s, not a new
one this module defines.

Concretely, for the six management calls (`CreateWebhookContainer`/`UpdateWebhookContainer`/
`DisableWebhookContainer`/`IssueWebhookToken`/`ListWebhookTokens`/`RevokeWebhookToken`):

| Failure | Status | Body |
|---|---|---|
| Zod schema rejects the request shape, or a domain `ValidationError` is thrown (bad mapping path, empty `scopes`, out-of-range `trust_tier`/`sensitivity`, per "Container config") | `400` | `{"error":"validation_failed","field":"<offending field>"}` |
| Caller lacks `manage WebhookContainer`/`manage WebhookToken` (CASL) | `403` | `{"error":"forbidden"}` |
| Referenced `container_id`/token `id` doesn't exist for this tenant | `404` | `{"error":"not_found"}` |
| No accounts session (same as every other management-plane call) | `401` | `{"error":"unauthenticated"}` (`AccountsAuthError`, unchanged) |

No new error type is introduced in `connectors/webhook/domain` beyond the existing `PayloadMapper`
mapping errors (which are receiver-path, not management-path, and already fully specified in
"Field mapping").

### Field mapping

`field_mapping` is a closed, non-Turing grammar — dot-separated segments, each either an
object key or a non-negative integer array index (`data.items.0.body`). No wildcards, no
filters, no functions, no fallbacks. Example:

```json
{
  "sourceId": "data.id",
  "title": "data.subject",
  "content": "data.body",
  "sourceUrl": "data.permalink",
  "assertedAt": "data.updated_at",
  "eventTypePath": "event"
}
```

Resolution and coercion rules (normative — these are the `422` boundary):

- `sourceId` (required): resolved value must be a string or number; numbers are stringified
  (no-code tools routinely emit numeric ids). Max 512 chars after coercion. Missing/other
  types → `422`.
- `content` (required): must resolve to a string. Missing, or resolving to an object/array/
  number → `422`. (Deliberately no implicit JSON-stringification of objects — that silently
  indexes garbage; the caller should map a real text field.)
- `title`, `sourceUrl` (optional): string or number → coerced string; absent or `null` → null;
  other types → `422`.
- `assertedAt` (optional): if the mapping is configured **and the field is present**, it must
  parse as ISO-8601 → else `422` (present-but-garbage is an actionable caller bug). If the
  mapping is unconfigured **or the field is absent**, default to **receipt time** — unlike the
  other four connectors, this one can't assume the source supplies a reliable event timestamp,
  so it declares its `assertedAt` rule at the container-config level rather than in code.
- `eventTypePath` (optional): points at a field whose value is `"upsert"` or `"delete"`. If
  unset, absent, or unrecognized, the event defaults to `"upsert"` — most no-code tools can't
  easily emit a custom field per trigger type, so the common case (upsert-only) must work with
  zero configuration on the caller's side. A `"delete"` event requires only a resolvable
  `sourceId`; the `content` requirement is waived for deletes.
- Everything in the body not reached by a mapping is ignored (not stored, not indexed, not
  passed through as metadata — least surprise, least data-retention surface).

The mapper is a pure domain service (`PayloadMapper`) — JSON in, `SyncEvent` or a typed
mapping error out — which is where the bulk of this module's unit tests live.

### Exposing the endpoint to a caller's automation

There is no knowhow entry in Zapier's App Directory and no published IFTTT Service —
deliberately, per Goals ("no Zapier-specific code, no per-vendor branching") and Non-goals
("Managing the caller's automation" is out of scope). Every caller, regardless of tool, is
pointed at the same generic receiver, using that tool's own generic outbound-webhook action.
What follows is the setup flow this connector must actually support end to end, not just the
wire format the receiver accepts.

**URL construction — one fixed hostname for every tenant.** Unlike `wiki/`'s ingress (which
resolves *which tenant* from a subdomain/path prefix, per `spec-wiki.md`), the webhook receiver
resolves everything — tenant and container alike — from the token itself (decision 1). This
means the receiver needs no per-tenant routing at the HTTP layer: every container's URL has
the shape

```
https://{deployment-host}/webhooks/incoming/{webhookToken}
```

with the same `{deployment-host}` for every tenant on a given deployment (self-hosted: the
operator's own domain; managed SaaS: one shared host, e.g. `api.knowhow.<tld>`). Only the path
segment varies per container — a direct consequence of token-based rather than
ingress-key-based resolution, and worth stating normatively since it means this endpoint needs
no DNS/subdomain provisioning step per tenant, unlike the wiki.

**Setup flow (management plane → external tool):**

1. Admin calls `CreateWebhookContainer` (via `accounts/`'s management-plane use cases, gated by
   the `manage WebhookContainer` CASL rule) — supplies this feed's `fieldMapping`, `format`,
   and fact-context defaults (`scopes`, `trust_tier`, `sensitivity`).
2. Admin calls `IssueWebhookToken` for that container (gated by `manage WebhookToken`) — the
   raw token is returned **once**, in that response, and is unrecoverable afterward (same rule
   as `identity/`'s API keys, and the same reason `WebhookTokenLister` never exposes it). The
   caller assembles the full URL from the returned token plus the deployment's fixed host.
3. That URL is pasted into the external tool's own generic webhook action — none of these
   require any knowhow-specific setup on the tool's side:
   - **Zapier:** the built-in **"Webhooks by Zapier"** app → action **"POST"** (or "Custom
     Request"). Set the URL to the value from step 2, Payload Type to `json`, and map whichever
     upstream Zap step's fields into a JSON body.
   - **IFTTT:** the built-in **"Webhooks"** service → action **"Make a web request"**. Set the
     URL, Method to `POST`, Content Type to `application/json`, and a JSON Body built from the
     applet's own ingredients (`{{Value1}}`, `{{Value2}}`, …).
   - **Make, n8n, or a custom script:** the identical pattern — any tool with a generic "make an
     HTTP POST" action works the same way; nothing in the receiver distinguishes one caller
     tool from another (the whole point of "Generic" in Goals).
4. `fieldMapping` (step 1) is configured to match whatever body shape was typed into the tool in
   step 3 — this is inherently a two-sided setup, since the JSON body built inside Zapier/IFTTT
   and the dot-paths configured in `fieldMapping` must agree with each other. Any admin-facing
   documentation for this connector must present both sides together, not separately, or the
   two will drift and every event will fail mapping (`422`) until someone notices.

**Current gap — no admin-facing UI ships with this spec.** Steps 1–2 above are backend use
cases only; `spec-accounts.md`'s Non-goals explicitly scope out any HTTP/UI transport in v1
("a management API and any admin UI... are separate, later work"). Until that transport exists,
exposing a container to a real tenant means invoking these use cases directly — internal
tooling, a script, or a support-engineer-assisted flow — rather than a tenant self-serve screen.
Building "create webhook feed → configure field mapping → copy URL → rotate/revoke" as an
actual UI is a natural follow-on once `accounts/` gains a real management transport, mirroring
how `wiki/`'s display app was built as a separate, later effort once `spec-wiki.md` was
accepted. This spec's self-serve **goal** is satisfied at the port/use-case level (no code
change or deploy is needed to onboard a new feed); the self-serve **experience** — a tenant
admin doing this themselves, with no engineer in the loop — is not yet built.

### Request flow

```
Zapier (or any HTTP-capable tool)
  │  POST /webhooks/incoming/{webhookToken}        (TLS only; JSON body)
  ▼
connectors/webhook/adapters/http
  │ 1. enforce method/content-type/size caps; per-token rate limit        → 405/415/413/429
  │ 2. normalize → Credential{kind:'webhook_token'} → IdentityResolver.resolve
  │      unauthenticated | tenant_unusable | container disabled           → 401
  │ 3. load webhook_container (tenant context now set)                    → fieldMapping,
  │                                                                          format, defaults
  │ 4. PayloadMapper: JSON body → SyncEvent (upsert SourceDocument | delete sourceId)
  │      structural mapping failure                                       → 422 + error body
  ▼
connectors/runtime/app.IngestPushEvent(tenantId, containerRef, event)
  │ 5. durably persist to the push inbox                                  → 202 Accepted
  ▼
connectors/runtime drain loop (async, per-container serialized)
  │ reuses: fact-context defaults, retry/backoff, per-document failure isolation
  ▼
indexing/app: IndexDocument / DeleteDocument   (identical call as the poll path)
```

Everything actionable by the caller (auth, shape, limits) fails **synchronously, before the
ack**; everything that is knowhow's own problem (indexing/db health) happens **after** the
ack and is retried by the kernel.

### Durable inbox — what `202` means (new decision, closing a gap in the draft)

The draft said "downstream failure → `202` regardless — retried by the runtime's own backoff"
without saying where a not-yet-indexed event *lives* during that retry. For pull connectors
the answer is "nowhere — the cursor didn't advance, we'll re-fetch"; push has no re-fetch, so
an acked-but-unindexed event held only in memory is lost on crash. **Resolved: `IngestPushEvent`
persists the mapped event to a durable inbox before the `202` is returned; a kernel drain loop
delivers from the inbox to `indexing/app` with the existing retry/backoff policy.**

`connectors/runtime/` owns the table (it is the durable half of the kernel's at-least-once
promise, source-generic like `connector_sync_state`):

```sql
CREATE TABLE connector_push_inbox (
  tenant_id       UUID NOT NULL,           -- +RLS, verbatim per spec-tenancy.md
  id              UUID NOT NULL DEFAULT gen_random_uuid(),
  source          TEXT NOT NULL,           -- 'webhook' today; any future push producer
  container_ref   TEXT NOT NULL,           -- webhook_container id (opaque to the runtime)
  event           JSONB NOT NULL,          -- the mapped SyncEvent — already normalized
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  scopes          TEXT[],                  -- added 2026-12-23 (spec-agent-notes.md): NULL for every webhook row
  PRIMARY KEY (tenant_id, id)
);
```

Semantics:

- **What's stored is the already-mapped `SyncEvent`** — mapping happened synchronously (it had
  to, for the `422` contract). Fact-context defaults are **not** snapshotted into the row; the
  drain loop re-resolves them from `webhook_container` at delivery time, so a config fix
  applies to queued events too.
- **Drain is serialized per `(tenant, container_ref)`**, ordered by `received_at` — the push
  analogue of the kernel's existing "at most one sync per (tenant, instance, container)"
  guarantee, honoring `spec-indexing.md`'s serialize-writes-per-source-document note. No
  cross-container ordering, matching the Non-goals.
- **Last event per source document wins (supersede).** A failed row is rescheduled while later
  rows run (a poisoned event must not starve the container), so strict ordering cannot hold per
  row. Each push event is a full upsert/delete of one document, so instead: before delivering
  the newest due row of a `(tenant, container_ref, source id)`, the drain deletes every OLDER
  row of that document — `(received_at, id)` strictly lower, due, backed-off, leased or
  **parked** — without applying it (`PushInboxStore.deleteOlderForSource`, idempotent). A
  retried older event can therefore never overwrite a newer one; a newer delete supersedes
  older upserts and vice versa; other documents are unaffected; the newest event still gets
  at-least-once delivery. Superseded rows are dropped, so they no longer count as parked.
  Residual limits: (1) an older row actively mid-delivery in a different process (outside the
  per-container guard) is not interruptible; (2) "newest" is the database's `received_at`
  (transaction-start `now()`) with the row id as tie-break, so a webhook transaction that
  starts earlier but commits later is ordered as older than a row already applied, and two
  events enqueued in one transaction are ordered by id — the same ordering assumption the
  drain always made. The supersede DELETE is served by
  `idx_connector_push_inbox_source_document` (migration 0009), an expression index that must
  stay textually identical to the query's `COALESCE` (an EXPLAIN integration test pins it).
- **Rows are deleted on successful delivery.** Transient failures reschedule with the kernel's
  existing exponential backoff + jitter (`attempts`/`next_attempt_at`); after the same
  `consecutive_failures`-style ceiling the pull path uses (**default 10**), the row is marked
  via `last_error` and the container's health surfaces it (below) — a poisoned event must not
  starve the container's other events, so a ceilinged row is parked (skipped by the drain
  loop), not retried forever. Per-document failure isolation, verbatim item 6.
- **At-least-once, not exactly-once.** A crash between delivery and row deletion redelivers;
  `IndexDocument`'s upsert and `DeleteDocument`'s idempotence make that harmless — the same
  rule-12 argument `spec-connectors.md` already makes for pull redelivery. Duplicate *POSTs*
  from the caller (Zapier retries on timeouts) are harmless for the same reason.
- The drain loop is driven by the same `adapters/scheduler/` interval-loop adapter that drives
  `RunDueSyncs` — a new use case (`DeliverPushEvents`), not a new scheduler.
- The inbox doubles as backpressure: a burst of POSTs lands as cheap inserts and drains at
  indexing's pace instead of holding N HTTP requests open against the embedding pipeline.

Webhook containers get a sync-state-equivalent health surface (last received, last delivered,
parked-event count, last error) from the inbox plus `webhook_container`, exposed through the
same management plane that created the container — a container silently failing to index is
the push analogue of a quarantined pull container and must be equally visible.

**Amended by `spec-connector-health.md` (decided, applied 2026-08-08) — see this spec's own
Decision log #23.** `connectors/webhook/app` gains two more use cases alongside the
single-container `GetWebhookContainerHealth` above:

- **`ListWebhookContainerHealth(tenantID)`** — the tenant-wide list analogue of
  `GetWebhookContainerHealth`: calls `WebhookContainerStore.listByTenant` (already exists) then,
  per container, `PushInboxStore.countParked` and `WebhookContainerStore.getHealthFields`,
  composing one `WebhookContainerHealth` DTO per container with `lastError` sanitized at the read
  boundary. **Not** a public HTTP entry point itself — reached only via `accounts/app`'s
  `GetWebhookHealth` thin wrapper (`GET /api/accounts/connectors/webhook-health`, gated `read
  "ConnectorHealth"`, both roles).
- **`RedeliverParkedEvents(tenantID, containerKey)`** — admin-triggered redelivery of every
  currently-parked event for one webhook container, asynchronous (acknowledges immediately,
  executes in the background) and idempotent per in-flight container (a duplicate request while
  one redelivery is already running for that container is a safe no-op). Composes
  `connectors/runtime`'s `PushInboxStore.unparkContainer` (resets `next_attempt_at`/`attempts` for
  that container's `PARKED` rows) with the existing, unmodified `DeliverPushEvents` drain — no new
  delivery code path. Consumes `connectors/runtime`-owned ports cross-module exactly as
  `IngestPushEvent` already does (architecture rule 11: `connector_push_inbox` stays
  `connectors/runtime`-owned). **Not** a public HTTP entry point itself — reached only via
  `accounts/app`'s `RedeliverAccountParkedEvents` wrapper (`POST
  /api/accounts/webhook-containers/{id}/redeliver`, gated `manage "ConnectorHealth"`, admin-only,
  rate-limited via the same tenant-scoped bucket `RetryConnectorSync` uses).

### Effective document identity

`spec-connectors.md`'s instance-qualification rule applies unchanged: the runtime delivers
`{connector_instance}:{sourceId}` to `indexing/`. For push, the instance key is the
**webhook container id** — each container is its own identity namespace. Two containers
posting `sourceId: "42"` are two documents, by design (they are different feeds with
different mappings and different fact-context defaults); `ListDocumentRefs(tenantId,
'webhook')` and any future manifest reconciliation stay collision-free across containers for
free.

### Response codes (feedback to the caller's automation)

Distinct failure classes get distinct HTTP responses, because Zapier surfaces webhook response
codes/bodies to the user as a "Zap failed" notification — useful signal for malformed
payloads, noise for knowhow's own transient failures:

| Code | Meaning | Retryable by caller? |
|---|---|---|
| `202` | Event durably accepted (inbox write committed) | — (body: `{"status":"accepted"}`) |
| `401` | Bad/missing/revoked token, unusable tenant, or disabled container — deliberately indistinguishable; no information about whether the token exists | No |
| `405` | Non-POST method | No |
| `413` | Body exceeds size cap | No |
| `415` | Content-Type not `application/json` | No |
| `422` | Structural mapping failure — required field missing/unparseable after applying `fieldMapping`, array body, invalid JSON | No — actionable by the person who built the Zap. Body: machine-readable list of `{field, path, problem}` |
| `429` | Per-token rate limit exceeded; `Retry-After` header set | Yes, after backoff |
| `500` | Knowhow's own unexpected failure **before** the inbox write committed | Yes — nothing was accepted; a retry is safe (idempotent upsert) and Zapier's own bounded retry-on-5xx does the right thing here |

The `422` path still records the failure internally (the `spec-connectors.md` item-6
failure-isolation posture), but the caller is told immediately — that's the whole point of
the split. After the `202`, indexing/db failures are never the caller's problem: the inbox +
kernel backoff is the retry mechanism, not the caller's automation.

### Deletion correctness (the real gap) — decision 3

Pull connectors get deletion-correctness for free from `fetchAll` sweep-diffing against
`ListDocumentRefs` (`spec-connectors.md`, "Deletion correctness"). A generic webhook sender has
no equivalent enumerate-everything capability — Zapier doesn't know "everything currently in
the source," it only knows about the one event that fired.

**Resolved: v1 ships posture 1 only — explicit delete events — with the limitation surfaced,
not implicit.** Deletions are detected exactly when the caller's automation fires a
delete-shaped event (`eventTypePath` resolves to `"delete"`). Anything deleted upstream with
no automation wired to notice it stays indexed and searchable indefinitely. Because a stale
indexed doc is a correctness gap `spec-connectors.md` treats seriously ("a deleted
confidential page must not remain searchable"), the limitation is surfaced in three places,
normatively: (a) at container creation — the management-plane response/UI copy for
`CreateWebhookContainer` states it (implemented: `WebhookContainerDto.deletionLimitation`,
`accounts/adapters/http/webhook-handlers.ts`); (b) in the container's health surface
(implemented: `GetWebhookContainerHealth`, `GET /api/accounts/webhook-containers/{id}/health`);
(c) in tenant-facing docs, alongside the sweep-staleness bound the pull connectors already
document (implemented: `docs/tenant-guides/webhook-connector.md`).

**Posture 2 (opt-in full-manifest reconciliation) — decided and implemented (2026-08-12,
decision log #26, `docs/plans/plan-webhook-completion.md` Phases 3-4).** A per-container
`fullSyncEnabled` opt-in (requires a signing secret already configured — see "Optional HMAC
signature verification," below), gated by a `full_sync_requires_signing` DB `CHECK` constraint
as the atomic source of truth plus an app-level `400` pre-check. A `full_sync: true`-marked
manifest POST is durably recorded (an upsert keyed on `(tenant, container)` — a fresh manifest
supersedes any prior undelivered one) and diffed **asynchronously**, by a new background drain
loop (`DeliverManifestReconciliations`, `connectors/runtime/app`) against `ListDocumentRefs
(tenantId, 'webhook')` filtered to the container's identity prefix, issuing `DeleteDocument` for
the difference. The response is `202` ("upserts enqueued, reconciliation scheduled" — never
"already deleted"), not synchronous deletion; a claim-time eligibility recheck (container active
+ `fullSyncEnabled` still true + at least one active token) covers the "lost or leaked token"
incident-response case for any not-yet-processed row. Every reconciliation row is complete by
construction — an incomplete/malformed manifest is rejected (`422`) before ever being recorded,
so the sweep's incomplete-live-set guard has no separate code path to duplicate. Naming: called
*manifest reconciliation* throughout the implementation, exactly as this section originally
specified, to avoid colliding with the unrelated `reconciliation/` module (supersession
detection).

**A manifest's declared live set excludes its own delete-type entries.** A manifest item whose
`eventTypePath` resolves to `"delete"` still gets its own individual `IngestPushEvent`/
`DeliverPushEvents` delivery (looped over every mapped item, same as any batch/single event), but
is never added to the live-set array `enqueueManifestReconciliation` records — the opposite
choice would silently defeat the guarantee this posture exists to provide: if that individual
delete's own retries are exhausted and it lands in `connector_push_inbox`'s parked/quarantined
state, the diff-based sweep is the ONLY remaining path back to a correctly-empty index for that
id, and it only works if the id is treated as no-longer-live. `deleteDocument` is idempotent
(`connectors/runtime/app`), so a delete-type id being processed by both its own push-event
delivery and a later reconciliation pass is never a correctness or duplication concern.

### Rate limiting / abuse

Every existing connector calls *out*; this one accepts inbound POSTs from the public internet,
which the other four never have to defend against. Enforced at `connectors/webhook/adapters/
http`, before the request reaches `IngestPushEvent`:

- **Per-token rate limit:** token bucket, default **60 sustained requests/min, burst 120**,
  per token. `429` + `Retry-After`. Config default is deployment-level (`CONNECTORS_WEBHOOK_*`
  namespace, rule 13), overridable per container via the management plane. A denial-of-service
  backstop, not a correctness feature — orthogonal to the kernel's own retry/backoff.
- **Body size cap:** default **1 MiB** (`413`) — comfortably above what no-code tools emit,
  small enough to bound inbox row size. Same config surface.
- **Content-Type:** `application/json` required (`415`). JSON parse failure → `422`.
- **Method:** POST only (`405`).
- Rate-limit accounting is per token (the resolved credential), not per source IP — the
  callers are SaaS platforms with shared egress IPs, so IP-based limiting would be both porous
  and prone to collateral damage.

### Security posture (consolidated)

- TLS-only endpoint; the token never travels or rests in the clear (hashed at rest in
  `identity.webhook_token`, redacted from logs).
- ≥128-bit CSPRNG tokens; lookup by strong hash (the hash-equality lookup is the constant-time
  comparison).
- `401` is uniform across unknown-token / revoked / disabled-container / unusable-tenant — no
  existence oracle.
- Replay: no nonce/timestamp scheme in v1 — a replayed upsert/delete is idempotent by
  construction, so replay buys an attacker nothing beyond what possessing the token already
  grants; the real control is token secrecy + rotation. The v2 HMAC option (below) adds a
  signed-timestamp window for callers that want it.
- The payload can never influence tenant, container, fact-context, or identity — all resolved
  server-side from the token and container config (see Non-goals).
- No outbound calls are ever made to caller-supplied URLs (`sourceUrl` is stored as an opaque
  link, never fetched) — no SSRF surface.

### Optional HMAC signature verification (decision 2, implemented 2026-08-12 — decision log #24)

**v1 shipped token-only auth; HMAC landed as the v2 additive it was designed to be**
(`docs/plans/plan-webhook-completion.md` Phase 2), with no breaking change to the token-only
path — a container with no signing secret configured behaves exactly as it did before this
phase, so the motivating caller class (plain "Webhooks by Zapier", which cannot set custom
headers or compute signatures) is unaffected. Concrete shape, corrected from this section's
original placeholder wording ("`signing_secret_hash`-style") to what was actually decided and
built: **reversibly encrypted** (AES-256-GCM, the same shape `accounts.oidc_config
.client_secret_ciphertext` uses), not hashed — verification requires the plaintext secret to
recompute the HMAC, which a one-way hash cannot supply. Stripe-style scheme: HMAC-SHA256 over
`"{unix_timestamp}.{rawBody}"`, hex digest, header carries `t=<unix_ts>,v1=<hex>`; default
tolerance **300 seconds** (overridable per container, min 1); minimum secret length **16
characters**, enforced at write time; compared via `crypto.timingSafeEqual` (no timing
side-channel). Verified in `ReceiveWebhook.execute`, after container/token resolution and before
payload mapping. Failure status is `422` (`problem: "signature_missing" | "signature_invalid" |
"signature_stale"`), not `401` — architecturally closer to this spec's existing
`fieldMapping`-drift `422` bucket than a bad-token `401`, and verification only ever runs after a
token has already resolved, so this adds no pre-auth existence oracle. Still never required for
plain token-only ingestion — required only once `fullSyncEnabled` (manifest reconciliation,
below) is turned on for a container, since HMAC is what raises mass-deletion capability to the
same credential-compromise bar as forging a signed request. Compensating controls for a
container with no signing secret remain unchanged: TLS-only, high-entropy tokens, uniform `401`,
day-one rotation-with-overlap, per-token rate limiting.

### Tenancy

Token → tenant resolution runs before a tenant context exists — the same chicken-and-egg
problem `identity/`'s credential resolvers already solve with a `SECURITY DEFINER` lookup path
ahead of `SET LOCAL app.tenant_id` (`spec-identity.md`). Decision 1 makes this literal rather
than parallel: the webhook token *is* an `identity/` credential, so the bootstrap path is the
existing one, not a copy. Everything after `resolve` (container lookup, inbox write, drain,
delivery) runs under a normal tenant context: resolve-then-acquire, `SET LOCAL`, RLS on
`webhook_container` and `connector_push_inbox`, verbatim `spec-tenancy.md`.

### Rollout & operability (2026-08-05 addition — closes a PRD-review gap; see decision log #17)

**Migration strategy.** All three new tables (`identity.webhook_token`, `webhook_container`,
`connector_push_inbox`) are pure additions — no existing table is altered, no backfill is
required, and no existing connector's behavior changes. Standard forward-only migrations, same
discipline as every other module's schema (rule 11 — each is owned and migrated by exactly one
module). Rollback is drop-the-new-tables-and-revert-the-binary; there is no data-migration
direction to reverse.

**Kill switch.** A new deployment-level flag, `CONNECTORS_WEBHOOK_ENABLED` (default: enabled,
disabled only by the literal string `"false"` — the same `enabledUnlessLiterallyFalse` convention
`ACCOUNTS_HTTP_TRANSPORT_ENABLED`/`CONNECTORS_{CONFLUENCE,SLACK,GITHUB,CODE}_ENABLED` already use
in `apps/server/src/config/`, and already covered by `spec-modules.md` Amendment 8's declared
`CONNECTORS_WEBHOOK_*` namespace — no further cross-spec amendment needed for it), read once at
boot (toggling requires a restart, same as those). When disabled, the receiver's HTTP route is
never registered — an incoming POST gets a plain `404` from the surrounding server, not a
`401`/`503` from the module (no existence oracle, same posture as the token-auth `401`). This flag gives
operations an incident-response lever (abuse, a runaway misconfigured caller, a security incident). `DeliverPushEvents` (the drain loop) is unaffected by
this flag — it keeps draining any already-accepted inbox rows even while the receiver is
disabled, so disabling intake never strands already-acked events.

**Staged rollout.** Not applicable in the traditional sense: the feature is opt-in by
construction — no existing tenant is affected until an admin explicitly calls
`CreateWebhookContainer`, and no existing connector or code path changes. There is nothing to
stage a rollout *of* beyond the kill switch above; the safety property is "additive and inert
until used," not "gradually exposed to more traffic."

**Required configuration (decision log #24 addition).** Unlike `CONNECTORS_WEBHOOK_ENABLED`
above, `CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY` (the AES-256-GCM key backing
`WebhookSigningSecretCipher`, 32 bytes standard-base64, generate with `openssl rand -base64 32`)
has no feature-flag gate to hide behind: `WebhookContainerAdminService`/`ReceiveWebhook` are
constructed unconditionally at boot regardless of `CONNECTORS_WEBHOOK_ENABLED`, so
`loadConnectorsWebhookConfig()` fails fast and takes down the whole `apps/server` process —
`mcp-server`, `wiki`, indexing ingest, everything — if this key is absent, not just the webhook
surface. **Operators redeploying an existing instance onto a build that includes decision #24
must provision this key in Doppler before restarting**, the same one-time step
`ACCOUNTS_OIDC_ENCRYPTION_KEY` requires for SSO (`spec-sso.md` "Configuration"), except there is
no `CONNECTORS_WEBHOOK_SIGNING_ENABLED`-style toggle to defer it behind.

### Observability (2026-08-05 addition — closes a PRD-review gap; see decision log #18)

The container health surface (last received, last delivered, parked-event count, last error —
"Durable inbox") is a **pull, on-demand** view for a tenant admin looking at one container. It is
not sufficient for knowhow's own operators to detect a systemic problem (e.g. every container
failing, not just one) without someone remembering to look — this subsection is the push half.

Following the same composition-root-owned OTel pattern already established for `llm-usage/`'s
`InstrumentedChatModel` (`spec-llm-observability.md`), `connectors/webhook/adapters/http`
and the `DeliverPushEvents` drain loop emit:

- **`connectors_webhook_requests_total`** (counter, labeled by response-code class:
  `202`/`401`/`405`/`413`/`415`/`422`/`429`/`500`) — the same taxonomy as the Response codes
  table, so a dashboard panel maps 1:1 onto that table with no separate mapping to maintain.
- **`connectors_webhook_inbox_drain_lag_seconds`** (histogram) — age of the oldest
  not-yet-delivered `connector_push_inbox` row per `(tenant, container)` at each drain tick; this
  is what the "Drain lag" success metric above is checked against in production, not just in a
  test.
- **`connectors_webhook_inbox_parked_total`** (counter, incremented when a row is parked after
  the `consecutive_failures` ceiling) — a parked row is a container silently failing to index,
  the exact gap "Durable inbox" flags as needing equal visibility to a quarantined pull connector.
  Labeled `reason`: `failures_ceiling` (indexing keeps failing) or `scopes_rejected` (sourced
  row failed the delivery-time scopes check; never retried, so a client/auth bug or tampering).
- **`connectors_push_delivery_timeouts_total`** (counter, labeled by `source`) — a sourced row's
  per-row ingest timeout fired, i.e. a hung embedding/LLM/AGE call rather than one that threw.
- **`connectors_webhook_rate_limited_total`** (counter, labeled by token) — sustained growth here
  is the abuse signal the kill switch above exists to respond to.

**Added 2026-08-12 (`docs/plans/plan-webhook-completion.md`, decision log #24–26) — one counter
per new feature's own rejection/failure taxonomy, plus manifest reconciliation's own outcome/lag
signals, since it carries this connector's highest blast radius:**

- **`connectors_webhook_batch_rejected_total`** (counter, labeled `reason`:
  `empty_batch`\|`batch_too_large`\|`item_mapping_failed`).
- **`connectors_webhook_signature_failures_total`** (counter, labeled `reason`:
  `signature_missing`\|`signature_invalid`\|`signature_stale`) — detection, not prevention;
  bounded only by the existing per-token rate limit, a deliberate proportionate posture for a
  defense-in-depth layer atop the token.
- **`connectors_webhook_manifest_rejected_total`** (counter, labeled `reason`:
  `full_sync_not_enabled`\|`invalid_manifest_shape`\|`manifest_too_large`\|`item_mapping_failed`).
- **`connectors_webhook_manifest_reconciliation_total`** (counter, labeled `outcome`:
  `done`\|`quarantined`\|`discarded`) and **`connectors_webhook_manifest_deletes_total`**
  (counter, unlabeled global delete-volume trend signal) — emitted by `DeliverManifestReconciliations`.
- **`connectors_webhook_manifest_reconciliation_lag_seconds`** (histogram, labeled
  `tenant_id`/`container_ref`) — age of the oldest still-pending, non-quarantined manifest
  reconciliation row per `(tenant, container)` at each tick, mirroring
  `connectors_webhook_inbox_drain_lag_seconds`'s own label set.

**Alerting** (deployment-configured, not code — same posture as every other operational
threshold in this spec being a config default): operators are expected to alert on
`connectors_webhook_inbox_parked_total` increasing for a given container (any parked event is
already a correctness gap, per "Durable inbox") and on sustained
`connectors_webhook_inbox_drain_lag_seconds` p99 exceeding the "Drain lag" success-metric
threshold (60s) for more than a few minutes. **Added 2026-08-12:** alert on
`reconciliationQuarantinedCount`/`connectors_webhook_manifest_reconciliation_total{outcome=
"quarantined"}` increasing, on sustained `connectors_webhook_manifest_reconciliation_lag_seconds`
p99 growth, and — given this counter's own highest-blast-radius rationale — on sustained growth
in `connectors_webhook_manifest_rejected_total{reason}`. `connectors_webhook_batch_rejected_total`/
`_signature_failures_total`/`_manifest_deletes_total` remain dashboard/trend signals only, no
dedicated alert threshold, proportionate to their lower blast radius relative to reconciliation-
specific rejections and quarantines.

**Logging.** The receiver logs one structured line per request outcome (response code,
`container_ref` — never the raw token, per "Security posture"'s existing redaction rule,
`tenant_id`, attempt count for 5xx-retried requests) — extends, not replaces, the existing
redaction requirement.

### Privacy & data handling (2026-08-05 addition — closes a PRD-review gap; see decision log #19)

Two questions the original spec left silently assumed:

- **What data lands in the KB, and whose responsibility is it?** The payload's content is
  entirely tenant-controlled — a webhook container is configured by the tenant's own admin,
  pointed at the tenant's own automation, mapping fields the tenant itself chose. This connector
  has no more (and no less) a PII/sensitive-data obligation than any other connector's ingested
  content: `spec-fact-context.md`'s `sensitivity` axis is the existing control (defaulted to
  `internal` here, per "Container config"), and a tenant that maps a field containing PII into
  `content` is making the same call an admin configuring `slack/`'s trust tier already makes for
  chat content. No new mechanism is introduced or needed; this is stated explicitly rather than
  left implicit, per the PRD-review finding that silence here reads as an oversight rather than a
  deliberate "same as every other connector" call.
- **What happens to already-indexed documents when a container is disabled, a token is revoked,
  or the tenant offboards?** Disabling a container or revoking its tokens stops *new* events only
  (see "Container config" / "Token rotation") — it never retroactively deletes what's already
  indexed. Deletion of already-indexed documents follows the existing explicit-delete-event
  mechanism ("Deletion correctness") or, for full tenant offboarding, whatever data-retention/
  deletion policy already governs every other connector's ingested content — this spec introduces
  no connector-specific retention or deletion mechanism and claims no exception from that policy.
  `webhook_container` and `connector_push_inbox` rows themselves (the connector's own bookkeeping,
  not the documents they produced) are deleted on tenant offboarding the same way
  `connector_sync_state` is.

## Testing plan

Per `docs/rules/rule-testing.md`, the pyramid applies per module. This section has two layers:
user-observable acceptance scenarios (what "done" means — added 2026-08-05 to close a PRD-review
gap; see decision log #21), and the engineering test breakdown that implements them (the original
spec's content, now cross-referenced by scenario number).

### Acceptance scenarios (2026-08-05 addition)

Each scenario maps to the requirement/unit it covers and the pyramid level (below) that verifies
it — the missing behavioral layer above the engineering breakdown, not a replacement for it.

| # | Scenario (Given/When/Then) | Covers | Level |
|---|---|---|---|
| 1 | Given a valid token and a well-formed body matching `fieldMapping`, when the caller POSTs, then the response is `202` within the ack-latency success metric and the mapped document is retrievable via MCP search once the drain loop delivers it. | Request flow (happy path), Success metrics | E2E |
| 2 | Given an admin has never created a container, when they call `CreateWebhookContainer` with an invalid `fieldMapping` path, then the response is `400 validation_failed` naming the offending field, and no container is persisted. | Container config, Management-call error taxonomy | Unit + Integration |
| 3 | Given a caller's tool posts a body that doesn't match the configured `fieldMapping` (the two-sided drift risk named in "Exposing the endpoint," step 4), when the receiver maps it, then the response is `422` with the machine-readable `{field, path, problem}` list, and the event is never queued. | Field mapping, the drift risk itself | Unit |
| 4 | Given a container has two active tokens mid-rotation (old + new), when the old token is used, then requests still succeed until it is explicitly revoked — no forced single-active-token failure. | Token rotation | Unit (identity/'s resolver) + Integration |
| 5 | Given a token is revoked (planned rotation or incident response, "Recovery from a lost or leaked token"), when a request arrives using it, then the response is the uniform `401` (no existence oracle) and no event reaches the inbox. | Token rotation, Recovery from a lost or leaked token, Security posture | Unit + Integration |
| 6 | Given the inbox drain loop crashes after committing an inbox row but before indexing succeeds, when the process restarts, then the row is redelivered exactly as the kernel's existing retry/backoff already guarantees, and `IndexDocument`'s idempotent upsert makes the redelivery harmless. | Durable inbox, Success metrics (durability) | Integration |
| 7 | Given a container's events fail past the `consecutive_failures` ceiling, when the ceiling is crossed, then the row is parked, `connectors_webhook_inbox_parked_total` increments, and the container's health surface reflects the parked count. | Durable inbox, Observability | Integration (drain loop) + the metric increment is asserted alongside it |
| 8 | Given `CONNECTORS_WEBHOOK_ENABLED=false` at boot, when a caller POSTs to any webhook URL, then the response is a plain `404` with no distinguishable module-level error. | Rollout & operability (kill switch) | Integration (boot-time route registration) |

### Engineering test breakdown

- **Unit (majority).**
  - `PayloadMapper`: the heart of the module — mapping-table-driven cases for every coercion/
    `422` rule above (required-field misses, type coercions, `assertedAt` present-vs-absent-vs-
    garbage, `eventTypePath` default/unrecognized, delete-waives-content, array body, path-into-
    array indexing). Pure function, no fakes needed. (Scenario 3.)
  - `ReceiveWebhook` against a faked `WebhookContainerStore`, faked `IdentityResolver`, faked
    `IngestPushEvent` port: disabled-container → 401-equivalent, mapping error → 422-equivalent,
    happy path → event handed to the kernel with the right container ref.
  - Container management use cases: write-time validation rules (bad mapping path, empty
    scopes, out-of-range tiers rejected) **and the management-call error-taxonomy mapping**
    (`400`/`403`/`404`, per "Management-call error taxonomy"). (Scenario 2.)
  - Rate-limit policy (token bucket) as pure logic with a fake clock.
  - Kernel: inbox drain-loop transitions (backoff scheduling, per-container serialization,
    park-after-ceiling, delete-on-success, defaults re-resolved at delivery) against faked
    `indexing/app` ports — beside the existing `RunDueSyncs` tests, **including the
    park-after-ceiling → `connectors_webhook_inbox_parked_total` increment**. (Scenario 7.)
  - `identity/`: `WebhookTokenResolver` outcomes (miss, revoked, tenant-unusable mapping,
    principal shape incl. the fixed `'public'` floor and `webhook:{container_id}` subject) —
    in `identity/`'s own suite, same pattern as its existing resolvers. (Scenario 5.)
  - **Token issuance/rotation as a flow, not just a resolver outcome:** issue → two active
    tokens → old token still resolves → revoke old → old token uniformly `401` — exercised at
    the `identity/`+`accounts/app` wrapper boundary, not only the resolver's individual-outcome
    unit cases above. (Scenarios 4/5.)
- **Integration (few, one per adapter).**
  - `connectors/webhook/adapters/postgres` against real Postgres: `webhook_container` CRUD +
    the RLS-actually-blocks-cross-tenant-reads case `spec-tenancy.md` requires of every
    tenant-owning module.
  - Kernel's Postgres adapter gains inbox coverage in its existing integration test (insert/
    claim/reschedule/delete + RLS). (Scenario 6.)
  - `identity/adapters/postgres` gains the `resolve_webhook_token` SECURITY DEFINER path
    (resolution with `app.tenant_id` unset) in its existing integration test.
  - **`CONNECTORS_WEBHOOK_ENABLED=false` boot-time route-registration test**, beside
    `apps/server`'s existing config/boot test suite (e.g. `accounts.config.test.ts`'s
    kill-switch pattern). (Scenario 8.)
- **E2E (fewest — one, justified).** Unlike the four pull connectors (which fold into the
  existing ingest→retrieve E2E), the webhook receiver is a genuinely new **public entry
  point** (rule 8: E2E tests only exercise public entry points), and no existing E2E enters
  through HTTP push. One new E2E: real HTTP POST with a real token → document retrievable via
  the MCP search path. (Scenario 1.) A second E2E re-asserting auth or mapping edge cases would
  duplicate unit/integration coverage — pyramid violation; don't.

## The extension test, restated for this connector

This connector deliberately fails `spec-connectors.md`'s literal extension test — it is the
one anticipated exception ("a webhook handler becomes another producer of the same
`SyncEvent`s"), and the kernel changes it needs are the *designed* extension point, made once:
`IngestPushEvent` + `DeliverPushEvents` + `connector_push_inbox`. The acceptance criterion is
that the exception is bounded:

1. `connectors/runtime/` changes exactly once, gaining the push entry point and inbox — after
   which any *future* push producer (a source-specific webhook receiver, an import API) is
   again one new module + config + registration, touching no kernel code.
2. `connectors/webhook/` itself touches no other connector, nothing in `indexing/`, and reaches
   `identity/` and the kernel only through their public ports.
3. Adding HMAC, batch bodies, or manifest reconciliation later touches only
   `connectors/webhook/` (and, for reconciliation, no new kernel or indexing surface —
   `ListDocumentRefs`/`DeleteDocument` already exist).

## Implementation sequencing & per-phase acceptance (2026-08-05 addition)

Closes a PRD-review gap: the dependency arrows in "Where it fits" imply an order but never state
one. Four phases, each with a "done" condition independent of the others — no phase depends on a
*later* phase's code existing, only (where noted) on an *earlier* phase's port being available to
develop against fakes (see decision log #16).

| Phase | Unit | Depends on | Definition of done |
|---|---|---|---|
| 1a | `identity/` amendment — `webhook_token` credential, `WebhookTokenResolver`, `identity.webhook_token` schema, `SECURITY DEFINER resolve_webhook_token`, the `WebhookTokenIssuer`/`Lister`/`Revoker` trio | Nothing new (`identity/` already exists) | `identity/`'s own suite passes the new resolver's unit cases (miss/revoked/tenant-unusable/principal-shape) and the `resolve_webhook_token` integration case (resolution with `app.tenant_id` unset), per "Testing plan" |
| 1b | `connectors/runtime/` amendment — `IngestPushEvent`, `DeliverPushEvents`, `connector_push_inbox` table, drain loop | Nothing new (runtime already exists) — independent of 1a, buildable in parallel | Kernel's existing integration test gains inbox coverage (insert/claim/reschedule/delete/RLS); drain-loop unit tests (backoff, per-container serialization, park-after-ceiling) pass against faked `indexing/app` |
| 2 | `connectors/webhook/` module itself — domain (`WebhookContainer`, `PayloadMapper`), app (`ReceiveWebhook`, container-admin use cases), adapters (`http`, `postgres`) | 1a and 1b (calls both through their public ports — architecture rule 12 allows developing its own unit tests against fakes of either before both land, but its own integration/E2E tests cannot pass until both are real) | `PayloadMapper` unit suite (every coercion/`422` rule) passes; `webhook_container` Postgres integration test (CRUD + RLS) passes; the module's own E2E (real POST → real token → document retrievable via MCP search) passes end-to-end — which is only possible once 1a and 1b are both live |
| 3 | `accounts/` amendment — `CreateWebhookContainer`/`UpdateWebhookContainer`/`DisableWebhookContainer` wrappers (implement `WebhookContainerAdmin`), `IssueWebhookToken`/`ListWebhookTokens`/`RevokeWebhookToken` wrappers, the two new CASL rules | Phase 2 (wraps `connectors/webhook`'s `WebhookContainerAdmin` port and `identity/`'s token ports — both must be real ports, though the wrapper logic itself is thin enough to unit-test against fakes of either) | `accounts/app`'s wrapper unit tests pass (CASL-gated, thin-wrapper-only per "Where it fits"); the management-call error-taxonomy scenarios (see "Acceptance scenarios") pass |
| 4 | Composition root wiring — `apps/server`'s `CONNECTORS_WEBHOOK_*` config, the receiver's HTTP route, the `WebhookTokenResolver` binding, the `DeliverPushEvents` scheduler wiring, the `CONNECTORS_WEBHOOK_ENABLED` kill switch (see "Rollout & operability") | Phases 1a, 1b, 2, 3 all real (this phase only wires existing ports together) | Boot tests assert the route is registered, the kill switch is honored, and the scheduler tick is active; this is also the point at which the one justified E2E (Testing plan, scenario 1) becomes runnable against a real deployed instance |

Phases 1a and 1b have no dependency on each other and can proceed in parallel. Phase 2 is the
first point requiring both to be real (not fakeable) for its own integration/E2E coverage — a
planning agent should not schedule phase 2's integration/E2E work before both 1a and 1b report
done, even though phase 2's *unit* tests (`PayloadMapper`, `ReceiveWebhook`-against-fakes) have no
such constraint and can start immediately alongside 1a/1b.

## Required amendments to other specs — APPLIED (2026-08-03)

- **`spec-modules.md`** — added `connectors/webhook/` to the module list and dependency graph:
  `connectors/webhook → connectors/runtime` (as an `IngestPushEvent` producer, not a
  `Connector` implementer — the distinction is noted in the graph) and `connectors/webhook →
  identity/` (credential resolution at its HTTP edge, same shape as `mcp-server/`/`wiki/`).
  Data ownership: `connectors/webhook` owns `webhook_container`; `connectors/runtime` owns
  `connector_push_inbox`; `identity/` owns `identity.webhook_token`. Composition root gained
  the receiver's HTTP route, the `WebhookTokenResolver` binding, the `DeliverPushEvents`
  scheduler wiring, and the `CONNECTORS_WEBHOOK_*` config namespace. Recorded as Amendment 8
  (2026-08-03) in `spec-modules.md`'s own amendment log.
- **`spec-connectors.md`** — Non-goals' "Webhook/push ingestion" line and the resolved
  "Webhook ingestion design" open decision now point at this spec as the decided design; "The
  runtime (kernel) responsibilities" gained item 8, `IngestPushEvent`/`DeliverPushEvents` and
  the inbox table, beside `RunDueSyncs`/`TriggerFullSync`; both amended passages state
  explicitly that `connector_sync_state` is untouched (push containers have no row there —
  health lives in the inbox + `webhook_container`, and `cursor` semantics never applied).
- **`spec-identity.md`** — `Credential` gained the `webhook_token` variant; credential adapter
  (d) `WebhookTokenResolver` joins (a) `ApiKeyResolver`/(b) `WikiRequestResolver`/(c) OAuth in
  the adapter list; the `identity` schema gained `identity.webhook_token` +
  `identity.resolve_webhook_token`; the management non-goal's amendment list gained the
  `WebhookTokenIssuer`/`WebhookTokenLister`/`WebhookTokenRevoker` trio; the stamped `'public'`
  floor is documented as the third accessLevel-provenance case, beside api-key-owned and
  wiki-supplied, and as never consumed downstream.
- **`spec-accounts.md`** — gained a fourth dependency, `connectors/webhook/`
  (`WebhookContainerAdmin`); the management plane gained `CreateWebhookContainer`/
  `UpdateWebhookContainer`/`DisableWebhookContainer` (thin wrappers over that port) and
  `IssueWebhookToken`/`ListWebhookTokens`/`RevokeWebhookToken` (thin wrappers over `identity/`'s
  new trio), gated by two new CASL rules (`manage WebhookContainer`, `manage WebhookToken`)
  mirroring the existing `manage ApiKey` rule. Recorded as Decision log #18–19 and a new
  "Amended by `spec-webhook-connector.md`" header note in `spec-accounts.md`.
- **`docs/documentation_index.md`** — this spec's row updated: Proposed → Decided, open
  questions resolved.

**Amended (2026-12-23, `spec-agent-notes.md` D1-D3, plan Phase 0) — second push producer.** (1) The
frozen `IngestPushEvent` is **untouched**: the sibling `IngestSourcedPushEvent` serves
`agent-notes` (`spec-connectors.md` item 8, amended). (2) **Decision 8 carve-out:** "payload never
influences `scopes`" still holds for `webhook`; the runtime accepts a per-event `scopes` override
only for sources registered with an allow-list predicate at the composition root, the `webhook`
source is never registered, a webhook row never reads the new `connector_push_inbox.scopes`
column, and the frozen use case rejects or ignores a scopes override (unit-tested both ways).
(3) **Reserved container ref:** `agent-notes` is reserved as a `containerRef`; webhook container
creation rejects it (reserved refs are injected config, unit-tested), because
`resolveContextDefaults` (a `DeliverPushEvents` dependency, signature frozen to `containerRef`
only, wired in `main.ts` as `makeResolveWebhookContextDefaults`) now has one source-dispatched
branch: `containerRef === AGENT_NOTES_CONTAINER_REF` returns the defaults exported from
`agent-notes`'s barrel. No `webhook_container` row exists for notes, so webhook admin and health
lists never show them. Code, seeds, fixtures and migrations create no such row (checked 2026-12-23). **Pre-enable runbook step** (operator, not a build blocker): before setting `AGENT_NOTES_ENABLED`, run a read-only query that no tenant has a hand-made `webhook_container` named `agent-notes`; remove or migrate any found. (4) The inbox gains
the nullable `scopes` column and the `PushInboxStatus` read port; delivered payloads are deleted
at once, and parked `agent-notes` rows are purged after 7 days.

## Open questions — RESOLVED

1. ~~Should webhook-token → tenant/container resolution live in `identity/` as a new
   credential adapter?~~ **Resolved: yes** — see "Auth" and decision log 1. A bespoke lookup
   would rebuild `identity/`'s entire store discipline in a second place; the "it's a
   container config, not a `Principal`" objection is answered by the wiki-ingress precedent.
2. ~~Optional HMAC signature verification in v1?~~ **Resolved: deferred to v2, then built**
   (2026-08-12) — see "Optional HMAC signature verification" and decision log 4/24.
3. ~~Opt-in full-manifest reconciliation in v1?~~ **Resolved: deferred (posture 1 shipped first,
   limitation surfaced normatively in three places), then built** (2026-08-12) — see "Deletion
   correctness" and decision log 5/26.
4. ~~Token rotation — overlap on day one?~~ **Resolved: yes, day one** — it falls out free of
   the many-tokens-per-container store; single-active would have to be built *and* would
   guarantee dropped events during rotation — see "Token rotation" and decision log 3.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Token resolution: `identity/` adapter or bespoke lookup? | `identity/` credential adapter (`webhook_token` variant, `WebhookTokenResolver`, `identity.webhook_token`, SECURITY DEFINER resolve). Prevents a second parallel credential store; reuses bootstrap, hashing, revocation, and the accounts management pattern. `Principal.accessLevel` stamped `'public'` (floor), documented as never consumed on the push path |
| 2 | Where does container config live? | DB-backed (`webhook_container`, owned by `connectors/webhook`), created/edited via admin-gated management use cases — the API-key model, not the YAML model, because managed-SaaS tenants can't touch deployment config and self-serve is the point. Validation moves from boot time to write time |
| 3 | Token rotation | Issue/revoke with natural overlap, day one; N active tokens per container; `last_used_at` as the cutover signal; no special rotation mechanism exists or is needed |
| 4 | HMAC signing in v1? | No — v2 additive (per-container secret + header + timestamp window), extension shape fixed now. Motivating callers can't sign; compensating controls listed |
| 5 | Deletion posture | Explicit delete events only in v1; limitation surfaced at container creation, in health, and in tenant docs. Manifest reconciliation designed-for (complete-manifest guard specified), built when a real tenant needs it; to be named *manifest reconciliation* to avoid colliding with `reconciliation/` |
| 6 | What does `202` guarantee? | Durable acceptance: mapped event persisted to `connector_push_inbox` (kernel-owned) before ack; async drain loop delivers with kernel backoff, per-container serialized, park-after-ceiling, at-least-once with idempotent redelivery. Closes the draft's ack-without-durability gap |
| 7 | Caller-visible failure taxonomy | Synchronous & caller-actionable before the ack (401/405/413/415/422/429), knowhow-internal after it; `500` only before the inbox commit, where caller retry is safe. `401` uniform across all auth-shaped failures — no existence oracle |
| 8 | Payload → fact-context influence | Never. `scopes`/`trust_tier`/`sensitivity` are config-only; unmapped body fields are dropped entirely |
| 9 | Batch bodies | v1 rejects arrays (`422`); batch is an additive v2 |
| 10 | Identity namespace per container | Effective document id is `{container_id}:{sourceId}` via the kernel's existing instance-qualification — containers are collision-free namespaces by construction |
| 11 | Trust default | 3 (informal), the `slack/` reasoning applied to arbitrary automation feeds; overridable per container. Sensitivity defaults `internal` |
| 12 | Limits | 60 rpm sustained / 120 burst per token; 1 MiB body cap; `application/json` only; POST only. Deployment defaults, per-container overridable |
| 14 | Vendor-specific integration (Zapier App Directory listing, IFTTT Service) in v1? | No — self-serve via each tool's own generic outbound-webhook action, not a published knowhow integration. One fixed hostname per deployment (not per-tenant, unlike the wiki's subdomain routing), since tenant/container resolve entirely from the token. See "Exposing the endpoint to a caller's automation" |
| 15 | What does "success" mean, measurably? | Durability (zero acked-event loss, tested), ack-latency p99 <300ms, drain-lag p99 <60s, and a stated v1-honest onboarding-friction target — added 2026-08-05 after PRD review found "Goals" was feature-only with no measurable target. See "Success metrics" |
| 16 | What order do the four amended specs/module get implemented in? | Four explicit phases with per-phase acceptance: 1a `identity/` and 1b `connectors/runtime` (independent, parallelizable), 2 `connectors/webhook` itself (needs both real), 3 `accounts/` wrappers (needs 2 real), 4 composition-root wiring (needs 1a/1b/2/3 real) — added 2026-08-05. See "Implementation sequencing & per-phase acceptance" |
| 17 | Rollout/operability lever? | A new `CONNECTORS_WEBHOOK_ENABLED` kill switch (boot-time, same convention as every other `*_ENABLED` flag); staged rollout is inapplicable since the feature is opt-in by construction — added 2026-08-05. See "Rollout & operability" |
| 18 | How do operators detect systemic failure without polling every container's health surface? | Push-side OTel counters/histograms (`connectors_webhook_requests_total`, `_inbox_drain_lag_seconds`, `_inbox_parked_total`, `_rate_limited_total`), same composition-root OTel pattern as `llm-usage/`, plus alerting thresholds tied to the success metrics — added 2026-08-05. See "Observability" |
| 19 | Is there a connector-specific privacy/retention obligation? | No — identical posture to every other connector's ingested content (`spec-fact-context.md`'s sensitivity axis is the existing control); no new mechanism introduced or needed; already-indexed documents follow the existing deletion/offboarding policy, not a connector-specific one — added 2026-08-05. See "Privacy & data handling" |
| 20 | What's the error shape for the six management calls? | Reuses `accounts/adapters/http`'s existing shared `ErrorResponse`/`ValidationError` convention verbatim (`400 validation_failed`/`403`/`404`/`401`) — no new error taxonomy invented — added 2026-08-05. See "Management-call error taxonomy" |
| 21 | Is there a behavioral/acceptance-scenario layer above the engineering test breakdown? | Yes — nine Given/When/Then scenarios added, each mapped to a requirement and a pyramid level, explicitly covering token rotation/loss and the management-call error taxonomy that were previously untested — added 2026-08-05. See "Testing plan" → "Acceptance scenarios" |
| 22 | What's the recovery path for a lost or leaked token? | Issuance, not retrieval: issue a replacement, repoint the caller, then revoke the old one — immediately for a leak, after cutover confirmation for a planned rotation; mechanically identical to "Token rotation," stated explicitly as the recovery procedure — added 2026-08-05. See "Token rotation" → "Recovery from a lost or leaked token" |

**Amended by `spec-connector-health.md` (decided, applied 2026-08-08):**

| # | Question | Decision |
|---|---|---|
| 23 | Does the tenant-admin health surface stay single-container-only (`GetWebhookContainerHealth`), and is redelivery of parked events possible without waiting for the drain loop's own pacing? | No, and yes — `connectors/webhook/app` gains `ListWebhookContainerHealth(tenantID)` (the tenant-wide list analogue, reusing `WebhookContainerStore.listByTenant`/`getHealthFields` + `PushInboxStore.countParked`, `lastError` sanitized at the read boundary) and `RedeliverParkedEvents(tenantID, containerKey)` (admin-triggered, asynchronous, idempotent per in-flight container, composing `connectors/runtime`'s new `PushInboxStore.unparkContainer` with the existing unmodified `DeliverPushEvents` drain — no new delivery code path). Both are reached only through `accounts/app`'s thin management-plane wrappers, never directly. See "Durable inbox — what `202` means" (updated) for the full detail this spec doesn't restate |

**Amended by `docs/plans/plan-webhook-completion.md` (decided AND implemented, 2026-08-12) —
closes decision log #4/#5/#9's deferrals:**

| # | Question | Decision |
|---|---|---|
| 24 | HMAC signing scheme, storage, and failure code, now that it's actually being built? | Stripe-style HMAC-SHA256 over `"{ts}.{rawBody}"`, hex digest, `t=<ts>,v1=<hex>` header; 300s default tolerance (min 1, per-container overridable); ≥16-char minimum secret; **reversibly encrypted** (AES-256-GCM, same shape as `accounts.oidc_config.client_secret_ciphertext`) — corrects this spec's original "hash"-flavored wording, since verification needs the plaintext back; `crypto.timingSafeEqual` comparison; failure is `422` (`signature_missing`\|`signature_invalid`\|`signature_stale`), not `401`, since verification only runs post-token-resolution. See "Optional HMAC signature verification" |
| 25 | Batch payload wire shape and fan-out semantics? | A top-level JSON array fans out to N `IngestPushEvent` calls via the SAME `PayloadMapper`, all-or-nothing (any one item's mapping failure `422`s the whole request, index-named in the problem list, enqueues nothing); on-by-default (`CONNECTORS_WEBHOOK_BATCH_ENABLED`, default enabled — an intended fix, not a regression, for every existing container); deployment-level item cap (`CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS`, default 100). See "Non-goals" (batch payloads) |
| 26 | Manifest reconciliation's execution model, completeness semantics, and blast-radius controls? | Durable-then-**async** (never synchronous delete on the request path) — a background drain loop (`DeliverManifestReconciliations`, `connectors/runtime/app`) diffs against `ListDocumentRefs` and issues `DeleteDocument`; a manifest is complete by construction (an incomplete/malformed one is rejected at `422` before ever being recorded — no separate completeness guard needed downstream); `fullSyncEnabled` requires a signing secret already configured, enforced at two layers (DB `CHECK` constraint as the atomic source of truth, plus an app-level `400` pre-check) — closes the "a bare stolen token could wipe a container's whole corpus" gap a design pass found; bounded to at most one pending reconciliation row per container at any time (upsert-on-enqueue) and to a deployment-level manifest item cap (`CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS`, default 5,000); a claim-time eligibility recheck (container active + `fullSyncEnabled` still true + ≥1 active token) covers "Recovery from a lost or leaked token" for any not-yet-claimed row. See "Deletion correctness" |

**Amended (2026-12-23, `spec-agent-notes.md`):**

| # | Question | Decision |
|---|---|---|
| 27 | Can a second push source reuse the inbox, and does that break decision 8? | Yes, through the sibling `IngestSourcedPushEvent` (the frozen `IngestPushEvent` stays three-argument and webhook-only). Decision 8 holds for `webhook`: only sources registered with an allow-list predicate at the composition root may carry per-event `scopes`, re-checked at delivery. `agent-notes` is a reserved `containerRef` rejected by webhook container creation; `resolveContextDefaults` dispatches on it in `main.ts`. See the amendment above "Open questions" |

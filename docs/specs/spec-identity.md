# Identity — Technical PRD

**Status: decided.** This spec defines `identity/`, the caller-identity/authentication subsystem
of knowhow: the module that turns a transport-normalized credential into a resolved `Principal`
(`{ tenantId, accessLevel, subject }`) at the request edge, so that the two server-injected
fields every downstream filter depends on — `tenant_id` and `access_level` — have exactly one
producer. Normative from here on. All required amendments to other specs have been applied — see
"Required amendments to other specs — APPLIED" below. It implements *within* boundaries other
specs have already fixed — it does not re-decide them:

- `spec-modules.md` fixes the shared-module pattern (`embedding/`, `enrichment/`, `tenancy/`) this
  module follows, the data-ownership rule, and the composition-root wiring list.
- `spec-tenancy.md` fixes that `tenant_id` and `access_level` are server-injected and never
  caller-supplied (decision 4), fixes tenant status semantics (`active | suspended | offboarding`,
  enforced at `tenancy/`'s port — decision 5), and fixes that a resolution-time registry must live
  on the default pool, never itself `db_target`-routed (decision 3). `identity/` composes with
  `TenantResolver`; it does not re-implement any of it.
- `spec-mcp-server.md` fixes design principle 4 ("`access_level` and `tenant_id` are never
  caller-supplied") and states that resolving them "from the caller's authenticated identity" is an
  adapter concern that stays in `mcp-server` — this spec is the mechanism that resolution calls.
- `spec-wiki.md` fixes that the wiki resolves *which tenant* a request is for and applies a single
  fixed `access_level` per tenant (`wiki.tenant_config.access_level`), never a per-visitor tier.
- `spec-fact-context.md` fixes the `sensitivity`/`access_level` model this module produces an input
  to but never enforces.

What this spec newly decides: the `Principal`/`Credential`/`IdentityResolver` contract, the
pluggable credential-adapter axis (API-key, wiki request-resolution, OAuth-later), the dependency
on `tenancy/` for tenant-usability, the `identity` schema and the resolution-time bootstrapping
subtlety its credential store shares with `tenancy.tenant`, and the composition-root wiring per
transport.

## Problem

Three already-accepted or drafted specs each defer the same dependency to "a caller-identity
system that doesn't exist yet":

- `spec-mcp-server.md` (**Non-goals**): "Caller authentication/identity system. Needed to actually
  populate `access_level` and `tenant_id` in production… a separate concern from this spec's
  tool/resource contract."
- `spec-tenancy.md` (**Open questions**): "How a request's `tenant_id` is actually resolved
  (subdomain, path prefix, auth token) … still blocked on a caller-identity/auth system that
  doesn't exist anywhere in the project yet … **Both fields should resolve from the same system
  when it's built, not two parallel ones.**"
- `spec-wiki.md` (**OQ3**): "Tenant identity/resolution mechanism — subdomain vs. path prefix vs.
  auth-token mapping is unresolved, and depends on a caller-identity system knowhow doesn't have
  yet."

`query_context` carries two fields (`tenant_id`, `access_level`) that every spec insists are
server-injected and hard-filtered inside `indexing/`, but nothing anywhere *produces* them. Left
unspeced, the two failure modes are the ones `spec-tenancy.md`'s open question already names:
(a) each transport (`mcp-server/`, `wiki/adapters/http`) grows its own inline auth-lookup logic —
two parallel identity systems that drift, duplicate the tenant-status check, and each have to get
the "ignore caller-supplied `access_level`" rule right independently; or (b) that logic leaks past
the transport edge into `search/`/`indexing/`, putting authentication business rules in modules
that are supposed to only ever *see* already-resolved values. This spec resolves the deferral once,
for every transport, the same way `spec-tenancy.md` resolved multi-tenancy once for every
tenant-owning module.

## Position and dependencies

**New shared module `identity/`**, sitting beside `embedding/`, `enrichment/`, and `tenancy/` in
`spec-modules.md`'s module list — a concept multiple modules need identically (every transport that
faces an external caller), pulled out into its own module rather than nested under whichever
transport needed it first, per architecture rule 6 and the same reasoning `spec-modules.md` gives
for `embedding/`. It is a **leaf like `tenancy/`, except it depends on `tenancy/`**: it consumes
`tenancy/`'s `TenantResolver` port and nothing else.

```
identity/
  domain/     Principal, Credential value objects; Resolved DTO;
              IdentityResolver (primary/driving port — transports call in);
              CredentialStore driven ports (ApiKeyStore, WikiIngressStore — identity/app
              calls out); TenantResolver dependency is tenancy/'s public port, consumed
              across the module boundary. No framework/HTTP types anywhere here (rule 4).
  app/        the credential-adapter resolvers implementing IdentityResolver
              (ApiKeyResolver, WikiRequestResolver), each composing a CredentialStore
              lookup with the TenantResolver usability check.
  adapters/
    postgres/ CredentialStore implementations — owns the `identity` schema exclusively.
```

`identity/` is consumed by the **transport adapters at the request edge** — `mcp-server/` and
`wiki/adapters/http` — each of which calls `IdentityResolver.resolve(...)` once per request,
receives a `Principal`, and injects `principal.tenantId`/`principal.accessLevel` into
`query_context` before any `search/app` call. `search/`, `indexing/`, `embedding/`, and
`enrichment/` **do not depend on `identity/`** and never see a `Credential` or a `Principal` — they
only ever see the already-resolved `tenant_id`/`access_level` values arriving inside `query_context`,
exactly as `spec-search.md` requires ("`tenant_id` and `access_level` arrive server-injected inside
`QueryContext` … `search/` … never accepts them from any other source"). This keeps `mcp-server/`
and `wiki/` thin (they call a port at the edge, carry no auth business logic) while giving the
authentication rules a single owning module.

**Dependency-graph delta** (amendment to `spec-modules.md`):

```
                 tenancy/  (port: TenantResolver)
                    ▲
                    │ usability check (active?)
                 identity/  (port: IdentityResolver)
                    ▲
          ┌─────────┴─────────┐  resolve(credential) at the request edge
     mcp-server/         wiki/adapters/http
       (/mcp)               (/wiki)
```

**Amended (2026-12-23, `spec-agent-notes.md`):** `agent-notes/adapters/http` is a third request-edge consumer (`agent_note_key`, adapter (e)); `accounts/` also gains the agent-key trio. Neither changes `identity/`'s outward edges.

`identity/`'s only outward edge is into `tenancy/` (the same shape `indexing/` has). Nothing points
into `identity/`'s `adapters/`; its only door is the `IdentityResolver` port (rule 14).

**Correction (2026-08-14, `docs/plans/plan-oidc-machine-credentials.md`):** the "leaf like
`tenancy/`, except it depends on `tenancy/`... it consumes `tenancy/`'s `TenantResolver` port and
nothing else" sentence above is now literally false in its strongest reading — `identity/` gained
two more direct `package.json` dependencies, `@knowhow/net-guards` and `jose`, to implement the
OAuth/OIDC machine-credential adapter below. The sentence remains true only in the narrower
`tools/module-graph.json` module-edge sense (that file still lists only `"identity": ["tenancy"]`,
per `spec-oidc-machine-credentials.md`'s own "Required amendments" — a leaf non-module dependency
like `net-guards`/`jose` earns no graph edge, matching every other consumer of those packages), not
in the stronger "nothing else at all" prose sense the original text implied. This is stated
precisely here rather than reused from any other spec's phrasing — `spec-accounts.md` and
`spec-wiki.md` were checked directly and neither mentions `net-guards` in prose, so there is no
existing wording to mirror.

## Design principles

1. **One port, many credential adapters — this is the extensibility axis.** `IdentityResolver` is
   the single primary port. Each *kind* of credential (API key, wiki ingress, later OAuth/OIDC) is
   a separate implementation behind it. Adding an authentication method is a new resolver
   implementation plus one composition-root wiring line — no consumer, no downstream module, and no
   other resolver changes. This is the `spec-connectors.md` microkernel lesson applied to
   authentication: an open-ended set of credential sources behind one stable contract.
2. **Only plain DTOs cross the port (architecture rule 10).** `Credential` is an opaque,
   *transport-normalized* value — a bearer/API-key string, or a resolved subdomain/path + shared
   secret — **never a raw HTTP request, framework request object, or live session.** The transport
   does the raw-request → `Credential` normalization at its own edge; nothing that wouldn't survive
   JSON-serialization over a network crosses into `identity/`.
3. **Resolve, never enforce.** `identity/` answers "who is this caller, which tenant, which tier"
   and returns those as data. It does **not** apply the sensitivity filter, does **not** apply
   tenant RLS, does **not** decide what a caller may see — those live in `indexing/`, the data
   owner (`spec-modules.md`; `spec-mcp-server.md`'s "Access control"). `identity/` produces the
   *inputs* to those guarantees and enforces none of them itself.
4. **`identity/` is the producer of the two server-injected fields.** `spec-mcp-server.md`
   principle 4 and `spec-tenancy.md` decision 4 both say `tenant_id`/`access_level` are
   server-resolved and never caller-supplied; this module is *where* that resolution happens. A
   value claimed by a tool argument, request body, or query string is never an input to `resolve`
   and never overrides a `Principal` field.
5. **Compose with `tenancy/` for usability; never duplicate tenant status.** Whether a resolved
   tenant may be served is `tenancy/`'s decision (its decision 5), reached through its port on every
   resolve. `identity/` never caches or re-implements the `active/suspended/offboarding` check.

## Domain model

```typescript
// identity/domain — plain data only, no HTTP/framework/DB types.

type AccessLevel = 'public' | 'internal' | 'restricted' | 'confidential'

// The authenticated caller, as it crosses back to the transport. A value object.
interface Principal {
  tenantId: string          // canonical tenancy.tenant.id (UUID as string) → query_context.tenant_id
  accessLevel: AccessLevel  //                                              → query_context.access_level
  subject: string           // stable identifier of the caller (key subject, or a wiki-ingress subject)
  scopes?: string[]         // optional coarse credential scoping; when present → query_context.scopes
                            // (a ranking signal per spec-search.md, never a hard filter). Reserved
                            // for future per-credential scoping; no v1 adapter populates it.
}

// Opaque, transport-normalized. A tagged DTO, NOT a request object. The transport builds it;
// the resolver it is wired with interprets its own variant. New auth methods add new variants
// without touching existing consumers or resolvers.
type Credential =
  | { kind: 'api_key'; token: string }
  | { kind: 'wiki_request'; ingressKey: string; sharedSecret?: string; fixedAccessLevel: AccessLevel }
  | { kind: 'webhook_token'; token: string }   // connectors/webhook/adapters/http — see (d) below
  | { kind: 'agent_note_key'; token: string }  // agent-notes/adapters/http — see (e) below (spec-agent-notes.md, proposed 2026-12-23)
  | { kind: 'oauth'; token: string }   // machine credentials — built, see (c) below
       // (spec-oidc-machine-credentials.md, docs/plans/plan-oidc-machine-credentials.md)

// The one primary port. Every transport calls this at its request edge.
interface IdentityResolver {
  resolve(credential: Credential): Promise<Resolved>
}

type Resolved =
  | { ok: true;  principal: Principal }
  | { ok: false; reason: 'unauthenticated' | 'tenant_unusable' }
```

Two, and only two, failure modes, deliberately separated:

- **`unauthenticated`** — no valid credential resolved to a principal: an unknown/expired/revoked
  API key, a bad or missing wiki shared secret, a `key_hash` miss. The caller has not proven who
  they are.
- **`tenant_unusable`** — the credential authenticated fine, but its tenant is not servable: the
  `TenantResolver` returned `suspended`, `offboarding`, or `not_found` (a credential whose
  `tenant_id` no longer exists in `tenancy.tenant`). Authentication succeeded; the tenant behind it
  cannot be served right now.

Keeping these apart lets each transport map them to its own transport-level response *before any
query runs* — a `401`/`403`-equivalent at the request edge. This is a different axis from
`spec-mcp-server.md`'s deliberate `NOT_FOUND` conflation: that rule hides *result* existence from a
caller who is already authenticated but lacks the sensitivity tier; this is *authentication* at the
boundary, upstream of any `search/app` call, so it does not (and must not) leak result existence and
does not conflict with the "no `ACCESS_DENIED`" rule, which governs query results, not the auth
handshake.

## Credential adapters (the resolvers)

All three below implement the same `IdentityResolver` port and share the same
`CredentialStore-lookup → TenantResolver-usability → Principal` skeleton, differing only in *how a
credential is looked up* and *where `accessLevel` comes from*.

### (a) API-key adapter — `ApiKeyResolver` (backs `mcp-server/`)

Handles `{ kind: 'api_key'; token }`. Hashes `token` (constant-time, strong hash — see schema),
looks the hash up in `identity.api_key` via `ApiKeyStore`, and on a hit reads the row's owned
`tenant_id`, `access_level`, `subject`, `status`. `access_level` **is owned by `identity/` here** —
an MCP API key's tier is a property of the individual credential, so it lives with the credential.
A miss, or a row whose `status != 'active'`, → `unauthenticated`. A hit → the `TenantResolver`
usability check (below) → `Principal`. This is the mechanism `spec-mcp-server.md`'s "Access control"
described as "an API key or bearer token mapped to a tier and a tenant."

### (b) Wiki request-resolution adapter — `WikiRequestResolver` (backs `wiki/adapters/http`)

Handles `{ kind: 'wiki_request'; ingressKey; sharedSecret?; fixedAccessLevel }`. Per `spec-wiki.md`,
the wiki resolves *which tenant* a request is for and applies **one fixed tier per tenant**, never a
per-visitor tier — so this adapter authenticates the *ingress*, not an individual reader:

- `ingressKey` is the transport-normalized routing identifier (subdomain such as `acme` from
  `acme.wiki.knowhow.internal`, or a path prefix such as `/wiki/acme/…`). `WikiIngressStore` maps it
  to a `tenant_id` in `identity.wiki_ingress`, optionally validating `sharedSecret` against a stored
  `secret_hash` for a gated (non-public) deployment. No mapping, or a bad secret, → `unauthenticated`.
- **`fixedAccessLevel` is supplied by `wiki/adapters/http`, not looked up here.** The fixed tier a
  tenant's wiki serves at is `wiki.tenant_config.access_level` — `wiki/`'s own data
  (`spec-wiki.md`, `spec-tenancy.md` amendment 5), which `identity/` must not read directly
  (architecture rule 11, one data owner). So the wiki transport reads its own config and passes the
  tier *in* as part of the normalized `Credential`; the resolver stamps it onto the `Principal`. It
  is still server-injected — supplied by trusted server-side infrastructure (`wiki/`) from `wiki/`'s
  data, never by the external visitor — which is exactly what `spec-wiki.md`'s "fixed tier per
  tenant" model means. `subject` is a synthetic wiki-ingress subject (e.g. `wiki:<ingressKey>`),
  since v1 has no per-reader identity.

This asymmetry — `accessLevel` *owned by* `identity/` for API keys, *supplied by* the transport for
the wiki — is deliberate and honest: the two credential models genuinely differ (a per-credential
tier vs. a fixed per-tenant policy). Forcing a false symmetry would either duplicate
`wiki.tenant_config.access_level` inside `identity/` (two owners of one fact) or make `identity/`
reach into `wiki/`'s schema (rule 11). Carrying the wiki tier through the `Credential` avoids both.

### (c) OAuth/OIDC adapter — **built** (`OAuthResolver`, machine credentials only)

**Built (2026-08-14, `spec-oidc-machine-credentials.md`, `docs/plans/plan-oidc-machine-credentials.md`).**
An external-IdP resolver for machine-to-machine callers — `mcp-server/` only, not `wiki/`. Handles
`{ kind: 'oauth'; token }`: a bearer JWT presented in the `Authorization` header, verified locally
against the issuing IdP's JWKS (`jose`'s `createRemoteJWKSet`, no introspection call) rather than
looked up by hash the way `api_key`/`wiki_request`/`webhook_token` are. Resolution never trusts a
claim on its own — it looks up the caller's `(issuer, client_id)` pair in `identity.oauth_client`
*before* verifying, so a claim can only ever narrow which registered client to check against, never
substitute for one (`spec-oidc-machine-credentials.md` Decision 5), then verifies the token's
signature, `exp`/`nbf`, exact `iss`, and `aud`/`azp` match against that registration — `azp` is
authoritative when it is a string claim, `aud` is consulted as a fallback only when it is itself a
single string (a JWT with an array `aud` and no string `azp` fails outright, since an array can't
safely stand in for a specific client match). `access_level` is **owned per-registration** in
`identity.oauth_client`, the same provenance the API-key adapter (a) already uses, since an OAuth
client registration is a credential exactly like an API key, just verified differently. `subject`
is the registered `(issuer, client_id)` pair, stringified. A signature/claim failure, an
unregistered `(issuer, client_id)`, or an unreachable JWKS endpoint at resolve time all map to
`unauthenticated` (never a partial/best-effort accept, never an unhandled exception — architecture
rule 12). Registration itself (`OAuthClientRegistrar`, an `accounts/`-gated management-plane
use case) requires the admin to submit a real, currently-valid access token for the target
`(issuer, client_id)` as proof of possession before the row is persisted — closing the
"first-registrant-wins isn't proof of ownership" gap a bare `UNIQUE(issuer, client_id)` constraint
would leave open (`spec-oidc-machine-credentials.md` Decision 9). No client secret is ever stored —
`identity.oauth_client` has no secret-shaped column at all, consistent with `identity/`'s existing
"credentials are stored hashed, never plaintext" discipline generalized one step further ("nothing
secret is stored" beats "stored hashed" when nothing needs to be presented back for comparison).
`mcp-server/`'s edge routes an incoming Bearer token to this resolver or to `ApiKeyResolver` by
token shape (`spec-mcp-server.md`'s "Access control" section, Decision 7) via a small
`DispatchingIdentityResolver` composed at `identity/app`'s own boundary — no change to the
`IdentityResolver`/`Credential` port shapes themselves. `wiki/` support, token introspection, and
`Principal.scopes` population from an OAuth token remain out of scope of this adapter (see
Non-goals) — this closes the "designed-for" extension test PRD reasoning, but only for the machine-
credential case; a human-facing external-IdP login flow is a different concern already covered by
`spec-sso.md` (removed; see git history), inside `accounts/`'s own boundary.

> **Amended (2026-12-25):** human-facing SSO (`spec-sso.md`) was removed from this repo; it is an enterprise plugin outside it. The remark above, and the "Non-goals" remark that SSO is "already resolved by `spec-sso.md`", now refer to that external plugin. This spec's machine-credential OIDC is unchanged.

### (d) Webhook-token adapter — `WebhookTokenResolver` (backs `connectors/webhook/adapters/http`,
`spec-webhook-connector.md`, decided)

Handles `{ kind: 'webhook_token'; token }`. Hashes `token` and looks the hash up in
`identity.webhook_token` via a `WebhookTokenStore`, same constant-time-by-hash-equality shape
as the API-key adapter. A miss, or a row whose `status != 'active'`, → `unauthenticated`. A hit
→ the `TenantResolver` usability check (below) → `Principal`, with `subject =
webhook:{container_id}` (the row's owned `container_id`, an application-level reference into
`connectors/webhook`'s `webhook_container` — no FK, per rule 11, since that table belongs to
another module).

**`accessLevel` is neither owned here nor supplied by the transport — it is a fixed
constant, `'public'`, stamped on every resolution.** This is a third, deliberately different
provenance from the other two adapters (API-key: owned per-credential; wiki: supplied by the
transport from its own config) — genuinely honest, not a forced symmetry, because a webhook
ingestion credential has no content-sensitivity tier to own or supply: `connectors/webhook`'s
receiver builds no `query_context` and runs no query, so the field is populated for
`Principal`-shape consistency and defense in depth, and is never actually consumed downstream.
`spec-webhook-connector.md`'s own spec documents this explicitly rather than leaving it looking
like an oversight.

A container in `status = 'disabled'` (`connectors/webhook`'s own state, not `identity/`'s) is
surfaced by the caller checking the container after a successful resolve, not by this
resolver — `identity/`'s job stops at "who, which tenant," per principle 3.

### (d2) Amended 2026-12-27 (`plan-agent-memory.md` Phase 0, P0-9): viewer identity and `memory_write`

Normative for private memory (`spec-shared-memory.md`, finding 3). Proposed, not built; the owner
confirms the gap decision before Phase 1.

- **The viewer is the member id, never `subject`.** `Principal.subject` stays a free-form
  caller label (service name, `wiki:<ingressKey>`, `user:<userId>`). Private memory never derives
  the viewer by parsing or trusting it. `Principal` gains an optional `memberId?: string` (the
  `accounts/` user id; no FK, rule 11), set only by credentials that resolve to a member
  (`agent_note_key`, from `user_id`). It is never read from a wire field.
- **The identity gap.** `identity.api_key` has no member link. Decision: an `api_key` (and
  `wiki_request`) principal with no `memberId` is org-only (fail closed): it reads `org` rows and
  cannot write private ones. The alternative, a nullable `user_id` on `identity.api_key` so a
  member-issued key acts as that member, is deferred; it needs a migration and an issue flow, and
  is a Phase 1 owner decision. Either way a missing `memberId` narrows.
- **`memory_write` capability.** `Principal` gains an optional `capabilities?: readonly
  ('memory_write')[]`. It is granted by the credential row, not by `accessLevel`, and absent means
  no write. `agent_note_key` carries it; a plain API key does not unless issued with it. The
  `knowhow_remember`/`share` tools require both `memberId` and `memory_write`.
- **Never free-form.** No adapter accepts a client-supplied viewer, owner or capability. The
  resolver result is the only source; `mcp-server` rejects a wire `viewer`/`owner` the way it
  rejects a wire `tenantId`.

### (d4) Phase 2 decisions (2026-12-27, P2-01; `spec-shared-memory.md` "Phase 2 decisions")

- `Principal` gains `memoryWrite?: boolean` (replacing (d2)'s proposed `capabilities` array) and
  `displayName?: string`. Both are set only by `AgentKeyResolver`, never read from the wire.
- Migration `identity` `0007_*`: `identity.agent_key.memory_write BOOLEAN NOT NULL DEFAULT false`;
  `identity.resolve_agent_key` returns it. Existing keys stay read-only.
- The `agent_note_key` credential is accepted on `/mcp` when `AGENT_NOTES_MCP_WRITE_ENABLED` is on, resolved to a
  principal with `accessLevel` `public` (no widening) and `memberId` set.

### (e) Agent-note-key adapter — `AgentKeyResolver` (backs `agent-notes/adapters/http`, `spec-agent-notes.md`)

**Amended (2026-12-23, `spec-agent-notes.md` D8/D13/D14, `docs/plans/plan-agent-notes.md` (removed; see git history) Phase 0;
proposed, not built).** Handles `{ kind: 'agent_note_key'; token }` (token prefix `knk_`). Hashes
`token` (the existing `domain/hash-token.ts`) and calls `identity.resolve_agent_key(hash)`; a
miss, a row whose `status != 'active'`, or a row past `expires_at` → `unauthenticated` (one
status for wrong kind, unknown, revoked and expired). A hit → the `TenantResolver` usability
check → `Principal` with `subject = user:{user_id}` (an application-level reference into
`accounts/`, no FK, rule 11). The resolver also returns the row's `display_name` (snapshotted at
key issue, 1-100 chars, title grammar) beside the `Principal` in an `agent-notes`-only result
type; the shared `Principal` shape is **not** widened. It touches `last_used_at` best-effort and
off the critical path (the `oauth-resolver.ts` pattern), and counts rejections by bounded reason
(`agent_key_rejected_total{reason=expired|revoked|unknown}`). There is no resolver-side
user-status check (rule 11); revocation on user removal is `accounts/`'s `RevokeAllAgentKeysForUser`.
`accessLevel` is not consumed by the notes edge (the stamped floor is the same `'public'`
constant as (d)); the write capability is the credential *kind*. **Restated: `Principal.scopes`
never carries write permission** — it stays a `spec-search.md` ranking signal, and a plain
`api_key`/`webhook_token`/OAuth token is rejected on the notes endpoint while an `agent_note_key`
is rejected on `/mcp` (two-way isolation, structural; *amended 2026-12-27: accepted on `/mcp` when `AGENT_NOTES_MCP_WRITE_ENABLED` is on, see (d4)*).

## Dependency on `tenancy/` — the usability gate

Every resolver, after a successful credential lookup, calls `TenantResolver.resolve(tenantId)`
(`spec-tenancy.md`'s port) purely to confirm the tenant is servable, and maps the result:

| `TenantResolution` (`spec-tenancy.md`) | `Resolved` |
|---|---|
| `{ ok: true, dbTarget }` (status `active`) | `{ ok: true, principal }` — `dbTarget` is ignored here (identity routes no tenant-scoped connection; that is `indexing/`'s/`wiki/`'s job) |
| `{ ok: false, reason: 'suspended' }` | `{ ok: false, reason: 'tenant_unusable' }` |
| `{ ok: false, reason: 'offboarding' }` | `{ ok: false, reason: 'tenant_unusable' }` |
| `{ ok: false, reason: 'not_found' }` | `{ ok: false, reason: 'tenant_unusable' }` |

This composes cleanly with `spec-tenancy.md` decision 5: tenant status is enforced once, at
`tenancy/`'s port, and `identity/` inherits that enforcement rather than re-checking status against
its own copy (it keeps none). The call is a cross-module port call, handled per architecture
rule 12 — a `TenantResolver` failure/timeout surfaces as a typed error, not a silent "assume
active."

## Data ownership and schema

**`identity/` owns an `identity` Postgres schema** in the same instance as `indexing/`/`tenancy/`
(the modular-monolith bet), holding the credential store. It is the only module that runs DDL or
issues raw reads/writes against these tables (`spec-modules.md` "Data ownership"). Credentials are
stored **hashed, never in plaintext.**

```sql
CREATE SCHEMA IF NOT EXISTS identity;

-- API keys for mcp-server/. tenant_id is the credential's owned tier+tenant binding.
CREATE TABLE identity.api_key (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),  -- FK valid: both pinned to default pool (below)
  key_hash      BYTEA NOT NULL UNIQUE,      -- strong hash of the presented token; never the token itself
  access_level  TEXT NOT NULL CHECK (access_level IN ('public','internal','restricted','confidential')),
  subject       TEXT NOT NULL,              -- caller identifier (service/agent name)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ                 -- touched on successful resolve (best-effort, async)
);

-- Wiki ingress → tenant mapping for wiki/adapters/http. No access_level here — that is
-- wiki.tenant_config's (supplied at the edge). secret_hash optional (gated deployments only).
CREATE TABLE identity.wiki_ingress (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  ingress_key   TEXT NOT NULL UNIQUE,       -- subdomain / path prefix
  secret_hash   BYTEA,                       -- NULL = ungated (public wiki); else validated on resolve
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);

-- Webhook tokens for connectors/webhook/adapters/http (spec-webhook-connector.md, decided).
-- Many rows per container by construction — rotation-with-overlap needs no separate
-- mechanism, since it's just two active rows sharing a container_id. No access_level here —
-- the resolver stamps a fixed 'public' floor, never read from this table (see credential
-- adapter (d)).
CREATE TABLE identity.webhook_token (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,      -- strong hash of the URL token; never the token itself
  container_id  UUID NOT NULL,              -- connectors/webhook's webhook_container id —
                                            -- application-level reference, no FK (rule 11:
                                            -- that table belongs to another module)
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);

-- Agent-note keys (spec-agent-notes.md, proposed 2026-12-23, migration 0005_agent_key.sql). One
-- row per key; user_id is an application-level reference into accounts (no FK, rule 11).
-- At most two active rows per user (rotation overlap): enforced by the issue use case plus a
-- constraint, race-tested. display_name is snapshotted at issue (D14). No access_level column.
CREATE TABLE identity.agent_key (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenancy.tenant(id),
  key_hash      BYTEA NOT NULL UNIQUE,      -- strong hash of the knk_ token; never the token itself
  user_id       UUID NOT NULL,
  display_name  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,       -- default 90 days (AGENT_NOTES_KEY_TTL_DAYS)
  last_used_at  TIMESTAMPTZ
);
-- Same FORCE RLS + tenant_isolation as the tables above. identity.resolve_agent_key(hash BYTEA)
-- is SECURITY DEFINER with search_path pinned (pg_catalog first), takes only the hash and
-- returns only (tenant_id, user_id, display_name, status, expires_at). Unlike the 0003
-- webhook-token migration (no REVOKE; its GRANT is commented out, so Postgres's default PUBLIC
-- execute applies), 0005 runs REVOKE ALL ON FUNCTION ... FROM PUBLIC and then an explicit
-- GRANT EXECUTE to the app role only; a test asserts has_function_privilege('public', ...) is false.

-- OAuth/OIDC machine clients for mcp-server/ (spec-oidc-machine-credentials.md, built
-- 2026-08-14). No secret column at all — resolution is local JWKS signature verification
-- against the registered (issuer, client_id), never a stored/compared secret. access_level is
-- owned per-registration, same provenance as identity.api_key. The two nullable
-- last_verification_error(_at) columns are operational-visibility only (a plan-review addition
-- beyond the PRD's schema), updated best-effort/async from a resolve-time verification failure,
-- never on the critical resolve path, never cleared on success (so an admin can see both
-- "still failing" and "last failed at T, may now be fixed").
CREATE TABLE identity.oauth_client (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                   UUID NOT NULL REFERENCES tenancy.tenant(id),
  issuer                      TEXT NOT NULL,
  client_id                   TEXT NOT NULL,
  access_level                TEXT NOT NULL CHECK (access_level IN ('public','internal','restricted','confidential')),
  status                      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  last_verification_error     TEXT,
  last_verification_error_at  TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (issuer, client_id)
);
```

`identity.webhook_token`, `identity.agent_key` and `identity.oauth_client` each get the same base-table
`FORCE ROW LEVEL SECURITY` + `tenant_isolation` policy as `identity.api_key`/`identity.wiki_ingress`
above, and the same `SECURITY DEFINER` resolution-path treatment as the rest
(`identity.resolve_webhook_token(hash BYTEA)`, `identity.resolve_oauth_client(issuer TEXT,
client_id TEXT)`) — see "The resolution-time subtlety" below, which applies identically to all
four tables. `identity.resolve_oauth_client` returns only `(tenant_id, access_level, status)`; the
resolver's own JWKS signature/claim verification happens in `identity/adapters/http`, outside this
function — the `SECURITY DEFINER` function's job is strictly the by-`(issuer, client_id)` lookup
that yields the tenant, same division of labor the other three resolution functions already have
between "look the credential up" and "verify it."

### The resolution-time subtlety (bootstrapping before a tenant context exists)

The credential store has the same bootstrapping property `spec-tenancy.md` decision 3 identified
for `tenancy.tenant`: **resolving a credential is what *yields* the tenant** — you look a key up
*to discover* which tenant it belongs to — so the resolution lookup cannot presuppose a tenant
context. Two consequences, both structural, not configurable:

1. **The credential store lives on the default pool, always — never itself `db_target`-routed.**
   Routing a connection needs a tenant's `db_target`, which you learn *from* the credential; a
   store you must already know the tenant to read cannot be the thing that tells you the tenant.
   `identity/`'s Postgres adapter is wired to exactly one fixed pool at the composition root, with
   no `TenantResolver`-driven routing step of its own (it *calls* `TenantResolver` for status, but
   does not route its *own* connection by it) — identical to how `tenancy/`'s own adapter is pinned
   (decision 3). Because both `identity`'s credential tables and `tenancy.tenant` are pinned to the
   same default pool, the `tenant_id` foreign key above is actually valid — unlike
   `wiki.tenant_config`, whose data may be routed to a `db_target` and so can only hold an
   application-level reference (`spec-tenancy.md` amendment 5).

2. **The by-`key_hash` resolution path cannot be gated by the standard RLS predicate.** The default
   tenant policy `USING (tenant_id = current_setting('app.tenant_id')::uuid)` (`spec-tenancy.md`
   decision 1) fails *closed* when `app.tenant_id` is unset — which is correct for tenant-scoped
   *query* paths but fatal for the *resolution* path, where `app.tenant_id` is unset by definition
   (there is no tenant yet). The design resolves this without weakening isolation:
   - The base tables carry `tenant_id` and get `ENABLE`/`FORCE ROW LEVEL SECURITY` with the standard
     `tenant_id = current_setting('app.tenant_id')::uuid` predicate. This governs the **management
     path** — issuing, listing, rotating, and revoking a *given tenant's* credentials, which always
     runs with a known tenant context (`SET LOCAL app.tenant_id`) — so a tenant-scoped admin
     operation can never touch another tenant's credentials. `SET LOCAL`, never bare `SET`, per
     decision 1.
   - The **resolution path** goes through a `SECURITY DEFINER` function
     (`identity.resolve_api_key(hash BYTEA)` / `identity.resolve_wiki_ingress(key TEXT)` /
     `identity.resolve_webhook_token(hash BYTEA)`) that
     performs the single-row equality lookup and returns only the matched row's principal fields.
     The resolution DB role has *no* direct `SELECT` on the base tables — only `EXECUTE` on these
     functions — so it can neither enumerate the store nor read a row it doesn't already hold the
     exact secret/key for. Isolation on this path rests on the unguessable secret + the unique
     `key_hash`/`ingress_key` (you can only retrieve a row if you already present its credential),
     exactly as `tenancy.tenant`'s isolation rests on application-layer restriction rather than RLS.
     This is the precise, fail-safe reconciliation of "`tenant_id` + RLS on the table" *and*
     "resolution works before any tenant context is set."

`last_used_at` is updated best-effort/asynchronously and is never on the critical path of a resolve
(a failed touch must not fail authentication — architecture rule 12).

## Composition root wiring

Per architecture rules 5 and 13, the composition root — under `identity/`'s own config namespace
(`IDENTITY_*`), never commingled with another module's — wires:

- **`identity/`'s own fixed connection** to the `'default'` pool (from `spec-tenancy.md`'s pool
  map), with no routing step of its own — the pinned resolution-time registry above.
- **`identity/`'s `TenantResolver` dependency** into `tenancy/`'s port (the one outward edge).
- **Which `IdentityResolver` implementation backs each transport:**
  - `mcp-server/` ← `ApiKeyResolver` (over `ApiKeyStore`).
  - `wiki/adapters/http` ← `WikiRequestResolver` (over `WikiIngressStore`).
  - `connectors/webhook/adapters/http` ← `WebhookTokenResolver` (over `WebhookTokenStore`) —
    `spec-webhook-connector.md`, decided.
  Each transport is handed exactly the resolver appropriate to its credential kind, so the tagged
  `Credential` variants never cross wires — a transport only ever produces the variant its wired
  resolver handles. Adding OAuth later is one more binding here.
- **Credential-adapter config** (hash algorithm/parameters, whether the wiki deployment is gated,
  per-transport resolver selection) all under `IDENTITY_*`.

No module constructs its own `IdentityResolver`; every consumer receives it injected at this one
edge, so extracting `identity/` into its own service later is a wiring change, not a rewrite.

## Access-control boundary — three orthogonal guarantees

Getting these confused is the actual risk, so they are stated crisply and kept apart — the same
discipline `spec-wiki.md`'s "Access control" section applies:

| Guarantee | Question | Where it is *resolved* | Where it is *enforced* |
|---|---|---|---|
| **Authentication + coarse authorization** | "Who is this caller, and which tenant/tier?" | **`identity/`** (this spec) — produces `Principal { tenantId, accessLevel }` | Nowhere by `identity/` — it resolves inputs only |
| **Sensitivity** | "What may they see?" | — (`access_level` is an input from above) | `indexing/`: `fact_context.sensitivity` vs. `access_level` hard filter (`spec-fact-context.md`) |
| **Tenant isolation** | "Whose data is this?" | — (`tenant_id` is an input from above) | `indexing/`: `tenant_id` + RLS (`spec-tenancy.md`) |

`identity/` resolves the inputs to the latter two guarantees and **enforces neither itself.** This
is the clean division `spec-mcp-server.md`, `spec-tenancy.md`, and `spec-search.md` all already
assume: enforcement can only live in `indexing/`, the sole owner of the tables those filters run
against; `identity/` sits one step upstream of even the transport, turning a raw credential into the
two values those filters key on.

### How the server-injected `query_context` fields get populated

The concrete edge flow both `spec-mcp-server.md` and `spec-wiki.md` deferred:

```
raw request  ──(transport normalizes, no framework type crosses)──▶  Credential
Credential   ──IdentityResolver.resolve──▶  Resolved
  { ok:false } ──▶ transport returns a 401/403-equivalent, no search/app call made
  { ok:true, principal } ──▶ query_context.tenant_id    = principal.tenantId
                              query_context.access_level = principal.accessLevel
                              (query_context.scopes      = principal.scopes, if present)
                          ──▶ search/app.Search / GetRef / GetRelated (spec-search.md)
```

A caller-supplied `tenant_id`/`access_level` in a tool argument or request body is never read into
`Credential` and never overrides a `Principal` field — the fields are *only* ever set from the
resolved `Principal`, satisfying `spec-mcp-server.md` principle 4 and `spec-tenancy.md` decision 4
at their single point of truth.

## Testing implications (per `docs/rules/rule-testing.md`)

- **Unit (majority — nearly everything):** each resolver's logic against a **faked
  `CredentialStore` and a faked `TenantResolver`**, covering every `Resolved` outcome:
  `unauthenticated` (miss, `revoked` row, bad wiki secret), `tenant_unusable` (each of
  `suspended`/`offboarding`/`not_found` from `TenantResolver` mapped correctly), and the successful
  `Principal` shape for both adapters — including that the API-key path takes `accessLevel` from the
  stored row and the wiki path takes it from the supplied `Credential`. A dedicated property test
  for principle 4: **a caller-supplied `tenant_id`/`access_level` is ignored** — a `Principal`
  field is only ever the resolved value, never an echo of caller input. None of these spin up
  Postgres.
- **Integration (few, one per adapter):** one test of `identity/adapters/postgres` against **real
  Postgres**, proving (a) the `key_hash`/`ingress_key` lookup works through the `SECURITY DEFINER`
  resolution path with `app.tenant_id` unset (resolution before a tenant context, the bootstrapping
  property), and (b) the base-table RLS actually blocks the management path from reading another
  tenant's credentials — a missing `SET LOCAL` returns zero rows, not another tenant's keys, the
  same fail-closed correctness property `spec-tenancy.md`'s integration suite mandates for every
  tenant-owning module. Hashing is a pure unit concern, not re-tested here.
- **E2E (fewest):** **no new E2E.** Authentication folds into the single system E2E
  `spec-modules.md`/`spec-mcp-server.md` already anticipate — ingest via a connector → retrieve via
  an MCP tool call — which now enters through a resolved `Principal` rather than a hand-injected
  `query_context`. A second E2E asserting auth again would duplicate the integration coverage above,
  which the pyramid flags as a violation.

## Required amendments to other specs — APPLIED

Same convention as `spec-tenancy.md`/`spec-llm-observability.md`: applied to the target docs,
recorded here as the record of what `identity/` closed, using the established `~~strikethrough~~`
+ "**Resolved:**" convention.

1. **`spec-modules.md`** — added `identity/` to the module list beside `tenancy/` (a shared leaf
   that *depends on* `tenancy/`); added the `identity/ → tenancy/` and `mcp-server/`/`wiki →
   identity/` edges to the dependency graph; added `identity`'s credential store to "Data
   ownership" (sole owner of the `identity` schema); added `identity/`'s per-transport resolver
   binding + fixed default-pool connection + `TenantResolver` dependency to the "Composition root"
   list. Notes that `mcp-server/`/`wiki/` gaining a request-edge dependency on `identity/`'s port
   refines, not contradicts, "`mcp-server/` depends on nothing but `search/app`" — it is the
   adapter-level auth resolution `spec-mcp-server.md` already located in the transport.
2. **`spec-mcp-server.md`** — Non-goals: ~~"Caller authentication/identity system"~~ →
   **Resolved by `spec-identity.md`** (`ApiKeyResolver` backs `mcp-server/`; `access_level`/`tenant_id`
   are populated from the resolved `Principal`). "Remaining open decisions": ~~"Caller
   authentication/identity system that populates `access_level`"~~ → **Resolved by
   `spec-identity.md`.**
3. **`spec-tenancy.md`** — Open questions: ~~"Caller-identity system"~~ → **Resolved by
   `spec-identity.md`** — both `tenant_id` and `access_level` now resolve from the one system
   (`identity/`), exactly as that open question required ("not two parallel ones"). Notes
   `identity/` as a new consumer of `TenantResolver` (usability gate).
4. **`spec-wiki.md`** — OQ3: ~~"Tenant identity/resolution mechanism"~~ → **Resolved by
   `spec-identity.md`** (`WikiRequestResolver` maps ingress → tenant; `wiki.tenant_config
   .access_level` is supplied at the edge and remains `wiki/`-owned). The Multi-tenancy section's
   question 1 ("how a request knows its tenant") is now answered.
5. **`docs/documentation_index.md`** — added an `identity/`/`spec-identity.md` row to the document
   table, updated the system-overview identity/auth line, and folded `spec-identity.md` into the
   decided/normative spec list.

## Amended 2026-12-25 (`plan-rag-gaps-2026-12.md` (removed; see git history), Phase 0; built in Phase 7): `Principal.scopes` population

`Principal.scopes` has been declared reserved ("never present"); its only reader is `mcp-server`'s `buildQueryContext`.
Phase 7 lets an `api_key` credential carry an optional default scope set: an expand-only nullable `default_scopes text[]`
column (next free identity migration index at the time of writing: `0006`; the implementer re-reads it), an optional
`defaultScopes` on `IssueApiKeyInput` (non-empty strings, at most 20 entries of at most 100 characters), and the api-key
resolver populates `Principal.scopes` from it. Only `api_key` gets a default (Q10); agent keys and OAuth principals get none.
The `Principal.scopes` doc comment is updated accordingly. `ApiKeySummary` (and the accounts list-api-keys response) also returns `defaultScopes` when set (code review round 1). Migration `0006` preserves the old `resolve_api_key` EXECUTE ACL across its drop-and-recreate.

Rules: an explicit `query_context.scopes` **replaces** the default (never merged; INV-S8). The default **never affects
authorization or the candidate set** in non-strict mode: two principals with the same `access_level` and different
`Principal.scopes` get the same candidates, differing only in order (scopes drive `scopeWeight`) and annotations (INV-S9);
this is a stated behaviour change for keys that get a default. Issuing a default is **admin-only** through the existing
CASL rule; member self-issue routes do not accept it. Read-side kill switch `IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED`
(default on): off leaves `Principal.scopes` unset even for keys carrying a default. The migration applies before the
resolver code that selects the column. Editing or deleting a project never touches key defaults; a stale tag fails closed
under strict mode and is a visible empty result otherwise. Counters:
`identity_credential_default_scopes_total{credential="api_key"}` (at issue) and
`identity_credential_default_scopes_applied_total` (when a default is applied to a request).

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | New module, or fold auth into each transport? | New shared module `identity/`, one owner for all transports — avoids the two-parallel-systems drift `spec-tenancy.md`'s open question named |
| 2 | One port or per-transport ports? | One primary port `IdentityResolver`; credential *kinds* are pluggable implementations behind it (the extensibility axis) |
| 3 | What crosses the port? | Opaque, transport-normalized `Credential` (tagged DTO) in, `Resolved` DTO out — never a raw request/session (rule 10) |
| 4 | Failure taxonomy | Two modes: `unauthenticated` (no valid credential) vs. `tenant_unusable` (valid credential, tenant not `active`) — mapped to a transport 401/403 before any query |
| 5 | Where does `access_level` come from per adapter? | API-key: owned in `identity.api_key` (per-credential tier); wiki: supplied at the edge from `wiki.tenant_config` (fixed per-tenant tier), never read from `wiki/`'s schema by `identity/` |
| 6 | Tenant status check | Composed via `tenancy/`'s `TenantResolver` on every resolve; never re-implemented or cached (composes with tenancy decision 5) |
| 7 | Where does the credential store live? | Default pool, always, never `db_target`-routed — same bootstrapping constraint as `tenancy.tenant` (tenancy decision 3) |
| 8 | RLS vs. resolution-before-tenant-context | Base tables get `tenant_id` + FORCE RLS for the management path; the by-hash resolution path uses a `SECURITY DEFINER` function (no direct `SELECT` for the resolution role) so it works with `app.tenant_id` unset without weakening isolation |
| 9 | OAuth/OIDC in v1? | Yes, machine credentials only — see `spec-oidc-machine-credentials.md` (built 2026-08-14: local-JWKS-verified `OAuthResolver`, `identity.oauth_client`, no client secret ever stored) |
| 10 | Is write capability a scope on `api_key`? (*Amended 2026-12-23, `spec-agent-notes.md` D8*) | No — a new `agent_note_key` credential kind with its own `identity.agent_key` table and `resolve_agent_key`, because `Principal.scopes` is a ranking signal that must not carry write permission, changing the frozen `resolve_api_key` signature is riskier, and a distinct kind makes the two-way isolation (notes endpoint vs `/mcp`) structural. Follows the `webhook_token` trio; adds expiry, per-user two-active limit and a `display_name` snapshot (D14), and `REVOKE ALL ... FROM PUBLIC` on the `SECURITY DEFINER` function |

## Open questions

- ~~**Concrete external IdP/SSO integration.**~~ **Resolved by
  `spec-oidc-machine-credentials.md`** — for machine (client-credentials) callers: token validation
  is local JWKS verification (no introspection), `tenant_id`/`subject` mapping is by registered
  `(issuer, client_id)` looked up before any claim is trusted (never a trusted claim on its own),
  and the tier is owned per-registration in `identity.oauth_client`, the same provenance the
  API-key adapter already uses. A human-facing external-IdP login flow is a separate concern,
  already resolved inside `accounts/`'s own boundary by `spec-sso.md` — not this spec's `oauth`
  `Credential` variant, which is machine-credential-only.
- **Key rotation / revocation operational runbook.** The schema supports revocation (`status`) and
  rotation (issue-new-then-revoke-old against the unique `key_hash`), but the operational steps —
  issuance UI/CLI, rotation cadence, emergency mass-revoke, `last_used_at`-driven staleness pruning —
  are an ops runbook, not an architecture decision, and are not written here (parallel to
  `spec-tenancy.md`'s deferred tenant-provisioning runbook).
- **Per-credential scopes as coarse authorization.** (*Restated 2026-12-23, `spec-agent-notes.md`:
  `Principal.scopes` never carries write permission; write capability is the `agent_note_key`
  credential kind, see (e).*) `Principal.scopes` is reserved and flows to
  `query_context.scopes` (a `spec-search.md` ranking signal) when present, but no v1 adapter
  populates it and its use as an actual authorization boundary (vs. a ranking hint) is not decided —
  revisit if a real "this key may only see scope X" requirement appears.

## Non-goals

- **OAuth/OIDC for machine credentials — built, see (c) above; what remains a non-goal of *this*
  adapter is narrower.** `wiki/` support (the `oauth` `Credential` variant backs `mcp-server/`
  only), token introspection (verification is local-JWKS-only, never a call to an introspection
  endpoint), and `Principal.scopes` population from an OAuth token (reserved, still unpopulated by
  any v1 adapter) remain deferred — see `spec-oidc-machine-credentials.md`'s own Non-goals for the
  full list. Human-facing external-IdP login (SSO) is a wholly separate concern, already resolved
  by `spec-sso.md` inside `accounts/`'s own boundary, not by this variant.
- **Per-reader authentication within a wiki tenant** — `spec-wiki.md` fixes a single fixed tier per
  tenant; `identity/` authenticates the *ingress*, not individual wiki visitors. A per-visitor wiki
  auth model would be a new resolver, out of scope here.
- **Enforcing sensitivity or tenant isolation** — those are `indexing/`'s (`spec-fact-context.md`,
  `spec-tenancy.md`); `identity/` produces their inputs and enforces neither (principle 3).
- **A UI or API for credential CRUD** — `identity/app` exposes whatever use cases its consumers need
  (starting with `resolve`, plus management use cases for issue/revoke); a management surface is a
  separate concern, mirroring `spec-tenancy.md`'s same non-goal for tenant CRUD. *Amended by
  `spec-accounts.md` (accepted 2026-07-27):* that surface's backend now exists — `accounts/` is
  the first real management-surface caller. `issue` was already built (`ApiKeyIssuer` port +
  `IssueApiKey` use case); `spec-accounts.md` adds the two anticipated siblings following the
  same narrow-port convention (rule 14): `ApiKeyLister` (`list({ tenantId })` returning summary
  DTOs — never `key_hash`; the raw token is unrecoverable by design) and `ApiKeyRevoker`
  (`revoke({ tenantId, keyId })`, idempotent). `accounts/` calls these ports and never touches
  `identity.api_key` directly (rule 11). *Further amended by `spec-webhook-connector.md`
  (decided):* the same narrow-port trio, for the same reason, over `identity.webhook_token`:
  `WebhookTokenIssuer` (`issue({ tenantId, containerId })` — the raw token is shown once,
  unrecoverable afterward, same as `ApiKeyIssuer`), `WebhookTokenLister`
  (`list({ tenantId, containerId })` returning summary DTOs incl. `lastUsedAt`, the rotation
  cutover signal — never `key_hash`), and `WebhookTokenRevoker` (`revoke({ tenantId, tokenId
  })`, idempotent). `accounts/`'s management plane is this trio's caller too, gated by the
  same admin CASL rules as the API-key trio; `connectors/webhook/` never touches
  `identity.webhook_token` directly (rule 11). *Further amended by `spec-agent-notes.md`
  (2026-12-23, proposed):* the same narrow-port convention over `identity.agent_key`:
  `AgentKeyIssuer` (`issue({ tenantId, userId, displayName })`, raw token shown once),
  `AgentKeyLister` (summary DTOs incl. `lastUsedAt` and `expiresAt`, never `key_hash`),
  `AgentKeyRevoker` (`revoke({ tenantId, keyId })`, idempotent) and `AgentKeyRevokeAll`
  (`revokeAllForUser({ tenantId, userId })`, idempotent, used on user removal). `accounts/`'s
  management plane is the trio's caller; `agent-notes/` never touches `identity.agent_key`
  directly (rule 11).
- **Session management / token issuance formats** (JWT minting, refresh tokens, cookies) — v1
  credentials are opaque bearer keys and wiki ingress secrets; richer session machinery arrives, if
  at all, with the OAuth adapter.

## Prior art

`justos`'s knowledge-base services predate any multi-tenant caller-identity boundary, so there is no
direct auth module to carry over. The design instead reuses two patterns already load-bearing
elsewhere in this repo: the shared-leaf-module shape of `tenancy/`/`embedding/` (`spec-modules.md`),
and the microkernel/pluggable-adapter axis of `spec-connectors.md` — here an open-ended set of
*credential sources* behind one stable `IdentityResolver` contract, the exact analogue of
`connectors/`'s open-ended set of *content sources* behind one `Connector` SPI.

## Amendment (2026-12-25): human SSO is a plugin, not an `identity/` credential

Human single sign-on never becomes a `Credential` variant here: it ends in an `accounts/` session, which is not an `identity/`
concern. It is delivered by the optional enterprise plugin behind `SsoLoginPort`/`SsoAdminPort` (`spec-tier1-sso-extraction-port.md`,
`docs/adr/0009`). The machine-credential OIDC adapter described above is unaffected and does not use the plugin.

### (d3) Phase 1 decisions (2026-12-27, P1-03; `spec-shared-memory.md` "Phase 1 decisions")

- `Principal.memberId` is set only by `AgentKeyResolver`. An `api_key` or `wiki_request` principal without
  `memberId` is org-only (fail closed). Decided for Phase 1: no `identity.api_key` member link.
- `/mcp` has no member credential in Phase 1, so `viewer` is `null` on every real MCP request; the D5
  relaxation (`memory_write` member credential on `/mcp`) is Phase 2. Member viewers are exercised through
  `QueryContext.viewer` and the notes listener.
- Metric `memory_viewer_missing_total{surface,reason}`: `expected_no_member` for these principals,
  `member_credential_without_member_id` is an identity bug.

## Amendment 2026-12-29: memory groups (G0; proposed, nothing built)

Source: `docs/specs/spec-shared-memory.md` "Phase G decisions" and `docs/plans/plan-memory-groups.md`. `Principal.groupIds?: string[]` is set only by `AgentKeyResolver`, like `memberId`, never from `subject` and never from the wire. `identity/domain` owns a narrow port `MemberGroupLookup.groupIdsFor(tenantId, userId)` bridged to `accounts/` at the composition root (identity cannot import accounts). Fail-closed table: any throw, timeout (`@knowhow/timeouts`) or malformed id yields `[]`, narrowing to org plus own, counted in `memory_group_lookup_total{outcome=ok|empty|error|timeout}`; the result is per request and never cached (G-D8); the set is deduplicated and sorted; directory-sourced memberships older than the staleness limit (default 24 h) are excluded. Principals without a member (public keys, plain `api_key`, webhook tokens, wiki) carry no groups.

### (d4) Amendment 2026-12-29: group set on the principal (plan-memory-groups.md G2; built, flag default off)

- `Principal.groupIds?: readonly string[]` is set only by `AgentKeyResolver`, from `MemberGroupLookup.groupIdsFor(tenantId, userId)` (`identity/domain/member-group-lookup.ts`), keyed by the key's own user and tenant. No other credential kind sets it (`laws/identity-member-id-only-from-agent-key.test.ts` pins this), and the dispatcher passes it through unchanged. Without a configured lookup the field is absent.
- Fail closed: a throw, a 250 ms timeout (an inline `Promise.race`; `@knowhow/timeouts` is not an `identity/` dependency and adding it needs a lockfile change, so this is a recorded deviation), a malformed id, a non-array answer or more than 200 ids yields `[]` (narrows to org plus own); the key still authenticates. Sorted, deduplicated, lower-cased. Never cached.
- Metric `memory_group_lookup_total{outcome=ok|empty|error|invalid|timeout}`, seeded at 0 (`error` = the lookup threw, `invalid` = malformed id or over-cap answer; split 2026-12-29); histogram `memory_group_lookup_duration_seconds` (unit s, buckets up to 0.25 plus 0.5, no label); no tenant, member or group label. Every non-ok failure also logs WARN `identity.group_lookup_failed` `{tenantId, outcome, error_class}` (never group ids, user ids or messages), at most once per minute per outcome per process; the indexing note catalog's own group lookup logs the same event the same way.
- Bridge at the composition root: `apps/server/src/agent-notes-runtime/member-groups.ts` (`createMemberGroups`) over accounts' `ListMemberGroupIds`; it is always on (the group flag was removed 2026-12-29); a failed or timed-out read yields an empty set in the caller (fail closed).

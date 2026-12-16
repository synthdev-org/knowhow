# Module Architecture — Decisions Spec

**Status: decided.** This spec fixes the module boundaries for the whole system — not just
indexing (already speced) but connectors (`spec-connectors.md`), embedding/enrichment, tenancy
(`spec-tenancy.md`), identity (`spec-identity.md`), search (`spec-search.md`), the MCP
surface (`spec-mcp-server.md`), and wiki (`spec-wiki.md` — accepted). Those specs implement
*within* the boundaries fixed here; they do not re-decide them.
`docs/rules/architecture.md` is the normative rulebook this spec applies; where the two
conflict, `architecture.md` wins.

## Problem

`spec-indexing.md` correctly bounds indexing as its own module, but two of its ports —
`Embedder` and `Enricher` — are also needed by the not-yet-speced search module (query
embedding, HyDE). Left undecided, the search spec would either (a) reach into indexing's
`adapters/` to reuse them, violating architecture rule 7 ("cross-module calls go through
public ports, never through reaching into another module's internals"), or (b) duplicate the
embedding/enrichment logic, which is exactly the drift `spec-indexing.md`'s two-port
`Enricher`/`ChatModel` split was designed to prevent. This spec resolves that before the search
spec gets written, the same way `spec-fact-context.md` resolved fact-context semantics before
Layers 2/4 shipped.

## The bet: modular monolith, not microservices

One deployable process, one Postgres instance, for now. Every cross-module call goes through a
port/interface exactly as if the modules were separate services communicating over a network —
the only difference is the call is in-process. This buys the decoupling benefit (swap an
adapter, test a module in isolation, reason about one bounded context at a time) without paying
network/deploy/ops overhead the team doesn't need yet. **The condition for splitting a module
out into a real service is a scaling or team-ownership reason, not a technical one** — the
ports already make that an extraction, not a redesign, when that day comes.

## Module list

```
llm-provider/     ChatModel port + provider adapters (lm-studio, bedrock, vertex implement an
                  internal RawChatModel seam; InstrumentedChatModel is the sole implementer of
                  the public ChatModel port enrichment/ depends on — spec-llm-observability.md).
                  Infra only — no prompts, no business logic. Swapped per environment
                  at the composition root. Depends on llm-usage/ (port: UsageRecorder) to
                  record every call's usage/cost/OTel emission — structurally, via the one
                  InstrumentedChatModel wrapper, not by convention at each call site.

embedding/        Embedder port + local embedding model adapter.
                  Shared by indexing (embed at ingest) and search (embed at query time).
                  Pulled out of indexing rather than nested in its adapters/, because a
                  module reaching into another module's adapters/ to reuse a concrete
                  implementation is the rule-7 red flag this spec exists to avoid.

enrichment/       One implementation (prefix-fusion, proposition/entity extraction, RAPTOR
                  cluster summaries, GraphRAG community summaries, HyDE hypothetical-answer
                  generation, wiki page synthesis, and cited-answer synthesis), built in terms
                  of llm-provider's ChatModel, behind narrow ports split by consumer
                  (architecture rule 14): Enricher (ingest arm — layers 1–4, consumed by
                  indexing/), QueryRewriter (query arm — hypotheticalAnswer/HyDE, consumed by
                  search/), PageSynthesizer (synthesis arm — synthesizePage/GetPage prose,
                  consumed by wiki/), ConflictJudge (reconciliation arm — same-subject
                  contradiction judgment, consumed by reconciliation/), and AnswerSynthesizer
                  (answer arm — cited narrative-answer synthesis for search/app's
                  SynthesizeAnswer use case, docs/plans/plan-complete-wiki.md). One module for
                  the same reason as embedding/ — same prompt machinery, same parsing, one
                  implementation class — but each caller depends only on the arm it uses:
                  indexing/ never sees query rewriting, and extracting search/ later drags a
                  one-method contract, not the whole enrichment surface. enrichment/ remains the
                  sole caller of ChatModel across all five arms (spec-llm-observability.md), so
                  wiki/ depends on enrichment/'s PageSynthesizer and search/ on its
                  AnswerSynthesizer, never on llm-provider/ directly.

tenancy/          (speced: spec-tenancy.md)
                  Tenant identity + physical-placement routing. Owns tenancy.tenant and one
                  port, TenantResolver, resolving a tenant's db_target (default shared pool,
                  or a dedicated instance) before a caller acquires a connection. Its own
                  adapter is wired to one fixed pool at the composition root, never routed
                  by the mechanism it resolves for everyone else. Depended on by every
                  module storing tenant-scoped data — indexing/, connectors/runtime/, and
                  wiki/ — and by identity/ for a
                  tenant-usability status check (not connection routing) — not by search/ or
                  mcp-server/, which never acquire a tenant-scoped connection themselves.

llm-usage/        (speced: spec-llm-observability.md — accepted)
                  Per-call, per-tenant LLM usage/cost ledger (Postgres: llm_usage_log,
                  llm_pricing) plus OTel GenAI-semantic-convention span/metric emission, for
                  every call llm-provider/'s InstrumentedChatModel makes. A shared leaf like
                  tenancy/ — depends on tenancy/'s TenantResolver (usage rows are tenant-scoped
                  data, routed the same as every other tenant table) and nothing else; depended
                  on by llm-provider/ (writes, via UsageRecorder) and, since
                  spec-llm-usage-dashboard.md, by accounts/app (reads, via GetUsageSummary/
                  GetTotalCost/ListUsageEntries — see Amendments 2026-08-25).

identity/         (speced: spec-identity.md — decided)
                  Caller-identity/authentication. Owns the identity schema (credential store)
                  and one port, IdentityResolver, turning a transport-normalized Credential
                  into a resolved Principal { tenantId, accessLevel, subject } at the request
                  edge. Pluggable credential adapters behind that one port (API-key for
                  mcp-server/, wiki-ingress for wiki/, webhook-token for
                  connectors/webhook/, OAuth later). A shared leaf like
                  tenancy/, except it depends on tenancy/ (TenantResolver, usability gate) and
                  nothing else. Consumed by the transport adapters (mcp-server/,
                  wiki/adapters/http, and connectors/webhook/adapters/http) at their request edge — not by search/ or indexing/,
                  which only ever see already-resolved tenant_id/access_level via query_context.
                  Its own adapter is pinned to the default pool (resolution yields the tenant,
                  so it cannot be db_target-routed — same bootstrapping constraint as tenancy/).

accounts/         (speced: spec-accounts.md — accepted)
                  Human user accounts and management-plane authorization: registration,
                  login (email+password), invitations, opaque server-side sessions, password
                  reset, and a binary admin/member role (CASL, docs/adr/0004) gating
                  management actions only — inviting/removing teammates, issuing/revoking
                  API keys, tenant settings. Never appears in the mcp-server/wiki query
                  path and never touches query_context. Owns the accounts schema
                  (user, invitation, session, password_reset — all hashed-credential
                  tables, pinned to the default pool like identity/'s store: every entry
                  path is a lookup that yields the tenant). Depends on tenancy/
                  (TenantResolver + TenantProvisioner), identity/ (ApiKeyIssuer,
                  ApiKeyLister, ApiKeyRevoker), and — since spec-licensing.md — licensing/
                  (LicenseStatusProvider for a read-only status display;
                  TenantEntitlementWriter.grantTrial to grant a 14-day trial at
                  RegisterAccount); depended on by nothing — a top-level entry point for
                  whatever management transport later calls it.

licensing/        (speced: spec-licensing.md)
                  Product entitlement enforcement, shared by self-hosted deployments and our
                  own managed, multi-tenant SaaS hosting alike — one LicenseStatusProvider
                  port and one valid/warning/disabled state machine, fed by one of two
                  pluggable LicenseSource adapters selected by LICENSING_MODE:
                  SelfHostedTokenSource (deployment-wide, an offline signed token + weekly
                  phone-home) or ManagedTenantSource (tenant-scoped,
                  licensing.tenant_state — pinned to the default pool like identity/'s
                  credential store, so the module depends on nothing in either mode and
                  never consumes TenantResolver). Also exposes
                  TenantEntitlementWriter (grantTrial/setLapsed/clear) for accounts/'s
                  RegisterAccount and a future billing/control-plane process. Consumed by
                  mcp-server/ and wiki/adapters/http at their request edge (query-time
                  enforcement) and by accounts/ (management-plane read plus the trial-grant
                  write) — never by search/ or indexing/.

billing/          (reserved 2026-08-18 — module boundary only, no PRD yet: see "Amendments
                  (2026-08-18, reserving billing/ ahead of its own PRD)")
                  Translates external billing-vendor events (Paddle in v1) into
                  TenantEntitlementWriter calls, and owns the vendor-customer-id <-> tenant_id
                  mapping that makes an inbound webhook resolvable to a tenant before any
                  tenant context exists — the same bootstrapping constraint identity/'s and
                  licensing/'s own stores already have. One domain port (name TBD in its own
                  PRD), implemented per vendor (adapters/paddle/ in v1, selected by a
                  BILLING_PROVIDER-shaped config value — mirrors licensing/'s own
                  LICENSING_MODE-selects-a-LicenseSource shape) so a future second vendor or a
                  vendor migration is a new adapter, not a rewrite. A true leaf like licensing/
                  itself: depends only on licensing/'s TenantEntitlementWriter port
                  (setLapsed/clear — the "future billing/control-plane process" caller
                  licensing/'s own module-list entry already named) and nothing else — no
                  tenancy/ dependency (its one table is pinned to the default pool, the same
                  bootstrapping reasoning identity/'s and licensing/'s stores use), no
                  identity/ dependency (Paddle authenticates via one deployment-wide HMAC
                  webhook secret, not a per-tenant credential — there is exactly one merchant
                  account for the whole deployment, unlike connectors/webhook/'s per-tenant
                  token model). Full behavior (which Paddle events map to setLapsed vs. clear,
                  how the initial customer_id<->tenant_id link is established at checkout
                  time, retry/replay handling, its HTTP port) is NOT decided here — this entry
                  fixes only the module's existence, data ownership, and dependency edge, so a
                  future spec-billing-paddle.md implements within an already-settled boundary
                  instead of re-litigating it.

code-analysis/    (speced: spec-code-ast-analysis.md — see Amendments 2026-09-07)
                  Tree-sitter-backed source parsing: real AST-derived chunk boundaries plus
                  static (zero-`ChatModel`) intra-file entity/relationship extraction and
                  cross-file import/call resolution for code documents. A true leaf — depends
                  on nothing else in this graph, same shape as reranking/ (a distinct
                  technique/domain concept with its own model/grammar artifact, architecture
                  rule 1) — and deliberately not folded into enrichment/, since enrichment/'s
                  whole reason for existing is being the sole `ChatModel` caller
                  (spec-llm-observability.md) and this module never calls it. Exposes
                  `CodeParser` (per-file parse → chunk units + intra-file symbols/calls +
                  unresolved imports, one Tier 1/2 language adapter each) and
                  `CrossFileResolver` (periodic batch import resolution, Tier 1 languages only:
                  TypeScript/JavaScript, PHP, Go, Python) to indexing/.

indexing/         (speced: spec-indexing.md, spec-fact-context.md)
                  Chunking, index-build use cases, owns the Postgres/AGE schema
                  (documents, chunks, embeddings, propositions, summaries, communities,
                  entities, links, fact_context, fact_supersessions).
                  Depends on embedding/ (Embedder), enrichment/ (Enricher — the ingest
                  arm), tenancy/ (TenantResolver, connection routing for its
                  tenant-scoped tables — spec-tenancy.md), and — since spec-code-ast-
                  analysis.md — code-analysis/ (CodeParser/CrossFileResolver, code documents
                  only; see Amendments 2026-09-07) via their ports, plus the shared
                  cursor-codec/ non-module leaf (its ConflictAdmin Postgres adapter's cursor
                  pagination — see Amendments 2026-08-25, same amendment that added this
                  dependency to llm-usage/); depends on nothing else beyond those.

connectors/runtime/    (speced: spec-connectors.md — decided)
                  Shared kernel, not a per-connector reimplementation or a copy-paste
                  library — resolves the "connectors/ shared scaffolding" open decision
                  below. Owns the Connector SPI (implemented by each source plugin below),
                  connector_sync_state (cursor/sync bookkeeping), scheduling, retry/backoff,
                  deletion-sweep diffing, and delivery to indexing/app. A connector never
                  calls indexing/app itself — the runtime does, on every connector's behalf,
                  so nothing can bypass IndexDocument even by accident. Also owns
                  connector_push_inbox and the IngestPushEvent/DeliverPushEvents use cases
                  (spec-webhook-connector.md) — the durable-inbox-plus-drain-loop half of
                  push ingestion, reusing the same delivery/retry/fact-context machinery as
                  the pull path; connector_sync_state and its cursor semantics are untouched
                  by this (push containers never get a row there).

connectors/<source>/   (speced: spec-connectors.md — decided; one module per source:
                  confluence, slack, github, code)
                  Source-specific fetch/delta logic implementing connectors/runtime's
                  Connector port. Each declares, in its own config, the fact-context defaults
                  spec-fact-context.md requires per source container: default scopes,
                  trust_tier, sensitivity, how asserted_at is derived. Stateless — cursor
                  persistence belongs to connectors/runtime, not to the plugin.

connectors/webhook/    (speced: spec-webhook-connector.md — decided)
                  A fifth connector-family module, structurally different from the four
                  above: it implements no SPI (nothing to poll). Its
                  adapters/http receiver normalizes an inbound POST's URL token into an
                  identity/ Credential, resolves it via IdentityResolver, maps the JSON body
                  to a SyncEvent through a per-container fieldMapping, and calls
                  connectors/runtime/app's IngestPushEvent — a producer of runtime use cases,
                  not a Connector implementer. Owns webhook_container (DB-backed,
                  management-plane-managed field mapping + fact-context defaults per
                  container — the API-key model, not composition-root YAML, since managed-
                  SaaS tenants can't touch deployment config). Stateless beyond that
                  container config — the push inbox and its drain loop are
                  connectors/runtime's, same "runtime owns delivery" rule as the pull
                  connectors.

reranking/        Reranker port + local cross-encoder ONNX model adapter
                  (Xenova/ms-marco-MiniLM-L-6-v2 default, swappable via RERANKING_MODEL).
                  A leaf, consumed only by search/ (stage 4.5, re-scoring ranked candidates).
                  Pulled out as its own module rather than a second port on embedding/ or a
                  new enrichment/ arm, because it's a distinct ML technique/domain concept
                  with its own model artifact — architecture rule 1.

search/           (speced: spec-search.md — decided)
                  Hybrid retrieval: vector search across the shared embeddings table,
                  fact-context hard-filtering/ranking (spec-fact-context.md's "Retrieval
                  requirements"), HyDE query rewriting via enrichment/.
                  Depends on embedding/ (Embedder, same port indexing/ uses),
                  enrichment/ (QueryRewriter, the query arm — indexing/ uses the ingest
                  arm), and reranking/ (Reranker, stage 4.5 re-ranking) directly, not
                  through indexing/, and on a read port indexing/
                  exposes for the actual
                  vector/context query — never queries indexing's tables directly, even
                  though today it's the same database. This is what keeps indexing's
                  schema swappable/extractable without a search-side rewrite.

mcp-server/       (speced: spec-mcp-server.md — decided)
                  Thin adapter: MCP tool definitions calling into search/app use cases.
                  No business logic — a tool handler maps MCP call → search use case →
                  MCP response, nothing else.

wiki/             (speced: spec-wiki.md — accepted)
                  Live, server-rendered, human-facing browsing/search surface over the KB.
                  Owns a dedicated wiki schema (same Postgres instance as indexing/'s, a
                  separate namespace — structural bookkeeping only: wiki.tenant_config,
                  wiki.page, wiki.redirect, wiki.structure_change_proposal). Depends on
                  search/app's Query port (page rendering, the search box) and Inventory
                  port (ReconcileStructure's bulk reads), enrichment/'s PageSynthesizer arm
                  (never llm-provider/ directly), tenancy/ (TenantResolver, its own
                  connection routing), and identity/ (IdentityResolver, via a
                  WikiRequestResolver credential adapter at its adapters/http request edge).
                  Rendered page content is never persisted — a cache, not a source of
                  truth; the structure manifest (wiki.page) is wiki/'s only durable state.

reconciliation/   (decided, implemented — spec-reconciliation.md, resolving
                  spec-fact-context.md axis 5)
                  Background peer-conflict/same-subject conflict detection, resolving each
                  detected pair to exactly one of three dispositions — supersede, split-scope,
                  or flag-unresolved — never inventing a winner. Owns zero tables of its own: a
                  pure compute/orchestration module operationally modeled on indexing/'s RAPTOR
                  and community-detection batch jobs. Candidate generation reuses indexing/'s
                  existing embeddings (no new dependency on embedding/); the contradiction
                  judgment is enrichment/'s fourth per-consumer arm, ConflictJudge. Depends on
                  indexing/ (port: ReconciliationSource — candidate generation, content fetch,
                  and the three disposition writes), enrichment/ (port: ConflictJudge — the
                  judgment call), and tenancy/ (TenantResolver, connection routing for its
                  per-tenant sweep). A second, narrower indexing/ port, ConflictAdmin (list/
                  dismiss/revert), is consumed only by accounts/'s management-plane wrappers —
                  a distinct consumer relationship from reconciliation/'s own, per architecture
                  rule 14.
```

## Dependency graph

```
connectors/confluence ─┐
connectors/slack      ─┤  implement  connectors/runtime's Connector SPI
connectors/github     ─┤  (registered at the composition root, never imported by the kernel)
connectors/code       ─┘
                         │
                         ▼
                 connectors/runtime  ──uses──▶  tenancy/  (port: TenantResolver)
                         ▲
                         │  IngestPushEvent (producer, not a Connector implementer)
                 connectors/webhook  ──uses (request edge)──▶  identity/ (port: IdentityResolver,
                         │                                      webhook_token credential)
                         ▼
                    indexing/app  ──uses──▶  embedding/      (port: Embedder)
                         │                   enrichment/     (port: Enricher — ingest arm)
                         │                   tenancy/        (port: TenantResolver)
                         │                   code-analysis/  (ports: CodeParser,
                         │                                    CrossFileResolver — code
                         │                                    documents only; see Amendments
                         │                                    2026-09-07)
                         ▼
                 indexing's read port
                         ▲
                         │
                    search/app  ──uses──▶  embedding/  (port: Embedder)
                         ▲                 enrichment/ (port: QueryRewriter — query arm;
                         │                              AnswerSynthesizer — answer arm, backs
                         │                              SynthesizeAnswer, docs/plans/
                         │                              plan-complete-wiki.md)
                         │                 reranking/  (port: Reranker — stage 4.5 rerank)
                    mcp-server/  ──uses (request edge)──▶  identity/ (port: IdentityResolver)
                                                                │
                    wiki/adapters/http ──uses (request edge)──▶─┤
                                                                ▼
                                                           tenancy/ (port: TenantResolver,
                                                                     usability status check)

                    wiki/  ──uses──▶  enrichment/ (port: PageSynthesizer — synthesis arm)
                                        — NEVER llm-provider/ directly
                                        (spec-llm-observability.md's sole-ChatModel-caller
                                        guarantee; the LLM call stays inside enrichment/)

licensing/'s consumers hang off it alone — drawn as its own flat block for the same reason
(spec-licensing.md):

mcp-server/         ──uses (request edge)──▶  licensing/  (port: LicenseStatusProvider)
wiki/adapters/http  ──uses (request edge)──▶
accounts/           ──uses──▶                 (also: TenantEntitlementWriter.grantTrial —
                                                write, at RegisterAccount)
billing/            ──uses──▶                 (TenantEntitlementWriter.setLapsed/.clear —
                                                write, the future billing/control-plane
                                                caller reserved but not yet implemented;
                                                see "Amendments (2026-08-18, reserving
                                                billing/ ahead of its own PRD)")
licensing/          ──uses──▶  (nothing — a true leaf in either mode; both its tables are
                                pinned to the default pool, spec-licensing.md)

The LLM chain hangs off enrichment/ alone — drawn as its own flat block so it cannot be
misread as belonging to any module above:

enrichment/    ──uses──▶  llm-provider/  (port: ChatModel — sole implementer
                                          InstrumentedChatModel, spec-llm-observability.md)
llm-provider/  ──uses──▶  llm-usage/     (port: UsageRecorder)
accounts/      ──uses──▶  llm-usage/     (ports: GetUsageSummary/GetTotalCost/ListUsageEntries —
                                          spec-llm-usage-dashboard.md's read-only dashboard/CSV-
                                          export routes; see Amendments 2026-08-25)
llm-usage/     ──uses──▶  tenancy/       (port: TenantResolver)

reconciliation/  ──uses──▶  indexing/  (port: ReconciliationSource — candidate generation via
                                        existing embeddings, content fetch, and the
                                        supersede/split-scope/flag-unresolved disposition writes)
                             enrichment/ (port: ConflictJudge — one of five per-consumer arms,
                                        alongside Enricher/QueryRewriter/PageSynthesizer/
                                        AnswerSynthesizer)
                             tenancy/    (port: TenantResolver — per-tenant sweep connection
                                        routing)

The management plane hangs off tenancy/, identity/, and — since spec-licensing.md —
licensing/ alone; nothing depends on accounts/:

accounts/  ──uses──▶  tenancy/   (ports: TenantResolver — usability check;
                                  TenantProvisioner — idempotent tenant creation)
           ──uses──▶  identity/  (ports: ApiKeyIssuer, ApiKeyLister, ApiKeyRevoker —
                                  API-key management on behalf of an authorized admin;
                                  NEVER IdentityResolver — accounts/ is not in the
                                  query-time request path, spec-accounts.md)
           ──uses──▶  licensing/ (ports: LicenseStatusProvider — read, GetLicenseStatus;
                                  TenantEntitlementWriter.grantTrial — write, at
                                  RegisterAccount; spec-licensing.md — see licensing/'s own
                                  flat block above for its mcp-server/wiki/adapters/http
                                  consumers)
           ──uses──▶  indexing/  (port: ConflictAdmin — list/dismiss/revert conflict
                                  resolutions; spec-reconciliation.md — a separate, narrower
                                  port from reconciliation/'s own ReconciliationSource, per
                                  architecture rule 14: a human-admin-action consumer
                                  relationship, not a background-job one)
           ──uses──▶  wiki/      (port: ConfluenceExportConfigAdmin — create/update/disable a
                                  tenant's Confluence export config; docs/plans/
                                  plan-complete-wiki.md, spec-accounts.md's amendment — a
                                  management-plane wrapper consumer relationship, the same
                                  "accounts/ wraps another module's admin port" shape as its
                                  WebhookContainerAdmin/ConflictAdmin edges above)
```

Nothing points upward or sideways into another module's `adapters/`. `embedding/` and
`enrichment/` sit beside indexing/search rather than under either — `embedding/` consumed
identically by both, `enrichment/` through per-consumer arms of one implementation (`Enricher`
at ingest, `QueryRewriter` at query time, and `PageSynthesizer` at wiki page synthesis —
architecture rule 14's one-narrow-port-per-consumer shape). Putting either under `indexing/`
would make `search/` depend on `indexing/`'s
internals just to embed a query. `tenancy/` sits the same way but has no further dependencies of
its own — it's a leaf
that `indexing/`, `connectors/runtime/`, and `wiki/` call for connection
routing, plus `identity/` for a status-only usability check, plus `llm-usage/` for its own
usage-row routing — and nothing else consumes. `llm-usage/` is a further shared
leaf, depending
only on `tenancy/`, consumed by `llm-provider/`'s `InstrumentedChatModel` (`spec-llm-observability.md`)
and, since `spec-llm-usage-dashboard.md`, by `accounts/app`'s read-only usage-dashboard/CSV-export
use cases (`GetUsageSummary`/`GetTotalCost`/`ListUsageEntries` — see Amendments 2026-08-25).
`identity/` is a second shared leaf, depending only on `tenancy/`: the transport adapters
(`mcp-server/`, `wiki/adapters/http`, and — since `spec-webhook-connector.md` —
`connectors/webhook/adapters/http`) call its `IdentityResolver` at the
request edge to turn a credential into a `Principal`, then inject the resolved
`tenant_id`/`access_level` into `query_context` — so `search/` and `indexing/` never depend on
`identity/` and only ever see already-resolved values (`spec-identity.md`). `connectors/webhook/`
is a partial exception worth naming: it resolves a `Principal` at its HTTP edge like the other
two transports, but builds no `query_context` and runs no query — the ingestion path only needs
`tenantId` to route the rest of the request, so `accessLevel` is resolved and immediately
unused. This refines, not
contradicts, "`mcp-server/` depends on nothing but `search/app`": retrieval still goes only
through `search/app`; the added edge is the adapter-level auth resolution the MCP and wiki specs
always located in the transport, now owned by a module. `licensing/` is a third shared leaf —
and, unlike `llm-usage/`/`identity/`, one with no dependencies at all in either mode: even its
managed-mode `licensing.tenant_state` reads are pinned to the default pool, so it never
consumes `TenantResolver` (`spec-licensing.md`). `mcp-server/` and `wiki/adapters/http` each
call its `LicenseStatusProvider` at the same request edge as their `identity/` call, for
query-time enforcement; `accounts/` calls it too, but for a management-plane read and (via
`TenantEntitlementWriter`) a write, never for enforcement. `connectors/<source>/` plugins depend on
nothing but the Connector SPI they implement — they never call `indexing/app` or `tenancy/`
directly, per `spec-connectors.md`'s "the runtime, not each connector" rule. `code-analysis/`
is a fourth true leaf, since `spec-code-ast-analysis.md` (Amendments 2026-09-07): unlike
`llm-usage/`/`identity/`/`licensing/` it has no `tenancy/` dependency at all — `CodeParser`/
`CrossFileResolver` are pure per-file/per-container compute with no storage of their own — and
it is consumed only by `indexing/app`, never by `search/`, `mcp-server/`, or any transport edge.

## Data ownership

Physically one Postgres, logically one owner per table:

- **`indexing/`** owns every table in `spec-indexing.md`'s schema, including `fact_context`/
  `fact_supersessions`/`fact_conflicts` (the last added by `spec-reconciliation.md`, co-located
  with the other two). It is the only module that runs DDL or issues raw writes against them.
- **`search/`** and **`reconciliation/`** access this data only through ports `indexing/app`
  exposes (a query use case, the `ReconciliationSource`/`ConflictAdmin` disposition-write and
  admin-visibility use cases) — never a direct `SELECT`/`UPDATE` against indexing's tables. This
  is the rule-8 red flag ("two modules reading/writing the same table directly") applied
  preemptively: it costs an extra interface now, and is what makes "extract indexing into its
  own service later" a real option instead of a rewrite. `reconciliation/` itself ends
  `spec-reconciliation.md` owning zero tables — a pure compute/orchestration module.
- **`connectors/runtime/`** owns `connector_sync_state` (cursor/sync bookkeeping) exclusively
  — no other module runs DDL or issues raw writes against it. Individual `connectors/<source>/`
  plugins are stateless: they receive a cursor via the SPI's request and return one via its
  response, but persistence is the kernel's job, not theirs (supersedes an earlier version of
  this bullet — see `spec-connectors.md`'s Required amendments). It additionally owns
  `connector_push_inbox` exclusively (`spec-webhook-connector.md`) — the durable at-least-once
  store behind `IngestPushEvent`/`DeliverPushEvents`; source-generic (keyed by `source`, not
  specific to webhooks), so any future push producer reuses it without a schema change.
  `connector_sync_state` gains no rows and no schema change for push containers — cursor
  semantics never applied there.
- **`connectors/webhook/`** owns `webhook_container` exclusively (`spec-webhook-connector.md`)
  — the per-container field mapping, format, and fact-context defaults, created/edited at
  runtime through this module's own management use cases rather than composition-root config.
- **`tenancy/`** owns `tenancy.tenant` exclusively — no other module runs DDL or issues raw
  writes against it. Its own adapter is wired to one fixed connection, never resolved through
  the routing mechanism it provides to everyone else (`spec-tenancy.md` decision 3).
- **`llm-usage/`** owns `llm_usage_log` and `llm_pricing` exclusively — no other module runs
  DDL or issues raw writes against them (`spec-llm-observability.md`). `llm_pricing` is global,
  not tenant-scoped, and carries no RLS policy for that reason (same non-tenant-data reasoning
  as `tenancy.tenant`'s own table).
- **`identity/`** owns the `identity` schema (credential store — `identity.api_key`,
  `identity.wiki_ingress`, and — since `spec-webhook-connector.md` — `identity.webhook_token`)
  exclusively. No other module runs DDL or issues raw reads/writes
  against it; credentials are stored hashed. Like `tenancy.tenant`, its store is pinned to the
  default pool and is not `db_target`-routed — resolving a credential is what *yields* the
  tenant, so the lookup cannot presuppose a tenant context (`spec-identity.md`, "resolution-time
  subtlety"). It reads `tenant_id`/`access_level` for the API-key path from its own rows; the
  wiki path's fixed tier stays `wiki/`-owned (`wiki.tenant_config`) and is supplied to
  `identity/` at the edge, never read across the boundary (rule 11); the webhook-token path
  stamps a fixed `'public'` floor rather than reading or being supplied a tier — a third
  accessLevel-provenance case, documented as never consumed since the push path builds no
  `query_context` (`spec-webhook-connector.md`).
- **`accounts/`** owns the `accounts` schema (`accounts.user`, `accounts.invitation`,
  `accounts.session`, `accounts.password_reset`) exclusively. No other module runs DDL or issues
  raw reads/writes against it; passwords and all tokens are stored hashed. Like `identity/`'s
  credential store, the whole schema is pinned to the default pool and never `db_target`-routed —
  logging in by email (or resolving an invite/session/reset token) is what *yields* the tenant,
  so the lookup cannot presuppose a routed connection (`spec-accounts.md`, "The bootstrapping
  exception"). API keys stay `identity/`-owned: `accounts/` manages them only through
  `identity/`'s ports (rule 11); entitlement state stays `licensing/`-owned the same way.
- **`licensing/`** owns two tables exclusively (`spec-licensing.md`) — no other module, and no
  caller of `TenantEntitlementWriter`, ever touches either directly: `licensing.deployment_state`
  (self-hosted mode — a deployment-wide singleton, no RLS, same non-tenant-data reasoning as
  `tenancy.tenant`'s own table, pinned to the default pool) and `licensing.tenant_state`
  (genuinely tenant-scoped, standard `tenant_id` + `FORCE ROW LEVEL SECURITY` per
  `spec-tenancy.md` decision 1, but pinned to the default pool like `identity/`'s and
  `accounts/`'s stores — which is what keeps its FK to `tenancy.tenant` valid; read in managed
  mode only, written in either mode via `TenantEntitlementWriter`).
- **`billing/`** (reserved, no PRD yet) will own exactly one table — the vendor-customer-id
  ↔ `tenant_id` mapping (exact name/shape deferred to its own PRD) — no other module may ever
  run DDL or issue raw reads/writes against it. Pinned to the default pool like `identity/`'s
  and `licensing/`'s own stores, for the identical reason: resolving a `tenant_id` from an
  inbound webhook's vendor customer id is what *yields* the tenant, so the lookup cannot
  presuppose a `db_target`-routed connection already exists.

## Background work

Four modules run periodic or batch work: `connectors/runtime/` (sync scheduling,
retry/backoff), `indexing/` (Layer 3/5 batch builds — RAPTOR trees, community detection),
`reconciliation/` (the peer-conflict sweep), and — self-hosted mode only —
`licensing/` (the weekly phone-home check, `spec-licensing.md`; managed mode has no polling of
its own, it only reads billing-/`accounts/`-written rows). There is deliberately **no shared
scheduler/job module**: each module owns its own loop, configured under its own namespace
(architecture rule 13) and wired at the composition root, so extracting any one of them carries
its scheduling along instead of leaving half a scheduler behind. The trigger for revisiting is
architecture rule 6's usual one — propose a new bounded context when the duplicated loop
machinery grows real shared behavior (persisted job state, cross-module backpressure, a
shared ops surface), not before. Until then, "run this periodically" is an implementation
detail inside each owning module, not a system concern.

## Composition root

One place — `main`/bootstrap, per architecture rule 5 — wires:

- which `RawChatModel` adapter (lm-studio / bedrock / vertex) backs `enrichment/`'s `Enricher`,
  per environment (`spec-indexing.md`'s "LLM provider abstraction") — always wrapped in
  `InstrumentedChatModel` before injection, never wired raw (`spec-llm-observability.md`);
- the OTel SDK (`NodeSDK`, `OTEL_EXPORTER_OTLP_ENDPOINT`/`OTEL_SERVICE_NAME`) and
  `llm-usage/`'s `RecordUsage` use case, both wired into that same `InstrumentedChatModel`
  (`spec-llm-observability.md`);
- which `VectorStore`/`GraphStore` adapter backs `indexing/`'s ports;
- which connectors are active and their config (scopes/trust/sensitivity defaults), plus
  `connectors/runtime/`'s registry mapping each configured source name to its `Connector`
  implementation (`spec-connectors.md`) — the runtime never imports a concrete connector
  directly;
- `search/`'s dependency on `indexing/`'s read port and on `embedding/`/`enrichment/`;
- `mcp-server/`'s dependency on `search/app`, plus which `IdentityResolver` implementation
  (`ApiKeyResolver`) backs its request edge;
- `identity/`'s fixed default-pool connection, its `TenantResolver` dependency into `tenancy/`,
  and which credential-adapter resolver is bound to each transport (`ApiKeyResolver` →
  `mcp-server/`, `WikiRequestResolver` → `wiki/adapters/http`, `WebhookTokenResolver` →
  `connectors/webhook/adapters/http`), all under `identity/`'s own
  `IDENTITY_*` config namespace (`spec-identity.md`, `spec-webhook-connector.md`);
- `connectors/webhook/adapters/http`'s receiver HTTP route (`POST
  /webhooks/incoming/{webhookToken}`), its `WebhookContainerStore` Postgres adapter, and its
  rate-limit/body-size defaults, all under its own `CONNECTORS_WEBHOOK_*` config namespace
  (`spec-webhook-connector.md`) — plus `connectors/runtime/`'s `DeliverPushEvents` drain loop,
  wired onto the same `adapters/scheduler/` interval-loop driver as `RunDueSyncs`;
- the tenant connection pool map (`spec-tenancy.md`): one required `'default'` pool plus one
  entry per tenant currently overridden onto a dedicated instance, and each tenant-data-owning
  module's `TenantResolver` dependency into `tenancy/`;
- `accounts/`'s fixed default-pool connection (pinned, never pool-map-routed), its
  `TenantResolver`/`TenantProvisioner` dependencies into `tenancy/`, its
  `ApiKeyIssuer`/`ApiKeyLister`/`ApiKeyRevoker` dependencies into `identity/`, its
  `LicenseStatusProvider`/`TenantEntitlementWriter` dependencies into `licensing/`
  (`spec-licensing.md`), and its
  `PasswordHasher` (argon2id), `SecureTokenGenerator`, and `EmailSender` (v1: structured-logging
  dev adapter) adapters, all under `accounts/`'s own `ACCOUNTS_*` config namespace
  (`spec-accounts.md`).
- `licensing/`'s `LICENSING_MODE` (`'self_hosted' | 'managed'`) and everything it selects
  (`spec-licensing.md`): in self-hosted mode, the embedded public key set and fixed phone-home
  endpoint (build-time constants, constructor-injected into the `jwt/`/`http/` adapters here),
  `LICENSING_LICENSE_TOKEN`/`LICENSING_LICENSE_FILE_PATH`, and
  `LICENSING_PHONE_HOME_INTERVAL_MS`; in managed mode, `LICENSING_STATUS_CACHE_TTL_MS`. Either
  mode: a fixed default-pool connection (both tables pinned — no `TenantResolver` dependency in
  any mode), `TenantEntitlementWriter` exposed to `accounts/` (its `grantTrial` is
  unconditional; our billing/control-plane process is its second, managed-mode caller), and
  which `LicenseStatusProvider` implementation backs `mcp-server/`'s, `wiki/adapters/http`'s,
  and `accounts/`'s consumption — the same instance for all three, wired once, under
  `licensing/`'s own `LICENSING_*` namespace.
- `billing/` (reserved, no PRD yet): its `TenantEntitlementWriter` dependency into `licensing/`
  (the same instance `accounts/` already wires) is the one edge fixed today. Everything else —
  provider-selection config, webhook secret(s), its own config namespace, whether it needs a
  dedicated HTTP listener under the "HTTP surface topology" rule below and which port — is
  deferred to `billing/`'s own future PRD; reserved here only as a namespace placeholder, not
  specified.

No module constructs its own dependencies; everything above is injected at this one edge.

### HTTP surface topology

Every transport-owning module (`mcp-server/`, `wiki/adapters/http`,
`accounts/adapters/http`, plus the two static-file surfaces
the agent-skill download/`packages/admin`) gets its **own dedicated `node:http`
listener on its own port**, all started from this same `apps/server`
process. This is a decision, not an accident (`docs/plans/plan-management-
plane.md` decision D1, "Separate listener, not a path mount") — the
composition root never mounts one module's routes as a sub-path on another
module's HTTP server:

| Surface | Default port | Env var |
|---|---|---|
| `mcp-server/` | 3600 | `MCP_SERVER_PORT` |
| `wiki/adapters/http` | 3610 | `WIKI_HTTP_PORT` |
| agent-skill download (static; `/` redirects to `/admin/`) | 3620 | `SKILLS_HTTP_PORT` |
| `accounts/adapters/http` | 3630 | `ACCOUNTS_HTTP_PORT` |
| `packages/admin` (static) | 3640 | `ADMIN_HTTP_PORT` |

A fronting reverse proxy is a **stated deployment prerequisite**, mapping
public paths (`/mcp`, `/wiki`, `/admin`, `/api/accounts`, `/`) onto these
per-surface ports on one public origin — this is what `docs/adr/0002` and
`docs/adr/0005` mean by "mounted as a route inside the existing `apps/server`
deployable"; within the process itself it is one listener per surface, never
path-based routing on a shared server. `accounts/`'s and `packages/admin`'s
session-cookie posture (`SameSite=Lax`) depends on that one-origin mapping
holding (plan-management-plane.md D1) — see `docs/rules/architecture.md`'s
"Designing for extraction" worked examples for what changes if a surface
ever moves off that shared origin/process entirely.

## Testing implications

Per `docs/rules/rule-testing.md`, the pyramid applies per-module, and module boundaries are
exactly where fakes belong:

- **Unit (majority):** each module's domain/app logic tested against faked ports of the
  modules it depends on — `search/`'s tests fake `indexing/`'s read port, `embedding/`'s
  `Embedder`, and `enrichment/`'s `QueryRewriter` (the one arm it consumes); they never spin
  up Postgres or a real model.
- **Integration (few, one per adapter):** one per concrete adapter, as already specified for
  indexing's Postgres/AGE/embedding adapters; `llm-provider/`'s per-provider contract tests
  (already speced) cover this module; `llm-usage/`'s Postgres adapter gets the same RLS
  cross-tenant-isolation case every other tenant-owning module's integration suite requires
  (`spec-llm-observability.md`, "Testing plan").
- **E2E (fewest):** the existing indexing pipeline E2E test, plus one new E2E once `search/`
  and `mcp-server/` exist: ingest via a connector → retrieve via an MCP tool call, no internals
  reached into.

A module boundary that can't be tested this way (i.e. that requires spinning up a second
module's real implementation to unit-test the first) is a sign the port is wrong, not that the
test should be an integration test instead.

## Open decisions

- ~~**Repo shape.**~~ **Resolved (with `spec-indexing.md`'s "Embedding runtime/language"):**
  TypeScript, a single **pnpm-workspace monorepo**, one package per module — not separate repos.
  This is the "most likely, given the modular-monolith bet" option this decision anticipated: it
  matches the TypeScript port interfaces used throughout every spec, the `justos` prior art
  (`@xenova/transformers` for local embeddings), and keeps extraction a package-publish +
  composition-root rewire rather than a cross-repo split. Local embeddings run via
  `@xenova/transformers` (ONNX, all-MiniLM-L6-v2 class, 384-dim) behind `embedding/`'s `Embedder`
  port; enrichment LLM swaps per environment behind `llm-provider/`'s `ChatModel` (Bedrock
  default in prod) — see `spec-indexing.md`'s resolved "Open decisions".
- ~~**`search/`'s read port shape.**~~ **Resolved by `spec-search.md`:** several narrow
  methods, not one generic call — the `IndexQuery` port (candidate search, detail fetch,
  entity resolution, graph neighbors, batched related-entity lookup, plus a phase-gated
  inventory arm), owned by `indexing/domain`, contract fixed in `spec-search.md`.
- ~~**connectors/ shared scaffolding.**~~ **Resolved by `spec-connectors.md`:** a proper
  kernel module, `connectors/runtime/`, owns the Connector SPI, cursor persistence,
  retry/backoff, and delivery to `indexing/app` — not a shared library, not per-connector
  reimplementation. See the amended module list and dependency graph above.

## Prioritization

Module status tags above (decided/proposed/draft/future) reflect spec maturity, not build order.
One explicit sequencing call: **`reconciliation/` is scheduled ahead of other "future" modules**,
including the later phases of `wiki/` that assume a mature index sitting under them.

`spec-fact-context.md` already models temporal validity, epistemic status, and supersession as
first-class dimensions of a fact (its axes 2/3), but defers the one capability that actually acts on
disagreement between facts to `reconciliation/` — axis 5, peer-conflict detection. Until that job
exists, two same-subject facts that disagree with no time ordering between them (no explicit
supersession edge — `spec-fact-context.md` §2) surface to `search/` and `wiki/` exactly like two
facts that agree: retrieval has no way to flag them, and nothing downstream — an MCP answer to an
agent, a synthesized wiki page (`spec-wiki.md`'s "Page synthesis") — can distinguish "the index holds
one settled answer" from "the index holds two facts that quietly contradict each other." That gap
compounds with every layer built on top of retrieval, not just `reconciliation/`'s own consumers,
which is why it's worth building before those later layers mature rather than after.

This changed only the *build sequence* relative to other future modules, not `reconciliation/`'s
design: it stays the same background job, operationally shaped like RAPTOR/community detection
(`spec-fact-context.md` §5), writing into `fact_supersessions`/`fact_context.scopes`/
`fact_conflicts` via `indexing/`'s port when it resolves a conflict as a supersession or a
scope-split, and flagging — never silently auto-resolving — conflicts it can't resolve, for
`search/` to surface both sides of. `spec-reconciliation.md` is now decided and implemented (see
Amendments below); this section's history is kept for the sequencing rationale.

## Amendments (2026-07-23)

Recorded per the same convention as `spec-connectors.md`/`spec-llm-observability.md`; all
follow-on edits to other specs are applied.

1. **`enrichment/`'s public surface split into per-consumer ports** — `Enricher` (ingest arm:
   `enrichChunk`, `extractPropositions`, `summarizeCluster`, `extractEntities`, `summarizeCommunity`;
   consumed by `indexing/`), `QueryRewriter` (query arm: `hypotheticalAnswer`; consumed by
   `search/`), and — gated on `spec-wiki.md` acceptance — `PageSynthesizer` (synthesis arm:
   `synthesizePage`; consumed by `wiki/`).
   One module, one implementation class, unchanged behavior — this applies architecture
   rule 14's "one narrow port per real consumer relationship" to the one place the previous
   revision violated it: `search/` faked and called a five-method interface to use exactly one
   method. Applied to: `spec-indexing.md` (Ports block, Architecture position tree, Layer 5),
   `spec-search.md` (dependency list, pipeline stage 2, degradation table, phasing, testing),
   `spec-llm-observability.md` (wording only — the `CallSite` union and the
   `InstrumentedChatModel` guarantee are unaffected; both arms still call through `ChatModel`).
2. **`indexing/`'s module-list dependency line corrected** to include `tenancy/`
   (`TenantResolver`) — the dependency graph and `spec-tenancy.md` already carried this edge;
   the "depends on nothing else" sentence predated the tenancy amendment and was stale.
3. **Dependency graph redrawn** with the LLM chain (`enrichment/ → llm-provider/ →
   llm-usage/ → tenancy/`) as its own flat block. The previous rendering hung the chain
   visually under `tenancy/` and needed a prose disclaimer to be read correctly; a normative
   diagram that misleads without its footnote is a bug in the diagram.
4. **"Background work" section added** — an explicit no-shared-scheduler decision replacing
   silence on where periodic/batch work lives.
5. **`spec-wiki.md` accepted** — `wiki/` added to the Module list (own entry, above) and the
   dependency graph; every "gated on `spec-wiki.md` acceptance" / "once accepted" hedge
   elsewhere in this spec (the `enrichment/` per-consumer-port description, `tenancy/`'s and
   `identity/`'s consumer lists, the dependency graph) is removed as satisfied, not deferred.
   `wiki/` depends on `search/app` (`Query` + `Inventory` ports), `enrichment/`'s
   `PageSynthesizer` arm, `tenancy/`, and `identity/`, per `spec-wiki.md`'s own "System
   context" and "Relationship to other systems" sections.

## Amendments (2026-07-27)

6. **`spec-accounts.md` accepted** — `accounts/` added to the Module list (own entry, above),
   the dependency graph (its own flat management-plane block: `accounts/ → tenancy/` +
   `accounts/ → identity/`, depended on by nothing), Data ownership (sole owner of the
   `accounts` schema, pinned to the default pool), and the Composition root list
   (`ACCOUNTS_*` namespace). Management-plane only: `accounts/` never appears in the
   query-time request path, so no existing edge or module-list entry changes — the additions
   are purely additive. Two behavior amendments to existing modules ride along, recorded in
   their own specs: `tenancy/`'s `TenantProvisioner.provision` becomes idempotent on `key`
   and creation-observable (`{ tenant, created }`),
   and `identity/` gains `ApiKeyLister`/`ApiKeyRevoker` beside the existing `ApiKeyIssuer`.

## Amendments (2026-07-27, following `spec-licensing.md`)

7. **`spec-licensing.md` decided** — `licensing/` added to the Module list (own entry, beside
   `accounts/`), the dependency graph (its own flat block: `mcp-server/`/`wiki/adapters/http`/
   `accounts/ → licensing/`; `licensing/` itself is a true leaf — both its tables are pinned to
   the default pool, so no `licensing/ → tenancy/` edge exists in any mode; the
   management-plane block's `accounts/` entry gains the `accounts/ → licensing/` edge), Data
   ownership (sole owner of `licensing.deployment_state` — no RLS, self-hosted mode — and
   `licensing.tenant_state` — `tenant_id` + RLS, pinned to the default pool, read in managed
   mode, written in either), Background work (a fourth owned loop, self-hosted mode only), and
   the Composition root list (`LICENSING_MODE` and everything it selects). `accounts/`'s own
   module-list entry and Composition root bullet gain a third dependency
   (`LicenseStatusProvider` read, `TenantEntitlementWriter.grantTrial` write) — recorded in
   `spec-accounts.md` itself (that spec's own Decision log #16–17), since it's accepted but not
   yet implemented and so has no spec/code reconciliation to manage.

## Amendments (2026-08-03, following `spec-webhook-connector.md`)

8. **`spec-webhook-connector.md` decided** — `connectors/webhook/` added to the Module list
   (own entry, above, beside `connectors/<source>/`) and the dependency graph
   (`connectors/webhook → connectors/runtime` as an `IngestPushEvent` producer — explicitly
   *not* a `Connector` implementer, per that spec's structural difference from the four pull
   connectors — and `connectors/webhook → identity/` at its HTTP request edge, the same shape
   as `mcp-server/`'s and `wiki/adapters/http`'s edges). `connectors/runtime/`'s own module-list
   entry and Data ownership bullet gain `connector_push_inbox` and the
   `IngestPushEvent`/`DeliverPushEvents` use cases — a source-generic durable inbox plus drain
   loop, reusing the existing delivery/retry/fact-context machinery;
   `connector_sync_state` is unchanged (push containers get no row there, cursor semantics
   never applied). `identity/`'s module-list entry, its "second shared leaf" paragraph, and its
   Data ownership bullet gain the `webhook_token` credential kind, the `WebhookTokenResolver`
   consumer, and `identity.webhook_token` — plus a note that this adapter stamps a fixed
   `'public'` accessLevel floor rather than reading or being supplied one, since the push path
   never builds a `query_context`. Data ownership gains a new bullet: `connectors/webhook/`
   owns `webhook_container` (DB-backed, management-plane-managed — not composition-root YAML,
   since managed-SaaS tenants can't reach deployment config). Composition root gains the
   receiver's HTTP route, the `WebhookTokenResolver` binding, the `DeliverPushEvents` scheduler
   wiring, and the `CONNECTORS_WEBHOOK_*` namespace.

## Amendments (2026-08-06, following `spec-reconciliation.md`)

9. **`spec-reconciliation.md` decided** — `reconciliation/`'s Module list entry (above) expanded
   from its prior future/stub description to the decided design: three dispositions
   (supersede/split-scope/flag-unresolved), zero owned tables, candidate generation reusing
   existing embeddings (no new `embedding/` dependency). The dependency graph gains
   `reconciliation/ → indexing/` (port: `ReconciliationSource`), `reconciliation/ → enrichment/`
   (port: `ConflictJudge` — the fourth per-consumer arm, alongside `Enricher`/`QueryRewriter`/
   `PageSynthesizer`), `reconciliation/ → tenancy/` (port: `TenantResolver`), and — in the
   management-plane block — `accounts/ → indexing/` (port: `ConflictAdmin`, a second, narrower
   indexing/-owned port distinct from `ReconciliationSource` per architecture rule 14). Data
   ownership gains `fact_conflicts` under `indexing/`'s existing bullet (co-located with
   `fact_context`/`fact_supersessions`) and an explicit note that `reconciliation/` itself owns
   zero tables. Background work is unchanged — `reconciliation/` was already listed among the
   four periodic-work modules.

## Amendments (2026-08-18, reserving `billing/` ahead of its own PRD)

Deliberately not "following a decided spec" — the usual trigger for an amendment here (every
prior amendment above followed a spec that had already worked out its own implementation
details). This one is different in kind: `docs/specs/spec-licensing-billing-integration.md`
(the internal-CLI PRD for `TenantEntitlementWriter`'s v1 caller) left "which billing provider"
as an explicit, unresolved Open Question. The user has since decided on Paddle. Per
`docs/rules/architecture.md` rule 6 ("before adding a method to an existing module, ask if it
belongs to a new bounded context instead") and rule 11 (one module, one data owner), a real
Paddle integration needs a home for two things nothing in this spec previously owned: a
webhook receiver/signature verification, and a vendor-customer-id ↔ `tenant_id` mapping that
must not be bolted onto `licensing.tenant_state` (that would conflate entitlement state with
billing-vendor account linkage — two different bounded contexts, and would break
`spec-licensing.md`'s "true leaf, depends on nothing" design for `licensing/`). Rather than let
that get decided ad hoc whenever `billing/`'s own PRD is eventually written — and risk it either
violating rule 11 by reusing `licensing/`'s schema, or violating rule 1 by growing a method onto
an unrelated existing module — this amendment fixes the *boundary* now: a new module exists,
named `billing/`, owns its own table, and has exactly one dependency edge (into `licensing/`'s
already-built `TenantEntitlementWriter` port — no change to that port's signature). Every
implementation-level decision (the exact Paddle event → `setLapsed`/`clear` mapping, how the
initial `customer_id`↔`tenant_id` link is established at Paddle checkout time, retry/replay
handling, its config namespace's exact env var names, whether/which dedicated HTTP port it
needs under "HTTP surface topology" above) is explicitly deferred to that future
`spec-billing-paddle.md` — this amendment does not pre-empt any of that, only the boundary a
planning agent would otherwise have to guess or, worse, invent inconsistently with the rest of
this spec.

Applied: Module list (new `billing/` entry, positioned beside `licensing/`), Dependency graph
(`billing/ → licensing/` added to the existing "licensing/'s consumers hang off it alone" flat
block), Data ownership (new bullet, pinned-to-default-pool reasoning matching `identity/`'s and
`licensing/`'s own stores), Composition root (new bullet, deferring specifics). No existing
module's dependency edge, port signature, or data ownership changes — this is purely additive,
the same "additive, not architectural" status other small amendments in this document already
carry. `docs/specs/spec-licensing-billing-integration.md`'s Open Questions section is updated
separately to point here rather than duplicate this reasoning.

## Amendments (2026-08-18, following `spec-knowhow-axi.md`)

**`spec-knowhow-axi.md` decided, implemented** — no dependency-graph change: `knowhow-axi`
relates to `mcp-server/` only as an external network client of its existing MCP endpoint, the
same as any other MCP host, so it earns no edge in the "Dependency graph" above. Recorded here
for discoverability only, alongside `docs/adr/0002`/`0003`/`0005`'s `packages/marketing`/`ui`/
`admin` non-module carve-outs: `packages/knowhow-axi/` is a fourth such carve-out
(`docs/adr/0007`) — a client package for `mcp-server/`'s existing MCP endpoint, not a module in
this spec's module list or dependency graph. `packages/content-preview/` is a separate,
shared-leaf carve-out extracted in the same effort — same shape as `crypto/`/`net-guards/`/
`lazy-load/`/`framing/` above (no `domain`/`app`/`adapters` split, no individual ADR of its own)
— so `knowhow-axi/` and `mcp-server/` share one `truncateContent` implementation instead of
maintaining two copies.

## Amendments (2026-08-25, following `spec-llm-usage-dashboard.md`)

**`spec-llm-usage-dashboard.md` decided, implemented** — `llm-usage/`'s Module list/dependency-
graph description above (`llm-usage/` "consumed only by `llm-provider/`'s `InstrumentedChatModel`
— no other module knows usage tracking exists") was accurate when written but is now stale:
`spec-llm-usage-dashboard.md` (Decision 1-4, the `/admin/llm-usage` dashboard + CSV export) adds
`accounts/app` as a second, direct consumer of `llm-usage/app`'s read ports — `GetUsageSummary`,
`GetTotalCost`, and a new `ListUsageEntries` (itself an addition to `llm-usage/domain`'s
`UsageQuery` port, following architecture rule 14's "one port per real consumer relationship":
the aggregate reads `GetUsageSummary`/`GetTotalCost` already served weren't enough for a
row-level drill-down table or CSV export). This is a read-only dependency — `accounts/adapters/
http`'s four `/llm-usage/*` HTTP routes call straight through to `llm-usage/app`'s use cases,
no new write path, no new table, `llm-usage/` still owns `llm_usage_log`/`llm_pricing`
exclusively. `code-review finding` — the dependency-graph prose and diagram above hadn't been
updated to match, so this amendment closes that gap without changing anything the amended
sentence/diagram lines didn't already reflect in practice.

Applied: Module list (`llm-usage/`'s "depended on only by llm-provider/" corrected), Dependency
graph (new `accounts/ ──uses──▶ llm-usage/` edge in "The LLM chain hangs off enrichment/ alone"
flat block), the `llm-usage/` shared-leaf prose in "Nothing points upward or sideways..." (no
longer says "no other module knows usage tracking exists"). No change to Data ownership or
Composition root — `llm-usage/`'s own module description and
table ownership were already accurate; only its consumer list was stale.

**Also applied (code-review finding, same root cause)** — the new `@knowhow/cursor-codec`
non-module leaf (extracted alongside the above, deduping the identical composite-cursor pattern
`llm-usage/adapters/postgres/pg-usage-query.ts` and `indexing/adapters/postgres/
pg-conflict-admin.ts` had both independently implemented) is a second dependency `indexing/`
gained in this same change, and `indexing/`'s own Module list entry still read "depends on
nothing else" after only `embedding/`/`enrichment/`/`tenancy/`. Corrected in prose only — no
diagram edge, matching how every other non-module leaf (`crypto/`, `net-guards/`, `lazy-load/`,
`framing/`) is documented: prose-only in the Module list, never drawn in the Dependency graph
diagram, since none of them represent a first-class module-to-module port relationship the way
`accounts/ → llm-usage/` above does.

## Amendments (2026-09-07, following `spec-code-ast-analysis.md`)

**`spec-code-ast-analysis.md` (Draft, "ready to hand to a planning agent") — Phase 1 of
`docs/plans/plan-code-ast-analysis.md`, applied ahead of the module actually being built** —
adds `code-analysis/`, a new leaf module (tree-sitter-backed `CodeParser`/`CrossFileResolver`,
zero `ChatModel` dependency — deliberately not folded into `enrichment/`, whose whole reason
for existing is being the sole `ChatModel` caller per `spec-llm-observability.md`). Same shape
as `reranking/`'s existing entry: a true leaf, one narrow port pair, one real consumer.
`indexing/`'s dependency edge widens to include it, the same way `search/`'s widened to include
`reranking/`.

Applied: Module list (new `code-analysis/` entry; `indexing/`'s entry widened to name it),
Dependency graph (new `indexing/app ──uses──▶ code-analysis/` edge), the "Nothing points upward
or sideways..." leaf-module prose (new paragraph naming `code-analysis/` as a fourth true leaf
alongside `llm-usage/`/`identity/`/`licensing/`, with no `tenancy/` dependency at all). No
change to Data ownership — `code-analysis/` owns no tables. `spec-indexing.md`,
`spec-connectors.md`, `spec-llm-observability.md`, and `spec-fact-context.md` carry the
corresponding ports/chunking/Layer-4/scope amendments — see `spec-code-ast-analysis.md`'s own
"Required amendments to other specs" checklist (marked APPLIED).

## Amendments (2026-09-08/09, following `plan-knowhow-phase-3.md`)

**`spec-tier1-sso-extraction-port.md` decided, extracted, implemented** — three new non-module
leaves, same shape as `crypto/`/`net-guards/`/`lazy-load/`/`framing/`/`cursor-codec/` above (no
`domain`/`app`/`adapters` split, no individual ADR of their own): `packages/tier1-ports/` (the
`SsoProvider` port interface + DTOs — a contract with no plausible second backing technology,
Phase 1 of `plan-knowhow-phase-3.md`), `packages/timeouts/` (the shared `withTimeout`/
`TimeoutError` bounded-timeout primitive, promoted out of `search/`'s own HyDE timeout helper so
`accounts/`'s `SsoProvider` call sites didn't reimplement it — the identical "second real
consumer" extraction precedent `crypto`/`net-guards`/`lazy-load`/`framing`/`cursor-codec` already
follow, Phase 2), and `packages/license-test-fixtures/` (TEST-ONLY, never wired at any
composition root — shared license-token fixtures + a contract-test suite so `packages/
licensing/`'s `JwtLicenseValidator` and `knowhow-enterprise`'s independent `Ed25519LicenseValidator`
pass the same accept/reject contract without sharing implementation code, PL6 defense-in-depth,
Phase 3). None of the three represent a first-class module-to-module port relationship, so — same
convention as every other non-module leaf in this document — they earn no dependency-graph edge,
only a Module list mention. `accounts/`'s dependency edge widens in prose to name `tier1-ports/`
and `timeouts/` as consumed leaves (mirroring how `indexing/`'s entry already names `cursor-codec/`).
No change to Data ownership — none of the three own any table. `docs/specs/
spec-tier1-sso-extraction-port.md` is the normative spec for the port's own interface/DTOs; this
amendment only records the module-boundary/leaf-package bookkeeping this spec owns.

## Non-goals

- Re-deciding indexing's *remaining* internal module shape (its `domain`/`app`/`postgres`/`age`
  split, its own use cases) — `spec-indexing.md` still owns that. This spec does pull
  `embedding/`/`enrichment/`/`llm-provider/` out of indexing's `adapters/` (see "Module list"
  above, and `spec-indexing.md`'s amended "Architecture position") — that boundary change is
  decided here, not deferred back to `spec-indexing.md`.
- Picking a service-mesh/deployment topology — moot while everything is one deployable.
- Access control / multi-tenancy across modules — **resolved by `spec-tenancy.md`**, which fixes
  the `tenancy/` module and the isolation/placement mechanism referenced above. No longer
  post-MVP or unscoped.
</content>
</invoke>

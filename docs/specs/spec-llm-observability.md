# LLM Observability & Cost Tracking — Technical PRD

**Status: accepted.** Introduces a new shared module, `llm-usage/`, and a small, additive
amendment to `llm-provider/`'s `ChatModel` port (`spec-indexing.md`) and to `enrichment/`'s
`Enricher` port. Normative from here on. All required amendments have been applied — see
"Required amendments to other specs — APPLIED" below.

## Overview

Every generation call knowhow makes goes through `llm-provider/`'s `ChatModel` port
(`spec-indexing.md`, "LLM provider abstraction"; `spec-modules.md`, module list). This spec adds
a durable, per-call usage-and-cost record for every one of those calls: which host/provider/model
served it, how many tokens it consumed, what it cost, how long it took, and which tenant and which
call site (which of `enrichment/`'s five layers, or a future caller) triggered it. The same call
also emits an OpenTelemetry span and metrics, using the OTel GenAI semantic conventions, as a
**first-phase requirement, not a later addition** — see "OTel emission" below.

This is scoped to **generation calls only** — `embedding/`'s local embedding model has no
per-call cost or external host to attribute (`spec-indexing.md`, "Embedding model": "local, not
an external API call — no network dependency, no per-document cost"). See Non-goals.

## Problem statement

Cost visibility is a stated project requirement: "every LLM call it makes" must be tracked, with
no exceptions. A convention ("remember to log usage in every new call site") does not satisfy
that bar — it degrades the first time a new call site is added and the convention is forgotten,
and there is no test that catches the omission because nothing observably breaks. The requirement
needs a **structural** guarantee: it must be architecturally impossible to add a new generation
call site without it being tracked, not merely likely if everyone remembers.

`spec-indexing.md` already establishes that `enrichment/`'s single implementation (of its
per-consumer ports — `Enricher` and `QueryRewriter` per `spec-modules.md`'s 2026-07-23
amendment, a third `PageSynthesizer` arm, `spec-wiki.md` now accepted, and a fourth
`ConflictJudge` arm, `spec-reconciliation.md` now decided) is the only
caller of `ChatModel`, and `ChatModel` is the only interface any code uses to reach an LLM
provider. That remains true now that wiki page synthesis and reconciliation are both decided:
each routes through its own arm of the same enrichment implementation, never a direct
`wiki/ → ChatModel` or `reconciliation/ → ChatModel` edge, so `ChatModel`'s consumer set stays
"enrichment (only)". That single choke point is
exactly where a structural guarantee is possible: wrap `ChatModel` once, at the composition
root, and every current and future caller of any enrichment port inherits tracking for free,
with no per-call-site code to remember.

## Goals

- Record, for every generation call: host, provider, model, tenant, call site, input/output token
  counts, computed cost, latency, and success/failure — with no possible code path that reaches a
  provider without going through this recording.
- Make cost/usage queryable per tenant, per provider/model, and per call site — the three
  attribution dimensions this system's shape actually supports (tenant per `spec-tenancy.md`,
  provider/model per `spec-indexing.md`'s provider abstraction, call site per `enrichment/`'s five
  layers).
- Keep the pricing table (cost per token, per provider/model) editable independently of
  application code — providers change prices; a code deploy should never be required to correct a
  cost report.
- Never let usage recording become a new failure mode for enrichment. A tracking failure degrades
  to "this call's cost is unknown," never to "this call didn't happen" or "ingestion failed."
- **Emit an OTel span + metrics per call, using the GenAI semantic conventions, in the same
  first-phase delivery as the Postgres ledger** — not deferred. This gives real-time
  latency/error/throughput visibility (a Grafana/Prometheus/Tempo stack, or any other
  OTLP-compatible backend) from day one, vendor-neutral, without waiting on a bespoke dashboard
  to be built against `GetUsageSummary`. See "OTel emission" below for the concrete attribute
  mapping.

## Non-goals

- **Embedding calls.** `embedding/`'s local model has no external cost or host to track (see
  Overview). Latency instrumentation for embedding calls, if ever wanted, is a separate,
  independent concern — not bundled into this spec.
- **Budget enforcement (hard caps, throttling).** This spec is visibility only: it makes cost
  observable, it does not block a request for exceeding a budget. Enforcement needs this data to
  exist first and is listed under Post-MVP.
- **Real-time alerting / anomaly detection.** Same reasoning — a consumer of the read use cases
  below, not part of recording itself.
- **A dashboard or UI.** This spec fixes a queryable read port and an OTel emission point; what
  renders either (a CLI report, a Grafana dashboard, a future ops surface, `wiki/` once accepted)
  is a separate concern with its own consumer, not designed here. Standing up the
  collector/backend (Grafana Tempo/Prometheus, or any other OTLP-compatible target) is a
  deployment/infra task, not part of this module.
- **A gateway/proxy layer** (Helicone/Portkey-style). knowhow's `ChatModel` adapters call
  providers directly, in-process — there's no separate network hop to intercept, so a proxy
  pattern solves a problem this system doesn't have.
- **`code-analysis/`'s static extraction path** (added 2026-09-07, `spec-code-ast-analysis.md`).
  Deliberately out of scope, stated explicitly so a future reader doesn't read the absence as a
  gap: for a code document `CodeParser` supports, AST-based chunking and Layer 4 entity/
  relationship extraction make zero `ChatModel` calls (`spec-indexing.md`'s amended "Layer 4"),
  so there is nothing for this module to instrument on that path.

## Architecture position

Per `docs/rules/architecture.md` rule 6 ("new capability = new module first"), this is a new
bounded concept — recording and reporting on LLM usage/cost — not a natural extension of
`llm-provider/`'s existing job (making the call) or `enrichment/`'s (deciding what to ask for). A
new shared module, `llm-usage/`, owns it, sitting beside `tenancy/`/`identity/` in
`spec-modules.md`'s module list as a shared leaf: depended on by `llm-provider/`'s instrumentation
decorator (below), depended on by nothing else, and itself depending only on `tenancy/` (its
`TenantResolver` port — usage rows are tenant-scoped data, routed exactly like every other
tenant-scoped table per `spec-tenancy.md` decision 2).

```
llm-usage/
  domain/       UsageRecord value object, PricingLookup (cost-per-token resolution against the
                pricing table's effective-dated rows);
                port interfaces owned here: UsageRecorder
  app/          use cases: RecordUsage, GetUsageSummary, GetTotalCost
  adapters/
    postgres/   UsageRecorder implementation — llm_usage_log + llm_pricing tables
```

`llm-provider/` gains one new file, alongside its existing adapters, that depends on
`llm-usage/app`'s `RecordUsage` use case:

```
llm-provider/
  chat-model/
    lm-studio.ts      RawChatModel adapter (unchanged responsibility, narrowed interface — below)
    bedrock.ts        RawChatModel adapter
    vertex.ts         RawChatModel adapter
    instrumented.ts   NEW — InstrumentedChatModel: implements the public ChatModel port by
                      wrapping any one RawChatModel adapter, llm-usage/app's RecordUsage, and
                      an OTel Tracer + Meter (see "OTel emission" below) — one call produces
                      one Postgres row AND one OTel span/metric set, never one without the other
```

**Why a third, lower-level interface (`RawChatModel`), not a change to what `Enricher` sees:**
`spec-indexing.md`'s `Enricher` is implemented once, in terms of `ChatModel`, specifically so
provider differences never leak into business logic. Recording usage needs access to raw token
counts, which today's `generateJSON<T>(prompt): Promise<T>` (parsed-JSON-only) return type doesn't
carry. The tempting fix — widen `generateJSON`'s return to `{ data: T; usage: TokenUsage }` —
would leak an infrastructure concern into every one of enrichment's call sites (across its
`Enricher` and `QueryRewriter` ports, and the `PageSynthesizer`/`ConflictJudge` arms), which would
then all need to unwrap `.data` and thread `.usage` somewhere, exactly the kind of "no
infra-specific handling in Enricher" violation `spec-indexing.md` calls out. Instead, the raw,
per-provider adapters (`lm-studio.ts`/`bedrock.ts`/`vertex.ts`) implement a narrower internal
interface (`RawChatModel`, below) that returns unparsed text plus usage; `InstrumentedChatModel`
is the only thing that sees a `RawChatModel`, and it is the sole implementer of the public
`ChatModel` port that `Enricher` depends on. `Enricher`'s contract — `generateJSON` returns `T`,
full stop — is unchanged in shape from `spec-indexing.md` except for one new parameter (below).
The composition root always wires `new InstrumentedChatModel(rawAdapter, recordUsage)` into
`Enricher`, never a raw adapter directly — that's the structural guarantee: there is no wiring
path that reaches a provider without passing through this decorator.

**Tenancy:** `RecordUsage` takes a required `tenantID` (never inferred or defaulted, same
convention every other tenant-scoped use case in this system already follows) and resolves it
through `tenancy/`'s `TenantResolver` before writing, exactly the resolve-then-acquire sequence
`spec-tenancy.md`'s "Composition root wiring" section defines for every other tenant-owning
module.

**OTel wiring at the composition root:** `InstrumentedChatModel` obtains its `Tracer`/`Meter`
from the global OTel SDK, initialized once at bootstrap (a `NodeSDK` instance, standard OTel JS
practice) and configured entirely via the standard `OTEL_EXPORTER_OTLP_ENDPOINT` /
`OTEL_SERVICE_NAME` env vars — never a hardcoded collector address, same "wire dependencies at
the edge" discipline (architecture rule 5) `LLM_PROVIDER` already follows. `llm-provider/` and
`llm-usage/` import only `@opentelemetry/api` (the vendor-neutral tracing/metrics interface, not
a specific backend's SDK) — swapping the OTLP receiver (local Tempo/Prometheus today, a hosted
backend later) is a deploy-time config change, never a code change.

## Ports

```typescript
// Owned by llm-provider/domain — implemented by lm-studio.ts/bedrock.ts/vertex.ts.
// This is an internal seam: enrichment/ never sees it, only InstrumentedChatModel does.
interface RawChatModel {
  readonly provider: string       // 'lm-studio' | 'bedrock' | 'vertex'
  readonly model: string          // resolved model id/ARN for this provider
  readonly host: string           // LLM_BASE_URL (lm-studio) | BEDROCK_REGION (bedrock) |
                                   // VERTEX_LOCATION (vertex) — the actual endpoint called,
                                   // captured verbatim, never inferred after the fact
  generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion>
}

interface RawCompletion {
  text: string                    // unparsed model output
  usage: TokenUsage
}

interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens?: number       // provider-reported prompt-cache hits — billed at a different
                                   // rate where the provider supports it; undefined if the
                                   // provider doesn't report this separately
}

// Owned by llm-provider/domain — this is what enrichment/'s Enricher depends on. Unchanged in
// shape from spec-indexing.md except for the added `context` parameter (see "Required
// amendments" below).
interface ChatModel {
  readonly provider: string
  readonly model: string
  generateJSON<T>(prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }): Promise<T>
}

// Owned by llm-usage/domain. Plain DTO — architecture rule 10.
interface LlmCallContext {
  tenantId: string                   // struct field → lowercase `d` per spec-tenancy naming convention
  callSite: CallSite
}

// One value per enrichment method (Enricher's five ingest methods + QueryRewriter's
// hypotheticalAnswer, plus PageSynthesizer's synthesizePage and ConflictJudge's
// judgeConflict — spec-modules.md's per-consumer port split) — set by the enrichment
// implementation itself when it calls generateJSON, not by its own callers (which supply
// only tenantID — see "Required amendments" below).
type CallSite =
  | 'layer1_prefix_fusion'
  | 'layer2_propositions'
  | 'layer3_raptor_summary'
  | 'layer4_entity_extraction'
  | 'layer4_community_summary'
  | 'layer5_hyde'
  | 'wiki_page_synthesis'          // enrichment's PageSynthesizer arm — spec-wiki.md accepted
  | 'reconciliation_conflict_judgment'  // enrichment's ConflictJudge arm — spec-reconciliation.md
  | 'search_answer_synthesis'      // enrichment's AnswerSynthesizer arm — plan-complete-wiki.md
  | 'memory_reflect'               // same arm, AnswerSynthesisInput.purpose 'reflect' (2026-12-29, plan-memory-reflect.md D4; additive, no migration). Phase 2: a `BudgetGuard` with job `reflect` counts only this call site (`REFLECT_CALL_SITES`); the admin spend readout shows it as `spend.reflect`, never added to observations
  | 'conventions_naming'           // enrichment's ConventionAnalyst arm — spec-codebase-conventions.md (amended 2026-12-18)
  | 'conventions_discovery'        // same arm, open-ended idiom discovery
  | 'observations_grouping'        // observations job, grouping step — spec-shared-memory.md (amended 2026-12-27)
  | 'observations_belief'          // observations job, belief-writing step

// InstrumentedChatModel implements ChatModel by wrapping one RawChatModel:
//   1. call raw.generateRaw(prompt, opts), timing start-to-finish
//   2. on success: parse `.text` as JSON (absorbs spec-indexing.md's "parse defensively, retry
//      on malformed output" responsibility — this is where that now lives, not in Enricher)
//   3. either way (success or exhausted-retry failure): call recordUsage(...) — never skipped,
//      never conditional on the call having succeeded
//   4. return the parsed T (or rethrow), unchanged from what Enricher already expects today

// Owned by llm-usage/domain
interface UsageRecorder {
  record(entry: UsageEntry): Promise<void>
}

interface UsageEntry {
  tenantId: string                   // struct field → lowercase `d` per spec-tenancy naming convention
  provider: string
  model: string
  host: string
  callSite: CallSite
  usage: TokenUsage                // omitted fields (e.g. on a failed call with no usage
                                    // reported) default to zero, never null — a failed call
                                    // still costs whatever tokens the provider billed for it
  latencyMs: number
  status: 'success' | 'error'
  errorType?: 'timeout' | 'rate_limited' | 'malformed_json' | 'provider_error'
}

// llm-usage/app use cases (narrow, purpose-built — architecture rule 14, same reasoning
// spec-indexing.md's ListDocumentRefs already applies)
interface GetUsageSummary {
  execute(tenantID: string, opts: {
    from: string; to: string          // ISO timestamps
    groupBy: 'provider' | 'model' | 'call_site' | 'day'
  }): Promise<UsageSummaryRow[]>
}

interface UsageSummaryRow {
  groupKey: string                    // the provider/model/call_site/day value this row covers
  inputTokens: number
  outputTokens: number
  costUsd: number | null              // null only if no pricing row covered every call in this group
  callCount: number
  errorCount: number
}

interface GetTotalCost {
  execute(tenantID: string, opts: { from: string; to: string }): Promise<{
    totalCostUsd: number | null
    totalInputTokens: number
    totalOutputTokens: number
    callCount: number
  }>
}

// Owned by llm-usage/domain — the driven port GetUsageSummary/GetTotalCost/ListUsageEntries all
// delegate to (docs/specs/spec-llm-usage-dashboard.md Decision 1; the aggregate-only
// summarize/totalCost methods below are unchanged from `GetUsageSummary`/`GetTotalCost`'s own
// shape above — `UsageQuery` names the interface those two use cases were always implicitly
// backed by, and adds the one new row-level method, `listEntries`). Implemented by
// `PgUsageQuery` (llm-usage/adapters/postgres).
interface UsageQuery {
  summarize(tenantID: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]>
  totalCost(tenantID: string, opts: UsageRangeOpts): Promise<TotalCostResult>
  listEntries(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage>
}

interface UsageRangeOpts {
  from: string                        // ISO timestamp, inclusive lower bound
  to: string                          // ISO timestamp, exclusive upper bound
}

interface UsageSummaryOpts extends UsageRangeOpts {
  groupBy: 'provider' | 'model' | 'call_site' | 'day'
}

interface TotalCostResult {
  totalCostUsd: number | null
  totalInputTokens: number
  totalOutputTokens: number
  callCount: number
}

// Row-level read (spec-llm-usage-dashboard.md Decision 1) — backs both a drill-down table and a
// CSV export, neither of which can be built from GetUsageSummary's aggregates alone. Filters are
// all optional/independent and combinable; `status`/`callSite` are closed unions (matching
// `llm_usage_log`'s own CHECK constraints and `CallSite` above) so an invalid filter value is a
// type error, not a silently-ignored WHERE clause.
interface UsageEntryFilters {
  provider?: string
  model?: string
  callSite?: CallSite
  status?: 'success' | 'error'
}

interface ListUsageEntriesOpts extends UsageRangeOpts {
  filters?: UsageEntryFilters
  cursor?: string                     // opaque, same convention as every other list read in this
                                       // system (spec-search.md's cursor pagination)
  limit: number                       // rejected above MAX_USAGE_ENTRIES_LIMIT (50) with a typed
                                       // error the HTTP layer maps to 400
}

interface UsageLogEntry {
  id: string
  provider: string
  model: string
  host: string
  callSite: CallSite
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number | null
  costUsd: number | null              // null only if no pricing row covered this call
  latencyMs: number
  status: 'success' | 'error'
  errorType: 'timeout' | 'rate_limited' | 'malformed_json' | 'provider_error' | null
  createdAt: string                   // ISO timestamp
}

interface UsageEntryPage {
  entries: UsageLogEntry[]
  nextCursor: string | null
}

// llm-usage/app's third narrow use case (architecture rule 14), following GetUsageSummary's
// exact shape (TenantResolver.resolve, then delegate to UsageQuery) — see "Required amendments"
// item 6 below.
interface ListUsageEntries {
  execute(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage>
}
```

`GetUsageSummary`/`GetTotalCost`/`ListUsageEntries` now have a real first consumer:
`docs/specs/spec-llm-usage-dashboard.md`'s `accounts/app` read wrappers (`GetLlmUsageSummary`/
`GetLlmTotalCost`/`ListLlmUsageEntries`/`ExportLlmUsageCsv`), reachable from `packages/admin`'s
`/admin/llm-usage` screen. `ListUsageEntries`/`UsageLogEntry`/`UsageEntryPage` (and the
`UsageQuery.listEntries` method they're built on) did not exist before that PRD — see "Required
amendments" item 6 below for exactly what changed and why.

## OTel emission

First-phase requirement (Goals, above), not deferred. `InstrumentedChatModel` emits both a span
and a set of metric instruments per call — the same call that produces the `llm_usage_log` row —
using the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
wherever they define an attribute, and a knowhow-specific `knowhow.*` namespace only for the two
attributes the (still-experimental) conventions don't cover: tenant and call site.

**Span** (`gen_ai.<operation_name>`, e.g. `gen_ai.chat`), attributes:

| Attribute | Value |
|---|---|
| `gen_ai.system` | `provider` (`'lm-studio'` \| `'bedrock'` \| `'vertex'`) |
| `gen_ai.request.model` | `model` |
| `server.address` | `host` |
| `gen_ai.usage.input_tokens` | `usage.inputTokens` |
| `gen_ai.usage.output_tokens` | `usage.outputTokens` |
| `knowhow.tenant_id` | `tenantId` |
| `knowhow.call_site` | `callSite` |
| `knowhow.cost_usd` | computed cost, or omitted entirely if the pricing lookup returned `NULL` — a vendor-extension attribute, following the same precedent OTel-native GenAI instrumentation projects (e.g. OpenLIT) already set for cost, which the official conventions don't standardize yet |

Span status is set to `Error` (with `error_type` recorded as the exception/status message) on a
failed call, `Ok` otherwise — this is what makes error rate and latency percentiles per
provider/model queryable in a trace backend with zero custom dashboard work.

**Metrics** (instrument names per the same semantic conventions):

- `gen_ai.client.token.usage` (histogram) — recorded twice per call, once with
  `gen_ai.token.type = 'input'` and once with `'output'`, both carrying the same
  `gen_ai.system`/`gen_ai.request.model`/`knowhow.tenant_id`/`knowhow.call_site` attributes as the
  span, so per-tenant or per-model token-volume dashboards need no join back to Postgres.
- `gen_ai.client.operation.duration` (histogram, seconds) — the same latency captured in
  `llm_usage_log.latency_ms`, recorded as an OTel metric so p50/p95/p99 are queryable directly in
  the metrics backend.

**Why both a durable Postgres row and an OTel span/metric, not one or the other:** they answer
different questions at different retention horizons. `llm_usage_log` is the system of record for
per-tenant cost attribution and billing-grade reporting (`GetUsageSummary`/`GetTotalCost`) —
exact, SQL-queryable, retained indefinitely. OTel spans/metrics are for operational
observability — real-time latency/error-rate/throughput, typically at a shorter retention
(whatever the Tempo/Prometheus deployment is configured for) and not tenant-isolated by RLS the
way Postgres is (span/metric attributes are visible to whoever can query the backend — do not
treat the OTel path as tenant-isolated; `knowhow.tenant_id` is an attribute for filtering, not an
access-control boundary). Emitting only one would leave the other question unanswered, and
neither is a strict subset of the other's capability.

Both emissions happen unconditionally, from the same code path in `InstrumentedChatModel`,
subject to the same failure-handling rule as `RecordUsage`: if the OTel SDK/exporter is
unreachable, the span/metric emission is best-effort (OTel's own SDK already no-ops/buffers on
exporter failure by design) and never blocks or fails the underlying generation call.

## Data model

Postgres, same instance as everything else (modular monolith, per `spec-modules.md`).

```sql
CREATE TABLE llm_usage_log (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,        -- server-injected via LlmCallContext, never caller-supplied
  provider              TEXT NOT NULL,        -- 'lm-studio' | 'bedrock' | 'vertex'
  model                 TEXT NOT NULL,
  host                  TEXT NOT NULL,
  call_site             TEXT NOT NULL,        -- CallSite value
  input_tokens          INT NOT NULL DEFAULT 0,
  output_tokens         INT NOT NULL DEFAULT 0,
  cached_input_tokens   INT,
  cost_usd              NUMERIC(12,6),        -- computed at write time; NULL if no pricing row covers
                                               -- this provider/model at created_at (see below) —
                                               -- absence of a price is not an error
  latency_ms            INT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('success', 'error')),
  error_type            TEXT CHECK (error_type IN ('timeout', 'rate_limited', 'malformed_json', 'provider_error')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tenant isolation, identical pattern to every other tenant-scoped table (spec-tenancy.md decision 1)
ALTER TABLE llm_usage_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_usage_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON llm_usage_log
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

CREATE INDEX idx_llm_usage_tenant_time   ON llm_usage_log (tenant_id, created_at DESC);
CREATE INDEX idx_llm_usage_tenant_model  ON llm_usage_log (tenant_id, provider, model);
CREATE INDEX idx_llm_usage_tenant_site   ON llm_usage_log (tenant_id, call_site);
-- Added by spec-llm-usage-dashboard.md Decision 1 (Assumption A8) — none of the three indexes
-- above cover a `status`-filtered ListUsageEntries read; without this, a `status = 'error'`
-- filter over a wide range on a high-volume tenant could force scanning most of the tenant's row
-- volume before returning one page. Additive only, no existing query changes shape.
CREATE INDEX idx_llm_usage_tenant_status ON llm_usage_log (tenant_id, status, created_at DESC);

-- Global pricing catalog — not tenant-scoped, no RLS. Effective-dated so a price change never
-- rewrites the cost already recorded against calls made under the old price.
CREATE TABLE llm_pricing (
  provider                    TEXT NOT NULL,
  model                       TEXT NOT NULL,
  input_cost_per_1k           NUMERIC(12,6) NOT NULL,
  output_cost_per_1k          NUMERIC(12,6) NOT NULL,
  cached_input_cost_per_1k    NUMERIC(12,6),   -- NULL = same rate as input_cost_per_1k
  effective_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, model, effective_from)
);

CREATE INDEX idx_llm_pricing_lookup ON llm_pricing (provider, model, effective_from DESC);
```

**Cost computation, at write time, inside `RecordUsage`:** select the `llm_pricing` row for
`(provider, model)` with the greatest `effective_from <= now()`; if none exists, write the row
with `cost_usd = NULL` rather than failing the write — an unpriced model (e.g. a brand-new
Bedrock/Vertex model id not yet added to the catalog, or LM Studio in dev where cost is always
`$0` and a `0` row should be seeded once per model rather than left `NULL`) must never block usage
from being recorded; it only means cost for that row is presently unknown and shows up as such in
`GetUsageSummary`/`GetTotalCost` (both surface `costUsd: null` for any group containing an unpriced
call, rather than silently treating it as zero).

**Recomputation is explicitly out of scope.** If a price is corrected retroactively (the catalog
had the wrong number), previously written `llm_usage_log.cost_usd` values are not rewritten —
`llm_pricing` is a point-in-time-effective catalog, and correcting history is a manual
operator action (an `UPDATE ... WHERE created_at BETWEEN ...` against the specific affected rows),
not an automatic behavior of this system.

## Failure handling

`RecordUsage`/`UsageRecorder.record` failures (DB unreachable, RLS misconfiguration, etc.) are
caught inside `InstrumentedChatModel` and logged, never rethrown — matches
`spec-indexing.md`'s enrichment failure-handling principle ("no enrichment failure should ever
fail the underlying ingestion of a document") applied one layer further in: no usage-recording
failure should ever fail the underlying generation call, or the enrichment step depending on it.
A dropped usage row means that one call's cost is invisible, not that ingestion or search
degrades.

Conversely, a failed *generation* call (provider error, exhausted retries, malformed JSON after
retry) still gets an `llm_usage_log` row — `status = 'error'`, `error_type` set, `output_tokens`
whatever the provider billed for before failing (often `0`, but not assumed to be) — because a
failed call can still cost money (a provider that billed for a truncated/malformed response is
common) and undercounting cost by silently dropping failed calls would be a worse default than
overcounting.

## Testing plan

Per `docs/rules/rule-testing.md`:

- **Unit (majority):** `PricingLookup`'s effective-dated row selection (correct row for a given
  timestamp, `NULL` cost when no row covers the model — never a thrown error); `RecordUsage`
  against a faked `UsageRecorder` and faked `TenantResolver`; `InstrumentedChatModel`'s
  success/error/latency capture against a faked `RawChatModel` and a faked `RecordUsage` — assert
  `recordUsage` is called exactly once per `generateJSON` call regardless of whether the wrapped
  call succeeds, throws, or the JSON fails to parse, and assert a throwing `RecordUsage` does not
  propagate past `InstrumentedChatModel` (the failure-handling contract above, proven, not just
  asserted in prose). Same suite asserts the OTel span/metric emission using OTel's in-memory
  span/metric exporters (`@opentelemetry/sdk-trace-base`'s `InMemorySpanExporter` and the metrics
  equivalent) — no real collector needed for this: assert the expected attributes
  (`gen_ai.system`, `gen_ai.request.model`, `knowhow.tenant_id`, `knowhow.call_site`, token counts)
  are present on both success and error, and that a broken exporter doesn't propagate either.
- **Integration (few, one per adapter):** one test against a real Postgres, proving
  `FORCE ROW LEVEL SECURITY` actually blocks a cross-tenant read of `llm_usage_log` (same shape as
  every other tenant-owning module's required integration case, per `spec-tenancy.md`'s testing
  implications), and one proving the effective-dated pricing lookup picks the latest row
  `<= now()` from real inserted rows, not just in a mocked domain test.
- **E2E (fewest):** no new E2E. `spec-indexing.md`'s existing full-pipeline E2E test (ingest a
  document, assert it's retrievable) gains one additional assertion — at least one
  `llm_usage_log` row exists for that run — rather than a separate end-to-end test, per
  `rule-testing.md`'s guidance against duplicating coverage across levels.

## Required amendments to other specs — APPLIED

Same convention as `spec-fact-context.md`/`spec-tenancy.md`/`spec-search.md`: applied to the
target docs, recorded here.

1. **`spec-indexing.md`**, "Ports" section — `ChatModel.generateJSON`'s signature gains the
   `context: LlmCallContext` parameter shown above. Every enrichment method
   (`enrichChunk`, `extractPropositions`, `summarizeCluster`, `extractEntities`,
   `summarizeCommunity` on `Enricher`; `hypotheticalAnswer`, since moved to `QueryRewriter` by
   `spec-modules.md`'s 2026-07-23 per-consumer port split; `synthesizePage` on
   `PageSynthesizer`, `spec-wiki.md` now accepted; and `judgeConflict` on `ConflictJudge`,
   `spec-reconciliation.md` now decided) gains one new parameter, `tenantID: string`
   — not a full `LlmCallContext`; enrichment's own implementation constructs the richer object
   (adding the fixed `callSite` literal for whichever method is running) when it calls down into
   `ChatModel`, so callers of `Enricher` only ever thread a plain tenant id, the same convention
   `indexing/app`'s use cases already use everywhere else. Also amended: "Architecture position"'s
   `llm-provider/` tree (adds `instrumented.ts`), "Why a two-port split" (notes the `RawChatModel`/
   `InstrumentedChatModel` seam), "Provider adapters" (adapters surface `host`), "Failure
   handling" (a failed call still gets an `llm_usage_log` row), the Layer 5 `hydeEmbed` sample,
   and the `ChatModel`/`RawChatModel` contract-test wording.
2. **`spec-indexing.md`**, indexing/app use cases (`IndexDocument`, `BuildRaptorTree`,
   `DetectCommunities`, `ReindexDocument`) — each already takes a required `tenantID`
   (spec-indexing.md, "Architecture position"); this amendment only requires that value be
   forwarded into whichever `Enricher` method the use case calls, not a new parameter on the use
   cases themselves. No signature change needed beyond item 1 above.
3. **`spec-search.md`** — the HyDE call site (`Enricher.hypotheticalAnswer` at the time; now
   `QueryRewriter.hypotheticalAnswer`, Search pipeline
   stage 2, and the dependency list in "Position and directory shape") now threads the request's
   already-resolved `queryContext.tenantId` (per `spec-tenancy.md` decision 4 — server-injected)
   as that call's `tenantID` parameter. Recorded in that spec's own "Required amendments" log
   (item 6).
4. **`spec-modules.md`** — added `llm-usage/` to the module list (shared leaf beside `tenancy/`/
   `identity/`, depending only on `tenancy/`, depended on only by `llm-provider/`) and the
   dependency graph edges `llm-provider/ ──uses──▶ llm-usage/ ──uses──▶ tenancy/`. Added
   `llm-usage/`'s data ownership (`llm_usage_log`, `llm_pricing`), its composition-root wiring
   (`RawChatModel` always wrapped in `InstrumentedChatModel`; OTel SDK + `RecordUsage` wiring),
   and its testing-implications line.
5. **`docs/documentation_index.md`** — added this spec to the system-overview prose, the
   subsystem table, and the document index table, with a "Read when" pointing at any change to
   `llm-provider/`'s adapters, `enrichment/`'s `Enricher` implementation, or the
   `llm_usage_log`/`llm_pricing` schema.
6. **`docs/specs/spec-llm-usage-dashboard.md`** (Decision 1) — the reverse-direction amendment
   this section otherwise doesn't carry: that PRD is what actually gives `GetUsageSummary`/
   `GetTotalCost` their first real consumer, and adds the row-level read path this module's
   "Ports" section above now documents. Concretely: named the `UsageQuery` driven port
   (`summarize`/`totalCost`/`listEntries`) that `GetUsageSummary`/`GetTotalCost` were always
   implicitly backed by but this spec never named explicitly; added `listEntries` to it plus the
   `UsageEntryFilters`/`ListUsageEntriesOpts`/`UsageLogEntry`/`UsageEntryPage` types and the new
   `ListUsageEntries` app use case (all shown in "Ports" above); added `idx_llm_usage_tenant_status`
   to "Data model" (a `status`-filtered `listEntries` read has no covering index without it — none
   of this module's original three indexes were written with that access pattern in mind). No
   change to `RecordUsage`/`UsageRecorder`/the write path, to `InstrumentedChatModel`, or to any
   OTel emission — this amendment is entirely on the read side. `llm-usage/adapters/postgres` gains
   `PgUsageQuery.listEntries` (same `withTenantScopedConnection` pattern as `summarize`/`totalCost`);
   `MAX_USAGE_ENTRIES_LIMIT` (50) and `UsageEntriesLimitExceededError` are new exports enforcing a
   server-side cap on `ListUsageEntriesOpts.limit` independent of whatever the UI happens to
   request.

## Post-MVP

| Feature | Description |
|---|---|
| Budget enforcement | Per-tenant hard caps / soft-alert thresholds, checked before or after a call, using the same `llm_usage_log` data this spec already captures |
| Anomaly/spike alerting | A consumer of `GetUsageSummary` (or an alert rule against the OTel metrics) watching for per-tenant deviation from baseline — needs the recording/emission mechanism this spec builds, not a change to it |
| Pre-built Grafana dashboard/alert rules | The span/metric attribute mapping above is fixed in phase 1; the actual dashboard JSON/alert rules consuming it are ops artifacts, built once real query patterns are known |
| Prompt-cache-aware cost modeling beyond `cachedInputTokens` | Some providers expose more granular cache-tier pricing (e.g. multiple cache TTL tiers at different rates) than the single `cached_input_cost_per_1k` column models today |
| Embedding-call latency instrumentation | Out of scope per Non-goals; could reuse this module's shape if ever needed, but embedding has no cost dimension to justify it today |

## Open decisions

- **`CallSite` extensibility.** Fixed as a closed union (one literal per enrichment method) rather
  than a free-form string, so a typo in a call site can't silently create an unqueryable bucket.
  If a future module besides `enrichment/` ever calls `ChatModel` directly (none does today — see
  `spec-modules.md`'s dependency graph, `ChatModel` has exactly one consumer), its call sites would
  need to extend this union, not invent a parallel free-form scheme.
  **Amended (2026-12-18, `docs/plans/plan-codebase-conventions.md` Phase 2):** `conventions_naming` and
  `conventions_discovery` are added (additive; `llm_usage_log.call_site` has no CHECK, so no migration). The
  literals are reserved in `llm-usage/` and mirrored in `accounts/`'s `CallSiteDto` (parity test) in Phase 2; the
  `enrichment/` arm that sets them (`ConventionAnalyst`) lands in Phase 3, so until then no row carries them.
  `conventions/` budgets by a call-count cap plus a pre-call token estimate and does **not** read usage back
  (`ChatModel` returns only data; widening it is rejected, ADR 0011); the ledger by `call_site` remains the audit record.
  **Amended (2026-12-27, `docs/plans/plan-agent-memory.md` Phase 4):** `observations_grouping` and `observations_belief` are added
  (additive; no CHECK, so no migration) so the admin panel shows observations cost separately; mirrored in `accounts/`'s `CallSiteDto`
  and reserved in the consumer guard until the Phase 5 job exists.
- **Whether `cost_usd = NULL` rows should block a release.** Left unresolved here: an operational
  question (does an unpriced-model scan gate a deploy, the way `spec-indexing.md`'s
  model-mismatch scan does for embeddings) rather than an architecture one. Revisit once
  `llm-usage/` has real data to look at.
- **Which OTLP backend phase 1 actually points at.** This spec fixes the emission contract
  (semantic conventions, attributes, instrument names) and the fact that the endpoint is
  env-var-config, but not the concrete backend to run in dev/prod. Given the rest of this system's
  self-hosted-by-default bias, a local Grafana Tempo (traces) + Prometheus (metrics) +
  Grafana (dashboards) stack, wired via `docker-compose` alongside the existing Postgres, is the
  likely default — but this is a deployment/ops decision, not an architectural one, and doesn't
  block implementing the emission code above (spans/metrics emitted with no collector configured
  simply go nowhere, per the OTel SDK's own no-op-on-missing-exporter behavior — not an error).

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 4, P4-1; `spec-shared-memory.md` "Phase 4 decisions")

- `CallSite` gains two additive literals, `observations_grouping` and `observations_belief` (P4-D4). The column is
  TEXT without a CHECK, so there is no migration. Memory spend is `summarize(groupBy: call_site)` filtered to those
  two sites; a `null` `costUsd` (unpriced model) is never counted as 0, the budget guard then falls back to the
  per-run token cap and the panel shows "unpriced". No vendor price claim is used anywhere. Nothing emits these
  call sites until Phase 5.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 5, P5-1; `spec-shared-memory.md` "Phase 5 decisions")

- Call sites `observations_grouping` and `observations_belief` now have their consumer: the Phase 5 beliefs job (P5-D7), through
  `InstrumentedChatModel` like every call. Model errors count in `memory_observations_llm_calls_total{outcome=error}`. Beliefs themselves are never
  sent to a model (source `agent-beliefs` is LLM-forbidden, P5-D2); the job's input is note evidence of one visibility class (P5-D8).
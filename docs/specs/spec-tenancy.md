# Tenancy — Decisions Spec

**Status: decided.** This spec fixes how multi-tenancy works across the whole system: the
default isolation mechanism, the escape hatch for a tenant that needs its own database
instance, and who owns tenant identity. It resolves a gap `spec-wiki.md` already flagged but
explicitly deferred — that document's `wiki.tenant` table admitted tenant identity is broader
than `wiki/` without saying where it actually belongs (`spec-wiki.md`, "Tables" section). This
spec is that answer, generalized to every module that stores tenant-scoped data, not just
`wiki/`. Sections below list the amendments this forces on `spec-modules.md`,
`spec-indexing.md`, `spec-fact-context.md`, `spec-mcp-server.md`, and `spec-wiki.md`.

**All amendments below have been applied** to their target documents — same convention as
`spec-fact-context.md`'s "Required amendments... — APPLIED" checklist. The list is retained as
the record of what changed, not as outstanding work; the target specs' own copies (schema,
`QueryContext`/`query_context` shapes, module list) are current and this spec's *semantics*
remain the normative reference if the two ever drift.

## Problem

Every module that persists content — `indexing/` (documents, chunks, embeddings, fact context),
`wiki/` (pages, redirects, structure proposals), and any future connector with per-tenant sync
state — needs the same two guarantees:

1. **Default case: cheap to add a tenant, cheap to run many of them.** Most tenants are small
   and don't need physical isolation; paying a per-tenant operational tax (a migration run, a
   connection pool, a schema in the catalog) for every one of them doesn't scale past the tens.
2. **Escape hatch: a specific tenant can be moved to its own database instance** — for a
   compliance/data-residency requirement, a noisy-neighbor problem, or a contractual isolation
   guarantee — **without rewriting the module that serves it.** Per `docs/rules/architecture.md`'s
   "Designing for extraction" section, this must be a wiring change, not a schema-shape change
   or a new code path.

These two requirements are not in tension if isolation and physical placement are treated as
separate concerns: isolation is always row-level security keyed on `tenant_id`; physical
placement (which Postgres instance a given tenant's rows live on) is a routing decision made
once per tenant, at connection-acquisition time, invisible to query logic. That separation is
this spec's core decision.

## Decisions

### 1. Isolation mechanism — DECIDED: shared schema, `tenant_id` column, Postgres RLS, by default

Every tenant-scoped table gets a `tenant_id UUID NOT NULL` column and a row-level security
policy keyed off a per-transaction session variable. This is the default for all tenants,
including ones later moved to a dedicated instance (decision 2) — RLS is the isolation
mechanism everywhere, not just the shared-instance fallback.

**Alternative considered, not chosen as the default: schema-per-tenant** (`acme.documents`,
`globex.documents`, ...). Gives stronger physical isolation and trivial single-tenant
offboarding (`DROP SCHEMA acme`), at the cost of running every migration once per tenant schema
and connection-pool/`search_path` management that scales with tenant count — Postgres catalog
bloat and `pg_dump`/`pg_upgrade` slowdown are real past a few dozen schemas. Reasonable if
tenant count stays in the tens; the wrong default once it doesn't. Decision 2 gives the same
physical-isolation benefit to the specific tenants that need it, without making every tenant pay
for it.

**Mechanics, normative:**
- `ALTER TABLE <t> ENABLE ROW LEVEL SECURITY; ALTER TABLE <t> FORCE ROW LEVEL SECURITY;` — `FORCE`
  is required, not optional. Postgres exempts the table owner from RLS by default; if the
  application's DB role owns its tables (the common case), an unforced policy is a no-op for
  that role and isolation silently doesn't happen.
- Policy predicate: `USING (tenant_id = current_setting('app.tenant_id')::uuid)`.
- Every module's Postgres adapter issues `SET LOCAL app.tenant_id = $1` as the first statement
  in the transaction, before any tenant-scoped query — **`SET LOCAL`, never bare `SET`.**
  `SET LOCAL` is transaction-scoped and always reset at `COMMIT`/`ROLLBACK`; a bare `SET` is
  connection-scoped and, under a transaction-mode pooler (PgBouncer et al.), can leak one
  tenant's session variable onto the next unrelated transaction that reuses the same physical
  connection. This is a hard requirement, not a style preference.
- A missing/unset `app.tenant_id` makes the policy predicate evaluate against `NULL`, which
  matches no rows — a forgotten `SET LOCAL` fails closed (returns nothing) rather than leaking
  cross-tenant, which is why `FORCE` + `SET LOCAL` together are load-bearing, not defense in
  depth on top of application-level filtering alone. Application-level `WHERE tenant_id = ...`
  filtering should still be written (cheaper to read, catches bugs earlier) — RLS is the backstop
  that fails closed when that filter is missing, not a replacement for writing it.

### 2. Instance-level escape hatch — DECIDED: per-tenant `db_target`, same schema everywhere

A tenant record carries a nullable `db_target`: `NULL` means "the default shared pool"; a
non-null value is a key into a pool map the composition root wires up, pointing at a dedicated
connection pool — which may be a dedicated Postgres instance. Moving a tenant is an update to
this one field plus provisioning the target instance (schema migrations applied there, same as
any other instance) — **not a code change, not a different query shape, not a different RLS
policy.** A tenant on a dedicated instance still gets `tenant_id`-keyed RLS there; running solo
on an instance doesn't remove the column or the policy, it just means the policy is presently
matching one tenant's rows out of one tenant's rows. This is what keeps decision 1's default and
decision 2's escape hatch the same code path, per the extraction requirement in the Problem
section.

**Granularity: whole-tenant, not per-module.** `db_target` applies to every module storing that
tenant's data (`indexing/`, `wiki/`, any future one) — a tenant needing isolation almost always
needs it for all its data, not a subset, and a single flag is simpler to reason about and audit
than per-module overrides. If a real case for per-module placement shows up later, `db_target`
can become a small JSON map (`{"indexing": "acme-dedicated", "wiki": "default"}`) without
changing the port contract (decision 4) — deferred until there's a concrete need, per
`docs/rules/architecture.md`'s "skip ceremony" guidance.

### 3. Canonical tenant identity — DECIDED: new shared module, `tenancy/`

`spec-wiki.md` created `wiki.tenant` (`id`, `name`, `access_level`) for its own access-tier
config and explicitly flagged that tenant identity is a broader concept than `wiki/` owns
(`spec-wiki.md`, "Tables"). Bolting `db_target` onto that table would compound the problem this
spec exists to fix. Instead: a new module, `tenancy/`, sitting beside `embedding/`/`enrichment/`
in `spec-modules.md`'s module list — a concept multiple modules need identically, pulled out
rather than nested under whichever module needed it first (the same reasoning `spec-modules.md`
gives for `embedding/`).

`tenancy/` owns exactly one table (schema below) and exposes one port. It depends on nothing.
Every module that persists tenant-scoped data — currently `indexing/`, `connectors/runtime/`
(its `connector_sync_state` table, per `spec-connectors.md`), and `wiki/` — depends on
`tenancy/`'s port to resolve a tenant's `db_target` before acquiring a connection. `search/` and
`mcp-server/` do **not** depend on `tenancy/`: they never acquire a tenant-scoped connection
themselves (per `spec-modules.md`, `search/` queries `indexing/`'s read port rather than its
tables directly), so they only need to carry `tenant_id` as an opaque string through
`query_context` (decision 4) — resolving it into a physical pool is `indexing/`'s job alone.

`identity/` (new module, `spec-identity.md`) is a further consumer of `tenancy/`'s port, but for
a different reason than the modules above: it doesn't acquire a tenant-scoped connection at all.
At the transport edge, `identity/`'s `IdentityResolver` calls `TenantResolver.resolve()` to
confirm the tenant a caller's credential maps to is actually usable before minting a
`Principal { tenantId, accessLevel, subject }` — a `{ ok: false, reason: 'suspended' |
'offboarding' }` result (decision 5) is mapped by `identity/` into its own "tenant_unusable"
outcome, which its callers treat as an authentication failure, not a partial success. This is
the resolution of this spec's former "Caller-identity system" open question (see Open questions
below): both `tenant_id` and `access_level` now resolve from that one system, and `identity/`
gets there by composing on top of `tenancy/`'s existing port rather than `tenancy/` growing a
new one.

**`tenancy/`'s table must live on the default pool, always — never itself subject to
`db_target` routing.** Routing a tenant requires knowing that tenant's `db_target` first; if the
registry answering that question were itself routed per-tenant, resolving it would depend on
already knowing the answer. This is not a config option, it's structural: `tenancy/`'s own
adapter is wired to exactly one fixed pool at the composition root, with no resolver step of its
own.

### 4. Where `tenant_id` is resolved — DECIDED: server-injected, never caller-supplied

Same non-negotiable pattern `spec-mcp-server.md` design principle 4 already establishes for
`access_level`: `tenant_id` is resolved once per request, server-side, from the caller's
authenticated identity, by the `identity/` module's `IdentityResolver` at the transport edge
(`spec-identity.md`) — the caller-identity system this decision originally noted as not yet
existing, now speced. The concrete request→tenant mechanism (subdomain, path prefix, or
auth-token mapping) is a per-transport credential-adapter detail there, not fixed here. A tool
argument or request body claiming a `tenant_id` is ignored, never honored.
This extends design principle 4 in `spec-mcp-server.md` to cover both fields under one rule
rather than two similar-but-separately-stated ones.

### 5. Tenant status — DECIDED: `active | suspended | offboarding`, enforced at the port

`tenancy/`'s port refuses to resolve (returns a typed "not usable" result, not a `db_target`)
for a `suspended` or `offboarding` tenant, so a caller can't accidentally keep serving/writing
tenant data mid-offboarding by relying on an application-level check that might be missed in one
of several call sites. `active` is the only status a normal request resolves successfully
against.

## Schema

```sql
CREATE SCHEMA IF NOT EXISTS tenancy;

CREATE TABLE tenancy.tenant (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key         TEXT NOT NULL UNIQUE,     -- stable slug used by request-time resolution (subdomain/path/token mapping)
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active', 'suspended', 'offboarding')),
  db_target   TEXT,                     -- NULL = default pool; else a key into the composition root's pool map
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

No RLS on this table — it has no `tenant_id` column to key a policy on; it's the registry
tenant-scoped tables are resolved against, not itself tenant-scoped data. Access is restricted
at the application layer (only `tenancy/app` writes it) rather than the database layer.

## Port (owned by `tenancy/`'s domain)

```typescript
interface TenantResolver {
  resolve(tenantID: string): Promise<TenantResolution>
}

type TenantResolution =
  | { ok: true; dbTarget: string | null }   // null = default pool
  | { ok: false; reason: 'not_found' | 'suspended' | 'offboarding' }
```

Plain DTO in, plain DTO out — no ORM model, no live connection object crosses this port, per
`docs/rules/architecture.md` rule 10. `dbTarget` is a routing key, not a connection string or
credential; the composition root, not `tenancy/`, is where a key maps to an actual pool.

**Naming convention (normative):** the tenant id is spelled two different ways in TypeScript
across this spec set, and both are intentional, not a typo — `tenantID` (capital `ID`) on **bare
positional function/method parameters** (`resolve(tenantID: string)` above; every `indexing/app`
use case; every enrichment method on `Enricher`/`QueryRewriter`; `execute(tenantID, opts)` on the
`llm-usage/` read use cases), and `tenantId` (lowercase `d`) on **the fields of every named
DTO/struct type** — `Principal.tenantId`, `queryContext.tenantId`, and (resolving a prior
cross-spec erratum where these carried a capital `ID`) `LlmCallContext.tenantId` and
`UsageEntry.tenantId`, both owned by `spec-llm-observability.md`. Rule of thumb: written as a
standalone parameter `f(tenant… : string)` → `tenantID`; written as a named type's field
`Type.tenant…` or `{ tenant… }` → `tenantId`. The split exists only because it's already
load-bearing across every spec that touches tenancy — restating it here so an implementer copying
a signature from one spec to another doesn't "fix" the casing and introduce a mismatch at a module
boundary.

## Composition root wiring

Per `docs/rules/architecture.md` rule 5 ("wire dependencies at the edge"), the composition root
holds:

- **A pool map:** `Record<poolKey, ConnectionPool>` — one required `'default'` entry plus one
  entry per tenant currently overridden onto a dedicated instance. Adding a dedicated instance
  for a tenant is: provision the instance, run the same migrations against it, add one map
  entry, set that tenant's `db_target` to match. No module's code changes.
- **`tenancy/`'s own fixed connection**, wired once, never looked up through the pool map it
  itself helps populate (decision 3).
- Each tenant-data-owning module's Postgres adapter receives both the pool map and a
  `TenantResolver` dependency; at the start of a request/use case it resolves `tenant_id` →
  `dbTarget` → pool, acquires a connection from that pool, and issues `SET LOCAL app.tenant_id`
  (decision 1) before any query. This lookup-then-acquire sequence is identical whether the
  result is the default pool or an override — the module's query code never branches on it.

## Required amendments to other specs — APPLIED

1. **`spec-modules.md`** — add `tenancy/` to the module list, positioned beside `embedding/`/
   `enrichment/` in the dependency graph (a shared leaf module, depended on by `indexing/` and
   `wiki/`, not by `search/`/`mcp-server/`). Add "Access control / multi-tenancy across modules"
   to the module list's resolved concerns — its Non-goals section currently defers this as
   "noted as post-MVP in `spec-indexing.md`, unchanged here"; this spec is that resolution.
2. **`spec-indexing.md`** — every table in the Data model section (`documents`, `chunks`,
   `embeddings`, `propositions`, `summaries`, `entities`, `communities`, `links`, `fact_context`)
   gains `tenant_id UUID NOT NULL` plus the RLS treatment in decision 1. Uniqueness constraints
   that don't currently include it must be widened: `documents (source, source_id)` →
   `(tenant_id, source, source_id)`; `entities (type, name)` → `(tenant_id, type, name)`;
   `links (from_type, from_id, to_type, to_id, rel)` → prefixed with `tenant_id`. `IndexDocument`
   and the other `indexing/app` use cases gain a required `tenantID` parameter, threaded from
   whichever connector or request triggered them. The Postgres adapter is where the
   resolve-then-acquire sequence from "Composition root wiring" above actually runs — `indexing/`
   is the module `search/` depends on for reads (per `spec-modules.md`), so this is also where
   `search/`'s tenant isolation is actually enforced, not in `search/` itself.
3. **`spec-fact-context.md`** — `fact_context` gains `tenant_id` directly (denormalized from its
   subject rather than joined), for the same reason every other table gets it: a table-local RLS
   policy is simpler and cheaper than one that joins out to `chunks`/`propositions`/`links` to
   find the tenant. `fact_supersessions` gains `tenant_id` the same way (denormalized from its
   `superseding_id` row) — omitted from an earlier pass of this amendment despite storing the
   same tenant-scoped data as every other table here; corrected now. The `query_context` object
   (`spec-fact-context.md`'s "Retrieval requirements") gains a required `tenant_id` field,
   server-injected per decision 4 above, hard filtered exactly like `access_level` is today —
   never a ranking signal, never optional.
4. **`spec-mcp-server.md`** — `QueryContext`'s shared shape gains `tenant_id`, resolved and
   injected the same way `access_level` is (design principle 4, extended per decision 4 above to
   cover both fields under one rule). No tool's input schema exposes `tenant_id` as a caller-
   settable argument, matching the existing `access_level` treatment exactly.
5. **`spec-wiki.md`** — `wiki.tenant` is superseded by `tenancy.tenant` as the canonical identity
   record. `wiki/`'s own wiki-specific per-tenant config (`access_level`, the fixed tier a
   tenant's wiki serves at) moves to a `wiki.tenant_config` table keyed by `tenancy.tenant.id`
   (application-level reference, not a DB foreign key — decision 3 means a tenant's `wiki/` data
   and its `tenancy.tenant` row are not guaranteed to share an instance once `db_target` is set,
   so a cross-instance FK isn't possible in general). The "Multi-tenancy" section's two questions
   are answered: question 1 (how a request knows its tenant) is unchanged, still open pending a
   caller-identity system; question 2 (isolation within `wiki`'s own schema, and within
   `indexing/`'s data reached via `search/app`) is resolved by decisions 1, 2, and amendment 3
   above — the "real decision this spec is deliberately not forcing" that `spec-wiki.md` flagged
   is now forced, here.

## Testing implications (per `docs/rules/rule-testing.md`)

- **Unit (majority):** `tenancy/app`'s resolve logic against a faked repository (all four
  `TenantResolution` outcomes: found+default, found+override, suspended, not-found). Each
  tenant-data-owning module's adapter-selection logic (given a `TenantResolution`, does it pick
  the right pool) tested against a faked `TenantResolver` and a fake pool map — no real Postgres
  needed for this part.
- **Integration (few, one per adapter):** one test against a real Postgres with RLS actually
  enabled (`FORCE ROW LEVEL SECURITY` included) proving a missing `SET LOCAL` returns zero rows
  rather than another tenant's rows, and that `SET LOCAL` (not `SET`) doesn't leak across
  transactions on a reused pooled connection. This is a correctness property, not a
  performance one — per the same framing `spec-wiki.md`'s non-functional requirements already
  use for its own tenant-isolation tests, generalized here to every tenant-owning module: every
  such module's integration suite must include a case proving tenant A's request cannot observe
  tenant B's rows, not just a happy-path case per tenant.
- **E2E (fewest):** no new E2E beyond what `spec-modules.md` and `spec-mcp-server.md` already
  specify — tenant isolation is exercised at the integration layer above; an E2E asserting it
  again would duplicate that coverage rather than test wiring, which `docs/rules/rule-testing.md`
  flags as a pyramid violation.
- **`TenantLister.listCreatedBefore` (2026-08-04 amendment, Decision log #8):** unit — a faked
  repository proving the cutoff filter's boundary (a tenant created exactly at `cutoff` is
  excluded, one created before it is included). Integration — real Postgres, seeding tenants with
  backdated `created_at` values, proving the plain (non-RLS, no `dbTarget` routing) query returns
  the correct set. No new E2E — this port has no caller reachable from a public entry point.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 0, P0-3/P0-9): `app.subject` fails closed

Normative text for private memory (`spec-shared-memory.md`, "Phase 0 findings" items 9 and 10).
Not built.

- **Second setting.** Every module's tenant-scoped helper (`indexing`, `wiki`, `llm-usage`,
  `connectors/runtime`, `connectors/webhook`, `projects`) issues a second
  `SELECT set_config('app.subject', $1, true)` (the `is_local = true` form, so `SET LOCAL`
  semantics, never bare `SET`) right after `SET_LOCAL_TENANT_ID_SQL`. Order is fixed: tenant,
  subject, then `statement_timeout`. A caller with no viewer passes `null`, which sets the empty
  string; it never skips the call in a way that lets a pooled connection keep an older value (the
  setting is transaction-local, so nothing carries over). Only `indexing`'s helper needs the value
  for reads in Phase 1; the others issue it for uniformity and take `null`. A shared
  `SET_LOCAL_SUBJECT_SQL` constant lives beside `SET_LOCAL_TENANT_ID_SQL` in `rls-template.ts`.
- **Second policy.** A RESTRICTIVE policy, not a replacement. The canonical `tenant_isolation`
  policy and `tenantIsolationRlsDdl` are unchanged. A new helper in `rls-template.ts` emits
  `CREATE POLICY subject_visibility ... AS RESTRICTIVE FOR SELECT USING (visibility = 'org' OR
  owner_subject = NULLIF(current_setting('app.subject', true), ''))`. The `true` argument returns
  NULL for an unset setting instead of raising; NULLIF maps empty to NULL; NULL matches no owner,
  so an unset subject yields the `org` rows only, never an error and never all rows. Never
  `IS NULL OR`, `IS NOT DISTINCT FROM` or `COALESCE(..., true)`.
- **Byte-equality test (required).** `rls-template.test.ts` pins the new helper's DDL string
  byte for byte, as it does for `tenantIsolationRlsDdl`, and a second test asserts the
  `tenantIsolationRlsDdl` output did not change.
- **Writer and background path (RETRACTED 2026-12-27, review finding).** The earlier claim that a
  `FOR SELECT` restrictive policy leaves `INSERT`/`UPDATE`/`DELETE` under `tenant_isolation` alone, and
  that primary-key addressing avoids the check, was wrong. In Postgres a SELECT policy also governs
  `UPDATE`/`DELETE` whenever `WHERE` or `RETURNING` reads a column, and `INSERT ... ON CONFLICT DO UPDATE`.
  With `app.subject` empty, `DeliverPushEvents`, reindex, expiry and the Phase 3 member purge would see no
  private rows: updates and deletes would silently affect 0 rows, a share/unshare upsert of an existing
  private `source_id` would fail or duplicate, and `deleteOlderForSource` would not supersede older private
  rows (breaking the ordering law). Decision: the restrictive policy is a read-side backstop only. It
  applies `TO` a dedicated read role that read-path transactions `SET LOCAL ROLE` to (`SELECT` only
  grants); writers keep the owner connection role, which the policy does not name. The SQL predicate stays
  authoritative. A bypass role for readers is still rejected. Phase 1 entry gate, with RLS on and a
  non-superuser role: tests for `UPDATE`, `DELETE`, `ON CONFLICT DO UPDATE` and `deleteOlderForSource` of a
  private row with an empty subject must pass, and a read-role `SELECT` of a foreign private row must
  return nothing. If the read-role split proves too invasive, drop the RLS backstop; the predicate and law
  carry the guarantee.
- **Cost (OQ5), P1-01 2026-12-27.** Measured on `knowhow_test` for the SQL arms only; the RLS arm was NOT
  measured (no non-superuser role). The SQL predicate stays the authoritative control, visibility and
  owner are denormalised onto `chunks`/`embeddings` (`spec-shared-memory.md` finding 9), and the restrictive
  policy ships only if an operator reruns with `--read-role` and `rls-denorm` stays within about 2x.
  `agent_notes_config_info{rls_backstop}` is `off` until then.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Default isolation: shared schema+RLS, or schema-per-tenant? | Shared schema + `tenant_id` + RLS, always (decision 1) |
| 2 | How does a tenant get physical isolation without a rewrite? | Nullable `db_target` routing key, same schema/RLS on the target instance too (decision 2) |
| 3 | Per-module or whole-tenant instance placement? | Whole-tenant; per-module deferred until a real need exists (decision 2) |
| 4 | Who owns canonical tenant identity? | New shared module `tenancy/`, not `wiki/` (decision 3) |
| 5 | Where can the tenant registry itself live? | Always the default pool — never subject to its own routing (decision 3) |
| 6 | Can a caller supply `tenant_id`? | No — server-injected only, same rule as `access_level` (decision 4) |
| 7 | What stops a suspended/offboarding tenant being served? | Enforced once, at `tenancy/`'s port, not left to per-call-site checks (decision 5) |
| 8 | How does a caller enumerate tenants (e.g. for reconciliation) rather than resolve one by ID? | A third, narrow, additive port, `TenantLister.listCreatedBefore(cutoff)` — added 2026-08-04; see Non-goals' "UI or API for tenant CRUD" amendment |

## Open questions

- ~~**Caller-identity system.** How a request's `tenant_id` is actually resolved (subdomain, path
  prefix, auth token) is unchanged from the open question `spec-wiki.md` already carried — still
  blocked on a caller-identity/auth system that doesn't exist anywhere in the project yet, same
  dependency `spec-mcp-server.md`'s Non-goals names for `access_level`. Both fields should
  resolve from the same system when it's built, not two parallel ones.~~
  **Resolved:** built as a new module, `identity/`, and its own spec, `spec-identity.md`. A
  pluggable `IdentityResolver` port at the transport edge resolves a caller's credential into a
  `Principal { tenantId, accessLevel, subject }`, and depends on `tenancy/`'s `TenantResolver` to
  confirm the resolved tenant is `active` before that `Principal` is handed back (a
  suspended/offboarding tenant maps to a "tenant_unusable" result, composing with decision 5
  above rather than duplicating its status check). This is exactly what this entry asked for:
  both `tenant_id` and `access_level` now resolve out of the one system. `identity/` is a new
  `TenantResolver` consumer alongside `indexing/`, `connectors/runtime/`, and `wiki/` (see
  decision 3's amended text above) — though, unlike those three, it consumes the port for a
  status check at authentication time, not to route a database connection.
- ~~**Tenant provisioning/offboarding runbook.** This spec fixes the schema and routing
  mechanism; the operational steps to actually provision a dedicated instance for a tenant being
  moved (create instance, run migrations, backfill/cutover, update `db_target`) are an ops
  runbook, not an architecture decision, and aren't written here.~~
  **Resolved:** the mechanism is decided, normative, and ordered — not left as a design fork.
  Moving a tenant onto a dedicated instance (or provisioning one for a new tenant from day one)
  follows this checklist:
  1. Provision the dedicated Postgres instance (infra action; which tool/console does this is
     ops detail, deferred below).
  2. Run the same schema migrations against it that run against every other instance
     (per decision 2 — "same schema everywhere," no divergent migration path for dedicated
     instances). This begins with the composition-root **platform-bootstrap migration** —
     instance-level DDL that owns no module table (`CREATE EXTENSION vector`, `CREATE EXTENSION
     age`; Postgres pinned to 16) — which runs against **every** connection pool/instance (the
     `'default'` pool and every `db_target` instance) **before** any module migration. Because
     extensions are instance-level infrastructure owning no table, this does not conflict with
     rule 11's per-module table ownership; it is what makes moving a tenant a pure wiring change
     (same platform bootstrap + same module migrations everywhere).
  3. If an *existing* tenant is being moved off the shared pool (not a fresh tenant provisioned
     dedicated from the start), backfill that tenant's `tenant_id`-scoped rows from the shared
     pool into the new instance's tables, per tenant-data-owning module. Skipped entirely for a
     tenant that starts dedicated — there is nothing to copy.
  4. Add one entry to the composition root's pool map (`Record<poolKey, ConnectionPool>`,
     per "Composition root wiring" above) pointing at the new instance.
  5. Update that tenant's `tenancy.tenant.db_target` to the new pool key. This is the cutover
     step — before this write, every `TenantResolver.resolve()` call for the tenant still
     returns the old (or null/default) target; the write is what flips subsequent resolutions to
     the new instance. Step 4 must happen before step 5, never after: flipping `db_target` to a
     pool key with no corresponding pool-map entry is a wiring bug (a resolve would return a
     routing key the composition root can't satisfy), not a valid intermediate state.

  What's genuinely deferred, and is ops-runbook content rather than an architecture decision:
  the exact tooling/commands for instance provisioning and migration invocation in whatever
  infra this runs on, the exact backfill/copy mechanism for step 3 (logical replication,
  `pg_dump`/`pg_restore` of a filtered subset, application-level copy — any of these satisfy the
  mechanism above), and the tenant-status lifecycle transitions around this (`active` →
  `offboarding` → eventual removal) once decision 5's states are exercised operationally. None
  of that changes the schema, the port, or the five-step mechanism above.
- ~~**Cross-instance export tooling for offboarding.** Extracting a tenant that stays on the
  shared pool (e.g. for account deletion or a customer-requested export) needs a filtered export
  (`COPY (SELECT ... WHERE tenant_id = ...)` per table, or an equivalent), which is more work
  than a schema-per-tenant `pg_dump` would have been — the tradeoff decision 1 accepts
  explicitly. Not designed here; revisit if/when it's actually needed.~~
  **Resolved:** the v1 mechanism is a per-table filtered export — `COPY (SELECT * FROM <table>
  WHERE tenant_id = $1) TO ...`, or a module's own equivalent — run against each tenant-data-owning
  module's own tables. Per `docs/rules/architecture.md` rule 11 ("one module, one data owner")
  and rule 7 (cross-module calls go through public ports, never by reaching into another
  module's internals), this is explicitly **not** one central cross-module dumper that iterates
  every module's schema — it doesn't own that data and shouldn't need to know its shape. Instead,
  each tenant-data-owning module (`indexing/`, `connectors/runtime/`, `wiki/`) exposes its own
  export use case over its own tables, using the filtered-`COPY` mechanism against its own
  schema; a caller needing a full-tenant export (an offboarding workflow, an account-deletion
  request) invokes each owning module's export path independently and assembles the result at
  the caller, not inside any one module. This keeps the same property decision 2 already relies
  on — a module can be extracted into its own service without its export path changing shape,
  because it was never reachable from outside its own port to begin with. The mechanism is
  decided here; per `docs/rules/architecture.md`'s "skip ceremony" guidance, the actual export
  use case in each module is built on-demand, when an offboarding/export request is the first
  real caller — not spun up speculatively ahead of one.

## Non-goals

- Re-deciding `spec-fact-context.md`'s `sensitivity`/`access_level` model — that answers "who
  may see this," orthogonal to "which organization does this belong to," and is unchanged by
  this spec beyond adding the new `tenant_id` field alongside it.
- A UI or API for tenant CRUD — `tenancy/app` exposes whatever use cases its consumers need
  (starting with `resolve`); a management surface is a separate concern for whenever one is
  needed. *Amended by `spec-accounts.md` (accepted 2026-07-27):* that surface's backend now
  exists — `accounts/`'s `RegisterAccount` is the first production caller of the
  `TenantProvisioner`/`ProvisionTenant` use case (originally added so the M2 system E2E could
  seed a tenant through a public entry point), and `spec-accounts.md` normatively amends
  `provision` to be **idempotent on `key` and creation-observable**: `provision` returns
  `{ tenant, created: boolean }` — a call with an existing `key` returns the existing tenant's
  row with `created: false` instead of erroring (per architecture rule 12's
  mutations-safe-to-retry requirement), and under concurrency exactly one racing caller for a
  `key` observes `created: true` (the Postgres adapter moves from a plain `INSERT` to
  `ON CONFLICT (key) DO NOTHING ... RETURNING` plus a select-existing fallback). The `created`
  flag is security-load-bearing: `RegisterAccount` rejects registration whenever it is `false`
  (see `spec-accounts.md`'s security amendment — dormant-tenant takeover / concurrent
  co-admin race). No port here previously supported bulk enumeration — `resolve` answers "is this one tenant
  usable," never "which tenants exist." Cross-tenant tooling needs exactly that, without reaching past `tenancy/`'s
  port into its schema (architecture rule 11). A third, narrow, additive port answers it — sibling
  to `TenantResolver`/`TenantProvisioner`, not a signature change to either (the same "widen by a
  new port, never a leaked special case" pattern `TenantProvisioner` itself already established):

  ```typescript
  interface TenantLister {
    listCreatedBefore(cutoff: Date): Promise<TenantSummary[]>
  }

  interface TenantSummary {
    id: string
    createdAt: Date
  }
  ```

  Implemented by `tenancy/adapters/postgres` as a plain `SELECT id, created_at FROM tenancy.tenant
  WHERE created_at < $1` — no RLS to interact with (this table carries none, per Schema above) and
  no `dbTarget` routing (it runs against the default pool only).
- Picking the caller-identity/auth mechanism — out of scope here; it's `identity/`'s and
  `spec-identity.md`'s concern (see Open questions, "Caller-identity system," resolved above).
  This spec only consumes the `Principal.tenantId` that system produces.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 4, P4-1; `spec-shared-memory.md` "Phase 4 decisions")

- `memory_costing_settings` is tenant-scoped under the existing tenant RLS policy through `indexing/`'s
  tenant-scoped helper (tenant, subject, timeout order unchanged); it has no subject predicate, because settings
  are tenant-level, not viewer-level. Tenant B can never read or write tenant A's row.

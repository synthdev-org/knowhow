# Plan: Cross-container resolution within a tenant (Workstream D)

**Status: Proposed.** Sequences `docs/roadmap.md`'s 2026-09-24 entry ("Closing the code-indexing
gap vs. gortex"), Workstream D only, into 4 phases. Built against this repo's existing plan-format
convention (`plan-code-ast-analysis.md`: Scope → Assumptions → numbered Phases, each with Why
first/next, deliverables, Tests, Observability & rollback, Acceptance → Security review →
Compatibility & rollout) and against `docs/specs/spec-code-ast-analysis.md`/`docs/specs/
spec-indexing.md`'s already-decided ports, data model, and language-tier design.

**Relationship to `docs/plans/plan-extend-graph.md`:** that plan already sequenced all seven
`docs/roadmap.md` workstreams (A–G) into 27 phases, and its Phases 14–17 are exactly Workstream D
(its own progress table records 14–17 as "Not started" as of 2026-09-25). This document extracts
and re-verifies those four phases against the codebase's *current* state (several assumptions in
the source phases have since drifted — see "Corrections versus `plan-extend-graph.md`" below) so
Workstream D can be executed as a standalone unit without requiring the other 23 phases. Once this
plan is adopted, `plan-extend-graph.md`'s Phases 14–17 should be replaced with a one-line pointer
to this file rather than left as a second, drifting copy of the same phase content — this plan
does not do that edit itself, since it wasn't asked for, but flags it here so the two documents
don't silently diverge.

## Corrections versus `plan-extend-graph.md`'s Phases 14–17

Verified directly against the current codebase before drafting (not assumed from the source
plan's own text):

- **Confirmed still accurate:** `CrossFileResolver.resolve()` is already async
  (`packages/code-analysis/src/domain/ports.ts:81-84`, shipped by that plan's own Phase 9);
  `checkManifestSizeCap` exists and is exported (`packages/code-analysis/src/adapters/
  manifest-size-guard.ts:24`, re-exported from `packages/code-analysis/src/index.ts:20`);
  `findContainerManifest` exists (`packages/code-analysis/src/adapters/
  cross-file-resolver-shared.ts:90`); `logEvent`/`safeErrorMessage`/`withRoleScopedTenantTransaction`
  are real, exported helpers in `tools/migrate-oidc-to-tier1-sso.ts` (lines 281, 297, 316) already
  reused by `tools/rollback-orphan-tenant-check.ts` and `tools/get-code-language-telemetry.ts`;
  `DocumentStore.listCodeContainers(tenantID)` already returns every `(repo, branch)` pair for a
  tenant, tenant-scoped (`packages/indexing/src/domain/ports.ts:156`); `docs/rules/architecture.md`
  already carries the "Rule 11, standalone recurring read-only audit scripts" category (committed,
  not a draft as the source plan's Phase 15 text worried about — verified against the live file),
  citing this work by its old phase numbers, which Phase 2 below must correct.
- **Corrected:** the source plan's Phase 15/16 assume Python's `setup.py` regex extraction can
  dispatch through "the same widened `CodeAnalysisWorkerRunner` `extract-manifest` protocol Phase 9
  adds." Verified false: `packages/indexing/src/adapters/code-analysis/code-analysis-worker-
  runner.ts` has no `extract-manifest`/`manifestKind` handling today, and the source plan's own
  Phase 9 progress note admits this ("worker-thread manifest-extraction protocol not widened
  (parses in-process instead)"). Phase 3 below builds this widening itself rather than assuming it
  is reusable.
- **Simplified:** the source plan's Phase 14 open question about a "new port-shape decision" for
  the tenant-wide candidate read may not need a new `DocumentStore` method at all — the existing
  `listCodeContainers(tenantID)` (container discovery) plus the existing `listCodeContainerFiles`
  (per-container file read, filterable to manifest basenames) already provide the raw enumeration
  primitives. Phase 1's design decision below must evaluate reusing these two before proposing a
  third method purely for aggregation convenience.
- **Added (found during this plan's own review, not present in the source phases at all):**
  `CrossFileResolver.resolve()`'s own doc comment (`packages/code-analysis/src/domain/
  ports.ts:66-71`) states as a documented invariant that its `repoFiles` parameter is "the current
  file listing for ONE container... this port never reaches across containers." Feeding it
  candidate manifests from *other* in-tenant containers — this plan's entire mechanism — directly
  contradicts that standing contract. Neither `plan-extend-graph.md`'s Phase 14 nor its Phase 15
  ever names amending this port's own signature/doc as a deliverable; both only discuss
  `DocumentStore`'s read shape. Per architecture rule 14 ("change a port with the same care as a
  breaking API change"), Phase 1 below must decide and name this port change explicitly — see
  Phase 1's deliverables and "Compatibility & rollout."
- **Added:** `resolution-scheduler.ts`'s own orchestration interface,
  `CrossFileEdgeResolver.execute(tenantID: string, repo: string, branch: string): Promise<unknown>`
  (`packages/indexing/src/adapters/scheduler/resolution-scheduler.ts`), has no parameter through
  which a precomputed tenant-wide candidate index could reach `resolve-cross-file-edges.ts`'s own
  call into `CrossFileResolver.resolve()`. If Phase 1's chosen design builds the tenant-wide index
  once per tenant (not once per container), this interface needs widening too — a second port
  change Phase 1 must decide alongside `resolve()`'s, not discover mid-Phase-2.
- **Added:** the audit script's per-tenant enumeration should call `tenancy/`'s own existing
  `TenantLister` port (`packages/tenancy/src/domain/tenant-lister.ts`, `listCreatedBefore(cutoff:
  Date)`) rather than writing new, ad hoc raw SQL against `tenancy.tenant` from inside the audit
  script itself. Unlike `entities`/`links` (where reading through `indexing/`'s own port would
  share the exact code path the audit exists to check independently), there is no such argument for
  the tenant list itself — `tenancy/`'s own enumeration logic isn't what's being audited, so reusing
  its existing port (rather than hand-rolling a second `SELECT ... FROM tenancy.tenant`) is the
  right call per architecture rule 6/14, and `docs/rules/architecture.md`'s rule-11 exception list
  never needs widening to name `tenancy.tenant`, since this isn't a bypass of `tenancy/`'s own
  boundary the way the `entities`/`links` reads are of `indexing/`'s. **This does not remove the
  underlying Postgres grant requirement, though — the port only changes *how* the query is issued,
  not *as which role*.** `PgTenantLister.listCreatedBefore` (`packages/tenancy/src/adapters/
  postgres/pg-tenant-lister.ts`) runs its query as whatever role the caller's connection already
  is — it does no `SET LOCAL ROLE` of its own, since `tenancy.tenant` carries no RLS and no default
  grant to non-owner roles. The existing real consumer of this exact port,
  `tools/get-code-language-telemetry.ts`, already establishes the precedent this plan follows: its
  dedicated role is granted `SELECT` on `tenancy.tenant` *in addition to* the table it's actually
  auditing, "because a role with `SELECT` on `documents` alone would fail on the very first step of
  every run" (that script's own comment). Phase 2's audit role needs the identical grant —
  `SELECT` on `tenancy.tenant`, alongside `entities`/`links` — for the same reason.

## Scope

**In scope:**
- Resolving imports/calls across containers (repository+branch pairs) *within one tenant*, closing
  `spec-code-ast-analysis.md`'s Non-goals bullet "Cross-repository / cross-tenant call graphs" for
  the in-tenant case only.
- The four already-shipped Tier 1 `CrossFileResolver` adapters (TypeScript/JavaScript, PHP, Go,
  Python) — bare/external specifier matching extended to check sibling in-tenant containers' own
  manifests before falling back to "external, drop."
- The cross-tenant-leakage detection/remediation toolchain this plan's Security review requires as
  a condition of shipping any cross-container edge at all (a standalone audit script, a companion
  deletion script, two new least-privilege DB roles, a new backup table).
- Doc closure: updating `spec-code-ast-analysis.md`'s Non-goals and `docs/roadmap.md`'s Gap #3 row
  once the feature ships, backed by a stated, tested resolution-rate number.

**Out of scope** (named, not silently dropped):
- **Cross-tenant call graphs, in any form.** Architecture rules 9/11 make this a permanent
  non-goal; this plan only ever widens scope from "one container" to "every container in the
  caller's own tenant."
- **Workstream C's remaining language resolvers** (Rust, C#, Swift, C/C++, Ruby). This plan only
  touches the four Tier 1 languages that already have resolvers; it does not build or depend on
  any new-language resolver.
- **Workstream E's durable cascading-invalidation redesign.** `resolve-cross-file-edges.ts`'s
  existing in-memory `carryOverByContainer` approximation is untouched by this plan — Workstream E
  is a separate body of work. **Real, unresolved overlap, named rather than merged by fiat:**
  whether Workstream E's eventual per-container pending-import signal needs to also cover this
  plan's cross-container candidates, or can stay independent, is not answered here — whoever plans
  Workstream E must decide this explicitly against what Phase 1 below actually ships, not assume
  either answer.
- **Workstream F's reach-index precomputation and Workstream G's scale benchmarking.** Independent
  bodies of work; this plan's new tenant-wide read is a live orchestration path, not a
  precomputed/materialized one.
- **Backfill of already-ingested containers.** Every phase's rollout is "next natural resolution
  run adopts the new behavior," matching this repo's established non-retroactivity property — with
  one named exception: if the cross-tenant-leakage audit ever finds a real leaked row in
  production, that is a data-integrity defect needing its own out-of-band remediation (the
  deletion script below), not new-capability adoption.
- **A stronger anti-spoofing defense for same-tenant package-name collisions** (e.g. a
  registry-style ownership-claim mechanism). Out of scope — see "Entity-identity/collision
  integrity" in the Security review.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls a competent implementer would make without needing sign-off:

- **Storage/read shape for the tenant-wide candidate set is Phase 1's own decision to make, not
  pre-judged here** beyond the steer above to evaluate reusing `listCodeContainers`/
  `listCodeContainerFiles` before adding a new port method.
- **Manifest formats reused unchanged**: `package.json`/`composer.json`/`go.mod`/`pyproject.toml`
  are all declarative and get the same `checkManifestSizeCap`-gated parse this plan's sibling
  manifests already use; only Python's `setup.py` needs its own treatment (executable source, never
  parsed or run — see Phase 3).
- **The new roles/scripts follow `tools/rollback-orphan-tenant-check.ts`'s established shape**
  (per-tenant `SET LOCAL app.tenant_id`-scoped transactions via `withRoleScopedTenantTransaction`,
  `logEvent`/`safeErrorMessage` for structured logging, `parseArgs`-style CLI parsing) rather than
  inventing a new pattern.

## Open questions requiring a decision before execution

1. **(Phase 1)** The exact algorithm for the tenant-wide candidate index (a shared per-tenant
   manifest/exported-symbol-name index; naive pairwise container comparison — expected to be
   rejected as it reintroduces an unbounded-loop class this codebase's own plan review has already
   caught once; or a narrower hybrid) and its stated Big-O bound. Phase 1's deliverable is this
   decision; no later phase may assume an answer before it lands.
2. **(Phase 1) The concrete port-contract change(s) this requires.** Question 1's chosen algorithm
   is not just a `DocumentStore` read-shape choice — it also determines: (a) whether
   `CrossFileResolver.resolve()`'s signature/doc comment must change to accept cross-container
   candidates (today it documents `repoFiles` as scoped to exactly one container), and (b) whether
   `resolution-scheduler.ts`'s `CrossFileEdgeResolver.execute(tenantID, repo, branch)` orchestration
   interface needs widening to carry a tenant-wide index down to where `resolve()` is actually
   invoked (today it has no parameter for this). Phase 1 decides both alongside the algorithm
   itself — "Compatibility & rollout" below must not assert either port is unaffected until Phase 1
   has actually settled this.
3. **The tie-break rule for two containers in one tenant claiming the same package/module name**
   is a consequence of question 1's chosen index structure — left to whoever answers it, not
   pre-judged here.
4. **Whether Workstream E's freshness signal and this plan's cross-container candidate freshness
   are the same signal or independent ones** (see "Out of scope" above) — a real question for
   whoever plans Workstream E next, not resolved by this document.

## Phase 1 — Design decision & complexity bound

**Why first:** every later phase's code shape depends on which algorithm is chosen; building
before deciding risks the exact multi-pass rework this codebase's own plan-review process has
already corrected once for the per-container case.

- A dated spec amendment to `spec-code-ast-analysis.md`'s Non-goals (narrowing "Cross-repository /
  cross-tenant call graphs" — currently lines 101-105 — to keep cross-tenant permanently out of
  scope while bringing in-tenant cross-container into scope) and its Performance/Scale NFR
  sections, naming:
  - The chosen algorithm and its Big-O bound in terms of tenant container count and per-container
    file count, weighed among: (a) a shared per-tenant candidate index built from
    manifest/exported-symbol-name data only (never full file content, to keep the "main-thread
    memory footprint of `repoFiles`" risk this codebase already tracks bounded rather than made
    tenant-wide); (b) naive pairwise container comparison (expected rejected — reintroduces an
    unbounded O(containers²) full comparison); or (c) a hybrid falling through to a lighter shared
    index only for bare/external specifiers.
  - Whether the tenant-wide read is served by composing the already-shipped
    `listCodeContainers(tenantID)` + `listCodeContainerFiles(tenantID, repo, branch)` (filtered to
    manifest basenames), or whether a genuinely new aggregate `DocumentStore` method is justified
    (e.g. to avoid an N+1 read per container) — a real decision, not assumed either way, but the
    existing methods must be evaluated first per architecture rule 6 ("new capability = new module
    /method first — ask if existing capability already covers it").
  - The tie-break rule for two same-tenant containers claiming an identical package/module name
    (open question 3): resolve deterministically or drop, never guess.
  - A real per-tenant container-count sample against this deployment's own corpus, to sanity-check
    the chosen bound against real numbers rather than a hypothetical.
- A precise, implementable port-shape decision (new parameter vs. new sibling port vs. reusing
  existing `DocumentStore` methods), concrete enough for Phase 2 to build directly from without
  re-deciding.
- **Two further port-contract decisions this design forces, named explicitly rather than
  discovered mid-Phase-2 (open question 2):**
  1. `CrossFileResolver.resolve()`'s own signature and doc comment
     (`packages/code-analysis/src/domain/ports.ts:66-84`) currently document `repoFiles` as scoped
     to exactly one container. This phase decides how cross-container candidates actually reach a
     resolver — a new parameter alongside `repoFiles`, folding candidates into a widened
     `repoFiles`-shaped structure, or a new sibling port — and updates the doc comment to state the
     new, narrower invariant precisely (still "never reaches across *tenants*," no longer "never
     reaches across containers"). Whichever shape is chosen, every real implementer (the four Tier
     1 resolvers Phase 2/3 touch, plus the already-shipped `JavaCrossFileResolver`/
     `KotlinCrossFileResolver`, out of this plan's own language scope but still real implementers of
     the same port) must be updated in the same phase that ships the signature change — named here
     so "Compatibility & rollout" doesn't have to guess.
  2. `resolution-scheduler.ts`'s `CrossFileEdgeResolver.execute(tenantID, repo, branch):
     Promise<unknown>` has no parameter for a tenant-wide index. If the chosen algorithm builds that
     index once per tenant (the likely shape for option (a)/(c) above), this interface needs a
     matching widening — decided here, built in Phase 2. **This must be a new injected
     port/dependency (mirroring how `containerDiscovery.listCodeContainers()` is already injected
     into `resolution-scheduler.ts` today), never index-building logic embedded directly in the
     scheduler** — `resolution-scheduler.ts`'s own header comment states it "Contains NO resolution
     business logic of its own," and this plan's design must not silently violate that boundary
     while adding a new step to the same file.
- **A timeout guard for the new tenant-wide read/index-build step**, decided here and built in
  Phase 2: `resolution-scheduler.ts`'s per-tenant tick loop runs tenants strictly sequentially
  (unlike per-container work, which already has `containerTimeoutMs`/`Promise.race` protection). A
  tenant-wide manifest read across every container is real I/O, not simple discovery — without an
  equivalent timeout, one tenant with an unusually large or slow container set could stall every
  subsequent tenant in that tick, not just degrade its own resolution. This phase names the bound
  (e.g. a new `tenantIndexBuildTimeoutMs`, same shape as `containerTimeoutMs`); Phase 2 wires it and
  adds the matching failure-isolation hook (see Phase 2).

**Tests:** N/A — documentation/design only.

**Observability & rollback:** N/A — no runtime behavior changes in this phase.

**Acceptance:** The spec amendment names one concrete algorithm with a stated Big-O bound, a
precise port-shape decision for the tenant-wide read, an explicit decision on whether/how
`CrossFileResolver.resolve()` and `CrossFileEdgeResolver.execute()` change, and a named timeout
bound for the new step — reviewed and merged before Phase 2 starts.

## Phase 2 — Cross-container resolution for TypeScript/JavaScript, plus the cross-tenant-leakage audit toolchain

**Why next:** proves Phase 1's algorithm, the widened orchestration, and the new tenant-wide read
together, in isolation, on one language before Phase 3 repeats the pattern for three more
real module-resolution systems. This is also the first phase capable of producing a real
cross-container edge, and therefore the first phase capable of producing a real cross-tenant leak
row — so the audit/remediation toolchain the Security review mandates as a precondition for
shipping cross-container resolution at all must land in this phase, not a later one.

### Cross-container resolution

- Widen `resolve-cross-file-edges.ts`'s orchestration per Phase 1's decided shape: a tenant-scoped
  read supplying cross-container candidates, tenant_id-parameterized + RLS'd exactly like
  `listCodeContainerFiles`/`listCodeContainers`.
- `TypeScriptCrossFileResolver`'s bare-specifier handling extended to match a specifier against
  another in-tenant container's `package.json` `"name"` field (reusing `findContainerManifest`'s
  lookup pattern) before falling back to "external, drop" exactly as today.
- **Manifest size cap:** a candidate container's `package.json` content is passed through
  `checkManifestSizeCap` (imported from `@knowhow/code-analysis`) before ever being handed to
  `JSON.parse`. An oversized manifest (`withinCap: false`) is skipped for name-matching purposes
  (never parsed) and logs a `manifest-size-exceeded` event, field-excluded (structural fields
  only, never manifest content). No XXE/ReDoS-class guard applies — `JSON.parse` has no
  DTD/external-entity concept and no backtracking-regex extraction step.
- **Same-tenant package-name tie-break** factored into its own pure, injectable function (e.g.
  `resolveContainerNameCollision(candidates: {containerId: string; repo: string; branch: string}[]):
  {containerId: string} | null`, shaped by whatever Phase 1 decides), called whenever more than one
  in-tenant container's manifest claims the same package name — unit-testable in isolation rather
  than only reachable through an integration fixture. Every invocation with more than one candidate
  logs a `cross-container-name-collision` event (`tenantId`, the colliding name, every candidate
  `containerId`/`repo`/`branch`, and the resolved outcome) — a same-tenant package-name collision is
  a potential deliberate-spoofing vector (see Security review), so it must leave a concrete,
  searchable trail rather than only being inferable from the resulting edge (or its absence).
- `resolution-scheduler.ts` gains the new per-tenant step Phase 1 decided, preserving its existing
  failure-isolation shape (`onTenantDiscoveryError`/`onContainerError`/`onContainerTimeout`/
  `onContainerSuccess`) for the new step too — a failure building the tenant-wide index degrades to
  intra-container-only resolution for that tick, never aborts the whole tick. **A new
  `onTenantIndexBuildError`/`onTenantIndexBuildTimeout` pair** (same shape as the existing
  `onContainerError`/`onContainerTimeout` hooks) models this step's own two distinct failure modes
  rather than folding both into an existing hook that doesn't actually describe them. **The step is
  wrapped in the `tenantIndexBuildTimeoutMs` bound Phase 1 names** (`Promise.race`, same mechanism
  `containerTimeoutMs` already uses) — because the tick loop iterates tenants strictly sequentially,
  a tenant with an unusually large or slow container set would otherwise stall every subsequent
  tenant's resolution for that tick, not just its own; a timeout here degrades that one tenant to
  intra-container-only resolution and lets the tick continue to the next tenant, exactly like an
  `onContainerTimeout` firing today lets the loop continue to the next container.

### Cross-tenant-leakage audit toolchain

- **`knowhow/tools/detect-cross-tenant-links.ts`** — a standalone, read-only, per-tenant anti-join
  audit script. A single query comparing `tenant_id` values across tenants in one shot is not
  achievable by a non-`BYPASSRLS` role under this codebase's RLS discipline (every relevant table
  carries `FORCE ROW LEVEL SECURITY`); instead the script enumerates tenants by calling `tenancy/`'s
  own existing `TenantLister` port (`packages/tenancy/src/domain/tenant-lister.ts`) — a widened
  `listCreatedBefore` call with a permissive cutoff, or a trivial new sibling `listAll()` if that
  reads more clearly — rather than hand-rolling a second, ad hoc `SELECT ... FROM tenancy.tenant`
  inside the audit script itself (see "Corrections" above for why this is the right boundary to
  respect even though it isn't a rule-11 exception concern the way `entities`/`links` are). Then,
  per tenant inside its own `SET LOCAL app.tenant_id`-scoped transaction (via
  `withRoleScopedTenantTransaction`, imported unmodified from `tools/migrate-oidc-to-tier1-sso.ts`),
  the script runs an anti-join: select that tenant's own `links` rows, `LEFT JOIN` each row's
  `from_entity_id`/`to_entity_id` against `entities`, and flag any row whose join comes back empty
  despite a non-null referenced ID. Under RLS, a `links` row belonging to this tenant but pointing
  at an entity owned by a *different* tenant produces exactly that shape — the entity exists, but
  this session's RLS scoping makes it invisible — so the anti-join detects the leak without ever
  comparing two tenants' `tenant_id` values, needing `BYPASSRLS`, or seeing the other tenant's
  actual data. Mirrors `tools/rollback-orphan-tenant-check.ts`'s own established shape for
  detecting an RLS-invisible-but-real condition per tenant. **The audit role is granted `SELECT` on
  `entities`/`links`, plus `SELECT` on `tenancy.tenant`** — `PgTenantLister` does no role-switching
  of its own, so the connecting role still needs this grant to execute `TenantLister`'s query at
  all, the same real requirement `tools/get-code-language-telemetry.ts`'s own dedicated role already
  satisfies for the identical reason (its own comment: "a role with `SELECT` on `documents` alone
  would fail on the very first step of every run"). Routing the call through `TenantLister` avoids a
  second, independently-written raw-SQL enumeration query; it does not and cannot remove the
  underlying Postgres privilege requirement.
- **Companion deletion script `knowhow/tools/delete-cross-tenant-links.ts`**, explicitly invoked
  per use, never scheduled: dry-run by default, `--confirm`-gated, using a *separate* dedicated
  role granted `DELETE` on `links` plus column-level `SELECT (id)` on `links` — the minimum Postgres
  requires to target rows in a `DELETE ... WHERE id = ANY($1)`, still far short of the audit role's
  full-row read — plus `INSERT` (not `SELECT`) on a new backup table (below). It never issues a
  full-row `SELECT` against `links`; it operates entirely from a `--input <path>` findings file the
  audit script already produced (the audit role's own connection, at audit time, is what reads and
  records full row content — the deletion role's own `SELECT (id)` grant exists only to satisfy
  Postgres's `DELETE` privilege check, never to independently discover which rows to delete). The
  backup write is a precondition for the delete, not a best-effort side effect: a failed backup
  write aborts that tenant's deletion pass entirely and logs `cross_tenant_link_backup_write_failed`.
  **Optional but cheap hardening:** the audit script records a checksum of each findings file's
  content alongside the file itself; the deletion script verifies it before acting, so a stale or
  hand-edited `--input` file from an older run is rejected rather than silently acted on.
- **New migration: `cross_tenant_link_backup`** (owned by `indexing/` per architecture rule 11,
  RLS'd identically to `entities`/`links`): `tenant_id`, the flagged row's original table/columns as
  JSONB, `backed_up_at`. This is the deletion script's preferred backup target (a flat, owner-only
  `0600` JSON file under `${CROSS_TENANT_FINDINGS_DIR}` is the fallback only when the table path
  isn't taken).
- **Two new dedicated Postgres roles**, provisioned via `infra/ansible` the same way `identity/`'s
  `identity_resolution` role is (grant template + a post-deploy `ansible.builtin.assert` check): a
  read-only audit role (`SELECT` on `entities`/`links`, **plus `SELECT` on `tenancy.tenant`** — the
  real prerequisite `TenantLister`'s own enumeration call needs, mirroring `tools/get-code-language-
  telemetry.ts`'s identical dedicated-role grant for the same reason; using the `TenantLister` port
  rather than ad hoc SQL changes *how* the query is written, not *whether* the connecting role needs
  this grant) and a delete-only role (`DELETE` on `links` plus column-level `SELECT (id)` on
  `links`, `INSERT` on `cross_tenant_link_backup`, no broader `SELECT`). Both non-superuser,
  non-`BYPASSRLS`. The post-deploy assert confirms the audit role has full-row `SELECT` on
  `entities`/`links`/`tenancy.tenant` but never `DELETE`/`INSERT`, and the deletion role has
  `DELETE`/`SELECT (id)` on `links` (never a full-row/other-column `SELECT`, and no grant on
  `tenancy.tenant` at all — it never enumerates tenants) plus `INSERT` on `cross_tenant_link_backup`
  only.
- **Recurring cadence via OS-level cron/systemd timer, never the composition root.** Mirrors
  `infra/ansible/roles/backup/`'s nightly `pg_dump` cron exactly — a standalone script invoked by
  an OS-level scheduler, never registered inside `apps/server`'s own composition root (this is what
  makes it a rule-11 exception rather than `indexing/`'s own job). **The new role/cron must be wired
  to `hosts: dogfood` in `infra/ansible/playbook.yml`, not copied from `roles/backup`'s own current
  scoping.** `roles/backup` (and `roles/alerting`) are wired only to the `managed` group, which
  `inventory.yml` lists with zero hosts (`hosts: {}`) — the managed environment was fully dropped
  per `docs/ops/hosting.md`'s 2026-09-10 update, and neither role has ever actually run against a
  live host. Reusing `roles/backup`'s *shape* (credential templating, wrapper script, healthcheck
  ping) is correct; reusing its *host-group scoping* would ship this phase's own highest-severity-
  risk mitigation as dead code on the only environment that exists today. Credentials are sourced
  the same way `roles/backup` already solves this for its own nightly job: a new
  `cross-tenant-audit.env.j2` template (`no_log: true`, mode `0600`, owned by `knowhow_service_user`)
  holding the two roles' connection details, sourced by a thin wrapper shell script before invoking
  either script — the credential never appears in the crontab line or in `ps` output.
- **Induced-failure drill required as part of this phase's Acceptance, not assumed from an
  unproven precedent.** `roles/alerting/README.md`'s "Induced-failure drill" and `roles/backup/
  README.md`'s "Restore drill" both treat "prove the mechanism actually fires end-to-end" as a hard
  bar — and neither role has actually been exercised against a live host yet (see above), so they
  are not battle-tested patterns to lean on as-is. Before this phase's Acceptance is met for a
  production rollout, an operator must run one real drill against the dogfood host: point
  `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` at a real (test) monitoring endpoint, disable the cron
  entry (or otherwise force a run to fail to fire), and confirm the endpoint's own missed-check-in
  alert actually pages/notifies — not merely that the ping call succeeds when the script runs
  normally.
- **Dead-man's-switch liveness check.** The heartbeat logging below proves the script did the right
  thing on runs where it fires at all — it says nothing about a run that never fires (a
  missing/misconfigured crontab entry, a failed systemd-timer unit, a down host). `main()` computes
  a three-way outcome via a pure, unit-tested `classifyAuditRunOutcome(flaggedTenantCount: number,
  tenantFailureCount: number): 0 | 1 | 2` — `0` clean, `1` real leaks flagged but every tenant's own
  read succeeded (the check itself is healthy), `2` one or more tenant reads failed (untrustworthy
  run, never reported as merely "found leaks" even if leaks were also flagged). `process.exitCode`
  is set to this value; the wrapper pings a `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` (same
  `curl -fsS -m 10 --retry 3 --retry-delay 5` mechanism `backup.sh.j2` already uses) on exit `0` or
  `1`, never `2` — so a genuinely down/misconfigured check is caught by the external monitor's
  missed-check-in alert instead of being indistinguishable from a healthy sweep. An unconfigured
  ping URL is not an error (same "monitoring not wired up, proceed anyway" posture `backup.sh.j2`
  uses) and is an acceptable default for dogfood *before* real cross-container edges exist to leak.
- **Named dependency on the dogfood Ansible rollout — not silently assumed done.** Per
  `docs/ops/hosting.md`'s own "Rollout order," `infra/ansible/roles/{docker,knowhow,ingress}` are
  code-complete but `ansible-playbook` has never been run against the dogfood host, and
  `roles/backup` (the pattern this phase's credential-sourcing reuses) is still scoped to
  `hosts: managed` only. This phase's scripts, tests, migration, and roles can be built and merged
  regardless — nothing about their design depends on Ansible — but the automated nightly cron
  guarantee does not exist in production until that rollout lands. Until then, an operator must run
  `detect-cross-tenant-links.ts` manually, sourcing credentials the same non-interactive way the
  eventual cron job would.
- **Update `docs/rules/architecture.md`'s existing "Rule 11, standalone recurring read-only audit
  scripts" category** (already committed) to cite this plan's Phase 2 instead of
  `plan-extend-graph.md`'s Phase 15, and add `delete-cross-tenant-links.ts` to the existing
  one-time-script exception category using that section's own citation convention.

**Tests:**

*Unit (majority):* widened `TypeScriptCrossFileResolver` bare-specifier match (a specifier
matching another container's `package.json` name resolves; no match still drops as external,
unchanged); an oversized `package.json` candidate is skipped without reaching `JSON.parse`, logs
`manifest-size-exceeded`, **and asserts the logged payload excludes manifest content** (field-
exclusion test, same standard Phase 3's `setup.py` events get — applied here too, not only there);
`resolveContainerNameCollision` tested directly — a two-candidate fixture matches Phase 1's
tie-break rule exactly, a single-candidate fixture returns that candidate, a three-or-more-candidate
fixture proves the rule generalizes; `resolve-cross-file-edges.ts` orchestration with every port
faked — a tenant-wide index-build failure degrades to intra-container-only resolution rather than
aborting the run, and the constructed index carries no full file-content field for any candidate
even when a fake `DocumentStore` attaches one (proving the orchestration itself enforces the
exclusion). **`resolution-scheduler.test.ts` gains its own coverage for the new step (new — not
covered by `resolve-cross-file-edges.test.ts`'s faked-orchestration test above, which only proves
the orchestration layer degrades gracefully, not that the scheduler's own tick loop wires the new
failure-isolation hooks correctly):** a fake tenant-index-build step that throws invokes
`onTenantIndexBuildError` and the tick continues to the next tenant; a fake step that hangs past
`tenantIndexBuildTimeoutMs` invokes `onTenantIndexBuildTimeout` (fake clock, rule 6) and the tick
continues, mirroring the existing `onContainerTimeout` test's shape exactly. For the audit
toolchain: `detect-cross-tenant-links.ts`'s anti-join decision logic as a pure, injectable function,
tested on a planted-leak fixture (flagged) and an all-consistent fixture (zero false positives); its
started/clean-run/per-tenant-failure heartbeat logging; `classifyAuditRunOutcome`'s four quadrants
(zero flags/zero failures → `0`; flags/no failures → `1`; no flags/failures → `2`; flags AND
failures → `2`); a findings-file permission test (`fs.statSync(path).mode & 0o777 === 0o600`); the
deletion script's dry-run/`--confirm` gating (dry run deletes nothing and makes zero mutation calls;
`--confirm` deletes exactly the flagged rows; a failed backup-write dependency blocks the delete and
logs `cross_tenant_link_backup_write_failed`); the deletion script's own backup-file permission
test; a checksum-mismatch test for the optional findings-file integrity check (a tampered/stale
`--input` file is rejected before any mutation).

*Integration (real Postgres, rule 7):* two fixture containers in the **same** tenant, one importing
a bare specifier matching the other's `package.json` name, asserting the resolved edge lands via
the existing `upsertEntities` path; a **third** container in a **different** tenant with an
identically-named package, asserting no cross-tenant edge is ever created (the single most severe
failure mode this workstream introduces); a **fourth**, same-tenant collision fixture (two
containers in the same tenant declaring the identical package name), asserting the match behaves
per Phase 1's tie-break rule and never silently picks a winner as if the ambiguity didn't exist.
For the audit toolchain: seed one genuine cross-tenant `links` row via a privileged connection and
confirm the tenant-scoped, non-`BYPASSRLS` audit role's anti-join flags it; run the real audit
script to produce a real findings file, then run the deletion script's dry-run (no mutation) and
`--confirm` (row deleted, backup written first, sourced from the findings file rather than a live
re-query, no other tenant's rows touched) against that real `--input` path; a named two-tenant test
proving RLS isolation on `cross_tenant_link_backup` itself (tenant A's session reads only its own
backup rows, never tenant B's). **Role-scope rejection tests, mirroring `tools/migrate-oidc-to-
tier1-sso.integration.test.ts`'s own established pattern for exactly this risk class (new — the
Ansible post-deploy `assert` above checks grants exist; this proves the constraint actually bites at
the database level, not just that the grant statement ran):** connecting as the delete-only role and
attempting a full-row `SELECT` against `links` is rejected by Postgres; connecting as the audit role
and attempting a `DELETE` against `links` is rejected by Postgres.

*E2E (fewest):* one — index two fixture containers, run the resolution job, assert
`knowhow_related` surfaces the cross-container `calls` edge. No E2E for the audit/deletion scripts
— explicitly-invoked operator tooling, not a public entry point (rule-testing rule 8).

**Observability & rollback:** per-tenant cross-container resolution run outcomes (containers
considered, edges resolved vs. dropped-as-external, index-build failures) logged per tick, same
structured-log convention as the per-container job. **Tenant-wide index-build failure and timeout
each get their own distinctly named, greppable event** (`cross-container-index-build-failed`,
`cross-container-index-build-timeout`) rather than being folded into a routine per-tick count field
— matching the "every named failure mode gets its own event" convention this plan otherwise
follows. New events: `manifest-size-exceeded`, `cross-container-name-collision`,
`cross_tenant_leak_check_started`/`_clean`/`_tenant_failed` (snake_case, matching
`rollback-orphan-tenant-check.ts`'s own established event-naming convention for this script family
— deliberately, not an inconsistency with this plan's other, kebab-case resolver events), `cross-
tenant-leak-detected` (error severity — this deployment has no live alerting/paging infrastructure
of its own today for dogfood, per `docs/ops/hosting.md`; this event is the concrete signal a manual
review process reacts to until that changes, not a claim that automated alerting already exists),
`cross_tenant_link_backup_write_failed`. Rollback: the new per-tenant cross-container step is
registered independently at the composition root — removing its registration reverts exactly to
today's per-container-only behavior. The audit script's rollback is separate: removing the
cron/systemd-timer entry stops future runs; it reads only, so there is no data to roll back either
way. **Restore path for a mistaken deletion:** the deletion script's own backup (the
`cross_tenant_link_backup` table, or its file fallback) holds the full pre-delete row content: an
operator restores a wrongly-deleted row by hand-authoring a matching `INSERT` into `links` from that
backed-up JSONB (no automated restore tool is built — a manual, documented step is proportionate
for an action that itself requires an explicit `--confirm` and a preceding backup write).

**Acceptance:** a TypeScript file in container A that calls a function exported from container B
(same tenant, matching `package.json` name) surfaces as a `calls`-related entity via
`knowhow_related` once the resolution job next runs; a same-named package in a different tenant
never produces a cross-tenant edge (directly tested); two same-tenant containers claiming an
identical package name resolve per Phase 1's tie-break rule without ever silently guessing
(directly tested). **This phase is not done until the audit tooling exists and is proven, not
merely planned:** `detect-cross-tenant-links.ts` and its deletion-script companion are merged with
passing tests, the two new DB roles are provisioned and deploy-time-verified via `infra/ansible`,
and `architecture.md`'s "Documented exceptions" list names both scripts. **A production rollout
additionally requires** the dogfood Ansible rollout having actually landed with the new role/cron
wired to `hosts: dogfood` (deploy-time-verified roles + a running cron), a configured
`CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL`, **and a completed induced-failure drill proving the
healthcheck's missed-check-in alert actually fires** — until all four hold, cross-container
resolution's code may be merged, but must not be enabled in a production deployment, since its sole
detection/remediation mechanism would not yet be proven live.

## Phase 3 — Extend cross-container resolution to PHP, Go, Python

**Why next:** Phase 2 proves the pattern once; this phase repeats it for the other three Tier 1
languages' manifest conventions, reusing Phase 2's orchestration/scheduler changes unchanged.

- `PhpCrossFileResolver`'s bare/external-specifier path extended to match against another
  in-tenant container's `composer.json` `"name"` field, gated by the same `checkManifestSizeCap`
  helper before `JSON.parse`; an oversized candidate logs `manifest-size-exceeded`. No XXE/ReDoS
  guard applies (plain JSON).
- `GoCrossFileResolver`'s external-import path extended to match against another in-tenant
  container's `go.mod` module path, gated by the same size-cap helper before its existing
  text-based `module` directive extraction (a single fixed-anchor text match, not a general
  backtracking-prone pattern).
- `PythonCrossFileResolver`'s external-import path extended to match against another in-tenant
  container's package name via two distinct manifest formats:
  - **`pyproject.toml`** — declarative TOML, no code-execution surface, parsed with a standard TOML
    library after the same size-cap gate.
  - **`setup.py`** — executable Python source, a genuine RCE surface if handled naively. This plan
    never reads a container's `setup.py` via `import`, `exec`, `eval`, `vm`, or any subprocess
    invocation. The package name is extracted via bounded text/regex matching only (the literal
    `setup(name=...)` call-argument shape as plain text, never parsed or run as Python), with three
    guards: (1) a byte-length manifest size cap before extraction (`checkManifestSizeCap`, logging
    `manifest-size-exceeded` on an oversized file); (2) the extraction pattern itself written to be
    non-backtracking-safe (bounded/possessive quantifiers, no nested unbounded repetition), proven
    by a pathological-input wall-clock-ratio test; and (3) **widen `CodeAnalysisWorkerRunner`'s
    message protocol to add an `extract-manifest` operation** (`manifestKind: "setup.py"`), guarded
    by the same main-thread wall-clock watchdog the runner already uses to bound
    `CodeParser.parseFile`, logging `manifest-extraction-watchdog-timeout` on a hang. **This third
    guard does not exist yet** (see "Corrections" above) — this phase builds it as a small, scoped
    widening of the existing spawn/watchdog/terminate mechanism, reused as-is by any future manifest
    format needing the same defense-in-depth, not a second, regex-only protocol.
- No orchestration change needed beyond Phase 2's — `CrossFileResolver.supports` dispatch already
  picks these up.

**Tests:** unit per language mirroring Phase 2's TS test shape, plus a size-cap skip test per
manifest format. `setup.py`-specific: a fixture-driven happy-path test proves the regex extracts
the correct name from realistic `setup(name=...)` shapes (keyword-only, positional, multi-line); a
**negative test proving a malicious `setup.py`'s code never runs** — a fixture whose body would, if
executed, produce a detectable side effect is fed to the extractor, and the test asserts (a) the
extractor never invokes `node:child_process`'s `exec`/`execSync`/`spawn`/`fork`, `node:vm`, `eval`/
`Function`, or dynamic `import()`/`require()` of the fixture's content (verified by stubbing those
primitives and asserting zero calls), and (b) the fixture's own side effect never occurs; a
companion well-formed fixture proves the mitigation doesn't reject valid files; a pathological-input
test at the size cap's boundary proves bounded, near-linear extraction time; a test feeding the
widened worker protocol a handler that never responds proves the main-thread watchdog terminates it
and logs `manifest-extraction-watchdog-timeout`; a field-exclusion test proves neither new log event
ever includes manifest content. One small real fixture-container-pair integration test per
language through the real orchestration. No additional e2e per language (rule-testing's pyramid
rule) — Phase 2's single e2e already proves the pipeline shape end-to-end.

**Observability & rollback:** unchanged from Phase 2 — same job, same logging shape, now covering
four languages, plus this phase's own `manifest-extraction-watchdog-timeout` event. Rollback
identical to Phase 2.

**Acceptance:** proven individually for PHP, Go, and Python — a calling function in each language,
in one container, surfaces its cross-container callee via `knowhow_related` once the resolution job
runs for a small real fixture container pair in that language, same tenant. **This phase inherits
Phase 2's production gate unchanged — restated here so a reader scanning only this phase doesn't
conclude PHP/Go/Python matching is production-ready on its own merits:** the shared audit/deletion
toolchain, `hosts: dogfood` Ansible wiring, configured healthcheck URL, and completed induced-
failure drill are the single gate for cross-container resolution across all four languages, not a
per-language one — this phase does not re-earn or re-check it independently.

## Phase 4 — Doc closure + resolution-rate observability

**Why next:** closes the loop opened by Phase 1's spec amendment — once the feature is real, the
spec's language and the roadmap's Gap #3 entry need to say so, verified against what actually
shipped.

- `spec-code-ast-analysis.md`'s Non-goals updated to explicitly separate the now-closed in-tenant
  cross-container case from the still-permanent cross-tenant non-goal.
- `docs/roadmap.md`'s Gap #3 row updated to reflect the shipped target state.
- A per-tenant "cross-container resolution rate" counter: a plain, pure, injectable function
  (`crossContainerResolutionRate(runs: {crossContainerEdgesResolved: number;
  crossContainerEdgesDropped: number}[]): number`) over the per-tick counts Phases 2/3 already log.
  `resolution-scheduler.ts` maintains a small in-memory, per-tenant trailing window of the last `N`
  ticks (`N = 24`, a plain constant — nothing about this purely observational metric justifies a
  runtime config knob), appends each tick's counts, and logs the result as a
  `cross-container-resolution-rate` event (`tenantId`, `rate`, `windowSize`) once per tick. A
  process restart resets the window to empty — an accepted, stated limitation, since this is pure
  observability with no fallback behavior depending on it. No new admin UI, per the spec's existing
  non-goal.

**Tests:** N/A for the doc changes. Unit (required): the rate function tested against fixture run
sequences (a mix of resolved/dropped counts; an all-zero fixture returns `0`, not `NaN`; a
single-run fixture matches hand-computed expectations). A second unit test covers the trailing-
window maintenance itself: with a small fixture `windowSize`, after more ticks than the window run,
only the most recent `windowSize` entries are retained (proven by asserting the rate function is
subsequently called with a window of exactly that size, not a growing one); a companion test covers
a tenant's first-ever tick (empty window) and the process-restart-resets-to-empty case.

**Observability & rollback:** the new `cross-container-resolution-rate` event, logged once per
`resolution-scheduler` tick. Rollback: removing the in-memory windowing/logging call is a plain code
revert with no data consequence (the rate is derived, never persisted).

**Acceptance:** `spec-code-ast-analysis.md` and `docs/roadmap.md` both read consistently with what
Phases 1–3 actually shipped, backed by a stated, tested resolution-rate number rather than an
unverified "it works now" claim.

## Security review

One pass across every new input/endpoint/permission/trust-boundary this plan introduces.

- **Cross-tenant leakage is this plan's single highest-severity risk.** Widening a per-container
  query into a tenant-wide one is exactly the kind of change that has caused RLS gaps elsewhere in
  this codebase's history. Every new read this plan adds must be tenant_id-parameterized + RLS'd
  exactly like `listCodeContainerFiles`/`listCodeContainers` (architecture rules 9/11), and Phase
  2's integration tests must include an explicit two-tenant, same-package-name test proving no
  cross-tenant edge is ever created. Tests reducing this risk to near-zero is not the same as zero,
  which is why this plan commits to the standalone `detect-cross-tenant-links.ts`/
  `delete-cross-tenant-links.ts` toolchain (Phase 2) as a remediation path, not just prevention —
  more machinery than the roadmap's own Workstream D text literally asks for, justified because
  this bullet names cross-tenant leakage as this plan's single highest-severity risk, not a broader
  pattern of scope padding.
- **Resource exhaustion.** The tenant-wide candidate-gathering step (Phase 1's design) must keep
  the "main-thread memory footprint of `repoFiles`" risk this codebase already tracks bounded
  rather than letting it become tenant-wide — Phase 1 must pick an algorithm built from
  manifest/exported-symbol-only data, never full per-container content concatenated tenant-wide.
- **Entity-identity/collision integrity.** Phase 2's cross-container matching must resolve
  deterministically or drop, never guess, when two containers in one tenant claim the same
  package/module name (open question 3) — an incorrect guess would silently create a wrong edge.
  This same deterministic-or-drop rule is the only defense against a container deliberately
  spoofing another container's manifest name to hijack resolution edges, and is deliberately not
  distinguished from an accidental collision — `resolve()` has no way to know intent from manifest
  content alone, and inferring it would mean guessing, which the tie-break rule already forbids.
  Because this matching is scoped to containers within one tenant only, the blast radius of a
  deliberate spoof is bounded to data the spoofing container's own tenant already controls
  end-to-end — a same-tenant integrity question, not a cross-tenant leak. A stronger defense
  (verifying actual package-name ownership/provenance) would require a package-ownership model this
  plan doesn't build and that the roadmap names no requirement for; out of scope.
- **`setup.py` RCE surface (Phase 3).** Covered in full above: never executed, only bounded-regex
  text extraction, with size-cap, non-backtracking-pattern, and worker-thread-watchdog guards, each
  independently tested including a negative test proving the malicious-payload fixture's side
  effect never occurs.
- **No new *externally-facing* secrets/credentials/network calls, with two named internal
  exceptions.** `code-analysis/`'s zero-I/O leaf property is unchanged. Phase 2 introduces two new
  dedicated Postgres roles with their own connection credentials (`cross-tenant-audit.env.j2`) plus
  one genuinely external outbound call: the dead-man's-switch healthcheck ping to an
  operator-configured monitoring endpoint on a successful/clean run — modeled directly on
  `infra/ansible/roles/backup/`'s existing `pg_dump` healthcheck ping, not a new pattern. Both are
  internal operational credentials, never a secret exposed to or reachable by an indexed tenant's
  own content, and the ping carries no row/entity content.
- **Scheduler fairness — flagged, not fixed, unchanged in kind by this plan.** The existing
  RAPTOR/community-detection/cross-file-resolution scheduling precedent this plan's new job mirrors
  has no per-tenant concurrency/fairness mechanism — a slow/adversarial container can delay other
  tenants' passes. Out of scope to fix here; it would need fixing once, for every job using this
  pattern, not specially for this plan's new job.

## Compatibility & rollout

- **The `DocumentStore` side of Phase 1's tenant-wide-read decision is purely additive** (either a
  composition of already-shipped `listCodeContainers`/`listCodeContainerFiles`, or a new,
  non-breaking method) — no existing caller is affected either way. **`CrossFileResolver.resolve()`
  and `CrossFileEdgeResolver.execute()` are a different, real story — not asserted as unaffected
  here, since Phase 1 has not yet decided their shape (open question 2).** If Phase 1 lands on
  widening `resolve()`'s own signature (rather than composing existing `DocumentStore` reads alone),
  that is a breaking change to a port with multiple real implementers today (the four Tier 1
  resolvers this plan touches, plus the already-shipped `JavaCrossFileResolver`/
  `KotlinCrossFileResolver`, which are real implementers of the same interface even though this plan
  doesn't otherwise touch Workstream C). Per this plan's own "pre-ship contract correction, not a
  live breaking change" reasoning (the same reasoning `plan-extend-graph.md`'s own Phase 9/18 used
  for this identical port): this has no caller outside this monorepo's own composition root and its
  resolvers' test suites, so Phase 1's decision + Phase 2's implementation update every real
  implementer and the one real orchestration call site in the same phase, atomically — there is
  nothing to migrate in stages. The same logic applies to `CrossFileEdgeResolver.execute()` if it
  needs widening. Whichever shape Phase 1 picks, it must be recorded as a dated port-contract
  amendment (matching `spec-code-ast-analysis.md`'s existing "Ports" amendment convention), not left
  implicit.
- **No `entities`/`links` schema migration required.** Cross-container edges are ordinary `links`
  rows through the existing, unmodified `upsertEntities` path. The only new table is
  `cross_tenant_link_backup` (Phase 2), purely additive.
- **No global kill switch — the new `tenantIndexBuildTimeoutMs` guard is this plan's own
  operational mitigation short of one.** Every new capability here is additive (new table, new
  optional/composed reads, new composition-root registrations) with no existing behavior rewritten
  in place — removing a registration and redeploying reverts exactly to prior behavior, without
  needing an in-flight toggle to protect already-live data. A tenant/container sees new behavior
  only on its next natural resolution run, never a backfill or instant rewrite. Should the new
  tenant-wide step misbehave for a specific tenant in production, `onTenantIndexBuildError`/
  `onTenantIndexBuildTimeout` (Phase 1/2) already degrade that one tenant to intra-container-only
  resolution without an operator needing to touch a flag or redeploy — a narrower, per-tenant
  version of the protection a kill switch would otherwise provide. **One named exception to "no
  backfill":** the cross-tenant-leakage audit/remediation toolchain (Phase 2) exists specifically to
  remediate a real data-integrity defect if one is ever found, independent of normal rollout — the
  sole exception to this plan's own "no backfill/no cleanup" default.
- **Dependency-failure containment mirrors every existing enrichment layer's contract:** a
  parser/resolver failure degrades per-file, per-language, or per-container (edges stay at
  last-computed state, cursor untouched) — never a whole-tenant or whole-system failure. **This
  plan's own new tenant-wide step is no exception:** Phase 1/2's `tenantIndexBuildTimeoutMs` bound
  and `onTenantIndexBuildError`/`onTenantIndexBuildTimeout` hooks ensure one tenant's slow or failing
  tenant-wide read degrades only that tenant's tick, never stalling or failing every other tenant in
  the same sequential tick loop.

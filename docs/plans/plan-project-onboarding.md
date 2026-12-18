# Plan: Project onboarding — add a project in the admin UI, choose its connectors and indexing

**Status (2026-12-18): Phases 0-7D built; Phase 8 (credentialed Confluence/Slack/GitHub sources) deliberately not started. Gates: tsc -b, 8550 unit tests, dependency-cruiser and 27 DB-free laws pass; DB-backed integration, e2e and laws (including the `m28` e2e) are written but were not run in the final review because no dedicated test Postgres was configured. D20 one-app-per-organisation and the real-GitHub path remain unverified.** Sequences "Piece 2" of the
2026-11-24 design conversation: an admin-UI flow where a tenant admin adds a **named project**
that owns one or more connector sources (e.g. `chaptered` = a git repo + a Confluence space + a
Slack channel) plus a shared **indexing policy** (does content go to an LLM, and which enrichment
layers run), each source optionally overriding the policy. Built against `docs/rules/architecture.md`
(rules 1–14, "Designing for extraction"), `docs/rules/rule-testing.md` (mandatory pyramid, rule 10
test-DB isolation), `docs/specs/spec-webhook-connector.md`'s "Container config — DB-backed,
management-plane-managed" (the precedent this plan generalizes), `docs/specs/spec-connectors.md`
"Configuration", and `docs/specs/spec-connector-health.md` / `docs/adr/0005` for the admin UI.

**There is no PRD.** The `prd-create` interview was paused after two answers (project = named group
of connector sources, decided; code-repo acquisition, unanswered at the time). On 2026-12-16 the owner
asked for remote GitHub repos to be included, with a key vault to follow later (Phases 7A-7D). This plan therefore sequences
**chat context**, and its Appendix A lists every PRD-level decision it assumes, tagged *decided* vs
*assumption pending validation*. Phase 0 exists to turn Appendix A into a ratified spec
(`docs/specs/spec-projects.md`) and an ADR before any code lands — a plan decides nothing, so
anything Appendix A marks "assumption" is a gate, not a license.

**Plan-format convention:** no `docs/plans/` directory or plans README exists in this repo (the
directory was created by this plan; earlier plans were deleted on completion, per
`documentation_index.md`'s note). The shape mimics `platform/docs/plans/plan-knowhow-phase-4.md`:
Scope → Assumptions → numbered Phases (Why first / deliverables / Tests / Observability & rollback /
Acceptance) → Security review → Compatibility & rollout.

**Prerequisite — Piece 1 (built; its plan is removed, see `spec-indexing.md` "Container indexing policy"; this
plan does not re-plan it):** a per-container indexing policy keyed `(tenant, source, container_key)`
with a resolver, covering every LLM path (Layer 1 `enrichChunk`, Layers 2/4, RAPTOR, communities,
`ConflictJudge`), failing closed, plus tenant default and admin editing. Effective policy =
**container override > project policy > tenant default > source default.** Piece 2 adds only the
*project* tier. Phase 0 verifies that contract against the landed Piece 1 plan; Phases 1–3 do not
depend on it, Phase 4 does.

## Scope

**In scope**
- A new **`projects/` module** (project aggregate, source membership, project-level policy, source-type
  registry) with RLS-scoped Postgres storage, per architecture rule 6 (decision recorded in ADR 0010,
  Phase 0).
- A **dynamic instance-config seam** in `connectors/runtime` so connector instances/containers can
  come from the DB at runtime, not only from `CONNECTORS_*_INSTANCES` env JSON at boot — runtime
  reload without a restart.
- **v1 source type: `code`**, from two places: operator-allowed root directories (the "chaptered"
  case), and **GitHub repos that knowhow clones and keeps updated** (Phases 7A-7D): through a GitHub
  App, with a pasted fine-grained token as the fallback.
- `accounts/app` thin management-plane wrappers, a CASL `Project` subject (admin-only), HTTP routes,
  and the **`packages/admin` Projects screens** (list, add-project wizard, edit, disable/delete).
- The **project policy tier** wired into Piece 1's resolver, failing closed.
- Project lifecycle: disable, delete, and an explicit opt-in purge of indexed data.
- **Later, separately gated (Phase 8):** credentialed sources (Confluence, Slack, GitHub) with
  encrypted-at-rest, write-only credentials.

**Out of scope** (tracked as follow-ups, not rejected)
- **Remote hosts other than github.com** (GitHub Enterprise Server, GitLab, arbitrary git URLs).
- **A key vault.** Planned for later; Phase 7A leaves the seam for it and builds no vault adapter.
- **GitHub webhooks** for push-triggered sync; repos are fetched on the sync interval.
- **Importing existing env-declared instances into projects.** v1 coexists (Appendix A, D8); an
  optional one-shot import tool is a follow-up.
- **Editing connector types' non-policy tuning** (sync/sweep intervals, trust tier, scopes) beyond
  the minimum the wizard needs — v1 exposes `scopes`, `trust_tier`, `sensitivity` (required by
  `spec-fact-context.md`), and `include`/`exclude` for code; everything else keeps the instance default.
- **Per-project billing/limits.** Licensing never gates ingestion (`spec-licensing.md`); no project or
  source caps in v1 (Appendix A, D10).
- **Retroactive un-sending of data already sent to an LLM** and automatic deletion of previously
  derived enrichment artifacts when LLM is turned off (Appendix A, D12). The UI must say so.
- **Cross-process (multi-replica) config invalidation** beyond a bounded-staleness TTL (D7).
- Cross-source "project-wide search scoping" (a project as a search filter) — a separate PRD.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls this plan is allowed to make, easy to challenge. (Product/architecture
assumptions live in Appendix A and are gated by Phase 0.)

- **A1.** Phases 3 and 4 can run in parallel once Phase 2 lands; 5 → 6 → 7 are strictly ordered.
- **A2.** The Phase 1 seam is a pure refactor shipped and soaked on its own before any DB-backed
  config exists, so a regression there is attributable.
- **A3.** `connectorInstance` keys for DB-backed sources are generated as `project-<projectId>-<source>`
  (stable, collision-free against env keys, which operators author by hand).
- **A4.** New module migrations follow the webhook module's convention
  (`packages/projects/src/adapters/postgres/migrations/0001_*.sql`). They run only if the module is
  registered in `tools/module-graph.json`: `apps/server/src/bootstrap/migrate.ts` /
  `migration-order.ts` discover migrations per module in that file's dependency order (there is no
  central migrations directory), so the Phase 2 registration is what makes them run.
- **A5.** Env-var kill switch `PROJECTS_ENABLED` uses the `=== "true"` default-off convention
  (`ENRICHMENT_ENABLED` precedent in `spec-search.md`), not `enabledUnlessLiterallyFalse`, because
  this is new surface that should ship dark.
- **A6.** The wizard's LLM-enrichment control is a required explicit choice pre-filled from Piece 1's
  tenant default (privacy-safe default: off) — a UX sequencing choice, subject to D9.

## Laws (guardrails, every phase)

A **law** is a lexlegis stateful property test in `laws/` (`pnpm run test:laws`, CI gate 3b): a rule
that must hold after **any** sequence of actions, not only the ones an example test thought of.

Each phase from 1 to 8:

1. **Identifies** its laws before writing code: what must never happen, and what must eventually be
   true, whatever the order of actions, retries, failures and concurrent writes. Start from the list
   below and add to it.
2. **Implements** them with the phase. A law over database behaviour goes in `laws/db/` against the
   dedicated test database; fakes only at ports.
3. **Proves each one can fail**: break the guard it covers, see the law fail, restore it.
4. Records them in the phase's acceptance. A phase with no law says why.

A law that finds a bug means the code is fixed, never the law weakened to pass.

| Phase | Starting laws |
|---|---|
| 1 | A failing instance source never removes an instance that was running. |
| 2 | Container keys stay unique per tenant under any create, rename and remove; no tenant ever reads another's project. |
| 3 | What syncs equals the active sources (env wins); a disabled or deleted source does not sync again. |
| 4 | Content of a container whose effective policy is "no LLM" never reaches an LLM, whatever the order of policy edits, syncs and flag changes; an override never widens. |
| 5 | No action by a member changes a project; no tenant changes another's. |
| 6 | A purge deletes that project's documents and no others, and is safe to repeat; delete without purge removes none. |
| 7 | Server-side guarantees are covered by phases 5 and 6; no UI law is expected. |
| 7A | A sealed secret opens only in its own context; rotation and rewrap, interrupted anywhere, lose none. |
| 7B | An installation is only ever bound to a tenant that proved it owns it; disconnecting one organisation never affects another; a used `state` is never accepted again. |
| 7C | After any sequence of commits, failed fetches and restarts, a successful fetch makes the mirror match the remote and a failed one keeps the last good copy; no token is ever on disk; a removed source leaves no mirror. |
| 7D | No response or log ever contains a token; a deleted or replaced token is never used again. |
| 8 | 7D's laws, per source type. |

## Phase 0 — Ratify decisions (docs only, human gate)

**Why first:** Appendix A contains choices that are expensive to reverse (new module, secret storage,
filesystem trust boundary, data model). A plan decides nothing; these need an owner's yes before
Phase 2 builds on them. Nothing in Phases 1 is blocked on this, but Phase 2+ is.

- Convert Appendix A into `docs/specs/spec-projects.md` (status: decided once the owner signs off),
  following `spec-manage-confluence-index.md`'s section layout (Problem & Goal / Scope / Requirements /
  NFRs / UX / Decisions / Phasing / Testing / Decision log). Run `prd-review` on it.
- Write **ADR 0010** (next free number after `0009-tier1-plugin-loading-mechanism.md` — confirm at
  write time): new `packages/projects/` module (rule 6) vs. growing `connectors/runtime` or `accounts/`
  (Appendix A, D1), the runtime `ConnectorInstanceSource` port, and the "env wins on collision"
  coexistence rule.
- Record the answer to **Q2** (code-repo acquisition): operator-allowed roots **and** remote GitHub
  repos (D4, D16-D21). Confirm D20 (one private app per organisation) before Phase 7B.
- Verify Piece 1's landed behaviour (`spec-indexing.md` "Container indexing policy") against the contract above; if Piece 1 does not expose a project-tier
  seam in its resolver chain, record that Phase 4 widens it (additive, mirrors the 2026-09-07 language
  widening of `EnrichmentLayerConfigResolver.resolve`).
- Land the `spec-modules.md` amendment *text* (module list, dependency graph, data ownership,
  composition root) and `documentation_index.md` entries — applied, not just promised, because later
  phases' boundary lint reads `tools/module-graph.json`.

**Tests:** N/A — documents only. Review gate: `prd-review` on the spec, owner sign-off recorded in the
spec's decision log.

**Observability & rollback:** N/A (no runtime change). Rollback = revert the docs commit.

**Acceptance:** `spec-projects.md` and ADR 0010 merged with every Appendix A row marked decided or
explicitly deferred; owner sign-off on D1, D3, D4, D5, D9, D12, D15, D16-D21.

## Phase 1 — Runtime instance-source seam (pure refactor)

**Why first:** Everything DB-backed depends on the runtime being able to ask "what are the current
instances?" each tick instead of holding a boot-time array. Doing it as a behavior-preserving refactor
first isolates risk (A2). Today `deps.instances: readonly ConnectorInstanceConfig[]` is consumed by
five runtime use cases: `sync-container.ts:364` (`resolveContainerConfig`), `trigger-full-sync.ts:26`,
`retry-connector-sync.ts:86`, `run-due-syncs.ts:187/304-308`, and `whole-source-sweep.ts:68`; and each
connector builds its container index at construction (`CodeConnector`'s constructor throws on
duplicate `(tenant, containerKey)`).

- In `connectors/runtime/src/domain`: a narrow port **`ConnectorInstanceSource`**
  (`list(): Promise<readonly ConnectorInstanceConfig[]>`), owned by the consumer (rule 3). Plain-data
  DTOs only (rule 10); callers handle failure explicitly and **keep the last good list** on error
  (rule 12).
- Change those five use cases to take the port; extend the existing pure helpers
  (`resolveContainerConfig`, `listSourceContainers`, `uniqueSourceTenantPairs`,
  `resolveSourceSweepIntervalMs`) to operate on a list read once per call — no new helpers.
- Add `StaticConnectorInstanceSource` (wraps today's env-derived array;
  `apps/server/src/config/connectors.config.ts` `toRuntimeInstanceConfigs` output feeds it unchanged).
  Composition site: `apps/server/src/main.ts:2288` already registers `CodeConnector` unconditionally
  (`toCodeInstanceConfigs(connectorsConfig.code.instances)`), so a tenant with zero env code instances
  still has a registered code connector — the first DB-backed source needs no registry change.
- Cold start: if a non-static source's `list()` fails before any successful read, the runtime runs on
  the static (env) instances only and logs it — never an empty list that silently stops env syncs.
- `connectors/code`: replace the constructor-time map with a per-call **`CodeContainerResolver`** port
  `resolve(tenantId, containerKey): Promise<CodeContainerConfig | undefined>`; keep a static
  implementation that preserves the existing duplicate-key throw. The `Connector` SPI
  (`FetchRequest`, `ConnectorDescriptor`) is **unchanged** — "extension test" per `spec-connectors.md`.
- Amend `spec-connectors.md` "Configuration" (config can now come from a source port; env remains a
  source) and `spec-modules.md` (runtime's new port).

**Tests:** *Unit (majority):* each of the five use cases with a fake `ConnectorInstanceSource`,
including source-throws → last-good list retained, and instances appearing/disappearing between ticks.
The existing runtime unit suites are the characterization tests — they must pass **unmodified except
for constructor wiring**. `CodeConnector` unit tests: static resolver preserves the duplicate-key throw.
*Integration:* none new (no new adapter). *E2E:* the existing sync e2e tests stay green unchanged —
that is the proof of "no behavior change".

**Observability & rollback:** one log line + counter `connectors_runtime_instance_source_errors_total`
when `list()` fails and the last-good list is used. Rollback = revert the refactor commit; no data or
config changed.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** full existing connectors/runtime and connectors/code suites plus the sync e2e pass
with the static source; no file outside `connectors/runtime`, `connectors/code`, and
`apps/server` wiring changes.

## Phase 2 — `projects/` module core

**Why next:** the module that owns project data must exist (and be independently testable) before it
is wired to the runtime or the API. Depends on Phase 0 (ratified shape) and not on Phase 1's wiring.

- New `packages/projects/` with the standard `domain/ app/ adapters/` split (architecture "Directory
  shape"); registered in `tools/module-graph.json` and `.dependency-cruiser.cjs`; barrel-only exports
  (rule 14). Depends on `tenancy/` only (+ `crypto/` from Phase 7A). **No dependency on any connector
  module** — source-type knowledge arrives through an injected `SourceTypeDescriptor` registry
  (microkernel pattern from `connectors/runtime`'s `ConnectorRegistry`).
- **Tables (owned solely by `projects/`, rule 11, RLS verbatim per `spec-tenancy.md`):**
  `project` (id, name unique per tenant, status `active|disabled`, project policy fields per Piece 1's
  shape, timestamps) and `project_source` (id, project_id, source type, container key, source-specific
  config JSONB, optional per-source policy override reference — **stored in Piece 1's table, not here**,
  see Phase 4 — status, timestamps). Same resolve-then-acquire + `SET LOCAL app.tenant_id` helper shape
  as `connectors/webhook`'s `tenant-scoped.ts`.
- Use cases (`app/`): `CreateProject` (project + N sources atomically), `UpdateProject`,
  `AddProjectSource`, `UpdateProjectSource`, `RemoveProjectSource`, `ListProjects`, `GetProject`,
  `DisableProject`. **All validation at write time** (webhook precedent) via the descriptor; errors map
  to the shared `ValidationError → {error:"validation_failed", field}` taxonomy.
- **`code` descriptor + repo discovery:** pure `validateRepoPath(candidate, allowedRoots)` — canonicalize
  with `realpath`, require the result be inside an allowed root **for this tenant** (D4), reject
  symlink escapes, non-git dirs, and over-long paths; port `GitRepoDiscovery` (list git repos under
  the tenant's roots, depth- and count-capped, time-bounded) with an adapter in `connectors/code`
  (it already owns `GitCli`). Stored config keeps the **canonical path**; it is **revalidated at sync
  time** (roots config may change; TOCTOU).
- **Deriving the rest of `CodeContainerConfig`** (`key`, `repo`, `repoPath`, `branch` — see
  `code-connector.ts:40-57`): `repoPath` = canonical path; `repo` = the directory name (picker-shown,
  editable label); `key` = `<repo>` and, on a per-tenant collision (which `CodeConnector` otherwise
  throws on), `<repo>-<n>`, uniqueness enforced at write time **against env-declared keys too**;
  `branch` = chosen in the wizard from `git branch --list` output, defaulting to the repo's current
  `HEAD` branch. Branch/ref is **validated** (`git check-ref-format --branch` semantics, must not start
  with `-`, no whitespace/control chars) and every git call passes it after a `--`/as a rev-parse'd
  SHA, never as a bare option-position argument (S10).
- `CONNECTORS_CODE_ROOTS` boot validation also rejects **overlapping or nested roots across different
  tenants** (S3) — fail fast, like every other connectors config error.
- Harden git invocation for repos the app did not create: `connectors/code/src/adapters/git-cli.ts`
  passes caller args straight to `execFile("git", …)` (lines 37–38) with no visible repo-config
  hardening. Verify and, if confirmed, add `-c core.fsmonitor=false -c core.hooksPath=/dev/null` /
  `GIT_CONFIG_NOSYSTEM` style protections before DB-created sources can point at repos an admin can
  name (Security review item S2).
- New operator config `CONNECTORS_CODE_ROOTS` (per-tenant map, JSON) in
  `apps/server/src/config/connectors.config.ts`, validated at boot (fail fast), read at the composition
  root only (rule 13).

**Tests:** *Unit (majority):* descriptor validation per field; `validateRepoPath` table-driven
(`..`, symlink out, symlink in, root itself, sibling-prefix trick `/srv/repos2` vs `/srv/repos`, case,
empty, NUL byte, relative path, trailing slashes); branch/ref validation table (leading `-`,
`--output=…`, spaces, `..`, empty); roots-overlap boot validation; key derivation and collision
suffixing; `CreateProject` atomicity and duplicate-name / duplicate-container rejection against fakes.
Integration adds a **concurrent-create** test (two simultaneous creates of the same container key →
exactly one wins, the other gets a clean validation error from the unique constraint). *Integration (one per adapter):* Postgres store against a
real test DB (rule 7; rule 10 — `tools/assert-safe-test-postgres.ts` wired into the new package's
integration config), including RLS (tenant A cannot read B's rows) and migration idempotency;
`GitRepoDiscovery` against real temporary git repos incl. a symlink-escape fixture. *E2E:* none yet.

**Observability & rollback:** counters `projects_created_total`, `projects_source_rejected_total{reason}`
(reasons bounded: `invalid_path`, `outside_roots`, `not_git`, `duplicate`, `invalid_config`); structured
log on rejection with the field name, **never** the candidate path content beyond its length class.
Rollback: module is unwired until Phase 3 — revert or leave dormant; migrations are additive
(new tables only).

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** module builds, passes boundary lint (no illegal edges), unit + integration green; a
path outside the allowed roots is rejected by `validateRepoPath` in every table-driven case.

## Phase 3 — Wire projects into the runtime (runtime reload)

**Why next:** turns stored projects into running syncs. Depends on Phases 1 and 2.

- `apps/server` composition root (rule 5): an adapter `ProjectsConnectorInstanceSource` implementing
  runtime's `ConnectorInstanceSource` by mapping `projects/`'s `ListActiveProjectSources` DTOs →
  `ConnectorInstanceConfig` (A3 key scheme), composed with the static env source by a
  **`CompositeConnectorInstanceSource`**: union, **env wins** on `(tenant, source, containerKey)`
  collision; a shadowed project source is surfaced with status `shadowed` (never silently dropped).
- Refresh: the runtime re-reads the source each tick (Phase 1); `ProjectsConnectorInstanceSource`
  caches with a short TTL (default 30 s, `PROJECTS_INSTANCE_CACHE_TTL_MS`) and is invalidated
  in-process on project writes. Bounded staleness across replicas is accepted (D7).
- `CodeContainerResolver` (Phase 1) gets a composite implementation consulting static + project
  sources, so a newly added repo is fetchable on the next tick — **no restart**.
- Container-key uniqueness across env and DB sources enforced at both write time (reject) and read
  time (env wins).
- **Per-source runtime status** (closes a silent-failure gap): `projects/` exposes a read DTO
  `ProjectSourceStatus` = `pending_first_sync | syncing | healthy | failing | quarantined | shadowed |
  runtime_disabled`, composed (at the composition root, behind an accounts wrapper in Phase 5) from the
  runtime's existing `ListConnectorHealth` read (`connector_sync_state` rows keyed by the A3 instance
  key + container key) plus the composite source's own knowledge of shadowed/flag-off sources. A source
  that exists but has no sync-state row is `pending_first_sync`, never invisible.
- Gate runtime wiring, writes, routes and UI behind `PROJECTS_ENABLED` (A5): flag off → composite
  degenerates to the static source exactly. **The Phase 4 policy lookup is deliberately NOT gated by
  this flag** (see Phase 4).
- Amend `spec-modules.md` composition-root section and `spec-connectors.md` as promised in ADR 0010.

**Tests:** *Unit:* composite source precedence/collision/shadowing, TTL + invalidation with a fake clock
(rule-testing rule 6 — no sleeps), flag-off equivalence, `ProjectSourceStatus` derivation for every
state (incl. `pending_first_sync` and `shadowed`), cold-start fallback to static-only. *Integration:* the adapter over a real
`projects/` store + real runtime sync-state store (one test). *E2E (few):* create a project row for a
temp git repo → run one `RunDueSyncs` tick → documents appear in `documents` for that tenant with
`source = 'code'`; then disable the project → next tick does not sync it.

**Observability & rollback:** gauge `projects_runtime_active_sources`, counter
`projects_instance_source_refresh_failures_total` (reuses Phase 1's last-good behavior), log on shadowed
sources. Rollback: `PROJECTS_ENABLED=false` restores env-only behavior with no data change; DB rows
remain inert.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** with the flag on, a project source created while the server is running begins syncing
within `tick + TTL` without a restart; with the flag off, behavior is byte-identical to Phase 1.

## Phase 4 — Project policy tier (depends on Piece 1)

**Why here:** the privacy guarantee is the reason this feature exists; it must land before the UI can
promise it. Depends on Phase 2 (project data) and on Piece 1's resolver. Parallel to Phase 3 (A1).

- `indexing/` owns a narrow port **`ProjectPolicyLookup`** `(tenantId, source, containerKey) →
  ProjectPolicy | null` consumed by Piece 1's resolver chain (container override > **project** > tenant
  default > source default). `projects/` exposes a matching read port; the composition-root adapter maps
  between them (no `indexing → projects` import, rule 7/14).
- **Fail closed:** if the project lookup errors *and* a project could own the container, the effective
  policy is "no LLM" — never fall back to the enabled source default (this deliberately differs from
  today's `index-document.ts:141` degrade-to-default for the existing layer toggles). Counter
  `projects_policy_lookup_failures_total`.
- Source-level override: edited through **Piece 1's existing container-policy admin port**, called by the
  accounts wrapper in Phase 5 — `projects/` does not duplicate that table.
- **Narrow-only combination (D15):** a container-level override may only *turn things off* relative to
  the project (LLM on→off, layer on→off); it can never re-enable what the project disabled. This
  mirrors `spec-fact-context.md` axis 6 ("LLM may narrow, never widen") and removes the failure where a
  stale or earlier container row (from Piece 1 use or a previous project that owned the same container
  key) silently beats a project's "LLM off". Phase 0 confirms with Piece 1 that its resolver can apply
  this rule when a project exists for the container (container rows for containers with **no** project
  keep Piece 1's plain-override semantics).
- Creating a project source **clears any pre-existing container policy row** for its
  `(tenant, source, container_key)` in the same use case (through Piece 1's admin port), so a source
  never inherits a stale override.
- The lookup is **always wired when the module exists, independent of `PROJECTS_ENABLED`** (read-only;
  flag gates writes/UI/runtime composition only). Otherwise turning the flag off would drop the project
  tier and let a reindex or an env-declared instance of a project-owned container resolve to the tenant
  default — possibly LLM-on.
- Creation ordering guarantee: a project and its policy are written in one transaction before any of its
  sources is visible to the runtime (Phase 3's `ListActiveProjectSources` excludes sources whose project
  has no policy row), so the first sync can never run under a default.
- Amend `spec-indexing.md` (precedence table, fail-closed rule) alongside Piece 1's amendment.

**Tests:** *Unit (majority):* the four-tier precedence table-driven against fakes, including the
narrow-only rule (container "on" under project "off" → off; container "off" under project "on" → off);
project-lookup failure → no-LLM; project absent → falls through to tenant default;
**source-not-visible-before-policy** (a project source whose project has no policy row is excluded from
`ListActiveProjectSources`); creating a source clears a pre-existing container row; flag-off still
applies the project tier. *Integration:* adapter over real stores.
*E2E (one):* project with `llm_enrichment = off` + a code source → run a sync → the fake `Enricher`
records **zero** `enrichChunk`/`extractPropositions`/`extractEntities` calls and RAPTOR/communities/
`ConflictJudge` fakes record zero consumption of those documents; flip to on → calls happen.
Plus a guard test (from Piece 1) that fails if any new `ChatModel` consumer ignores the policy.

**Observability & rollback:** counter `indexing_llm_skipped_by_policy_total{tier}` (tier ∈
container|project|tenant|source) so operators can see which tier decided. Rollback: **not** the
`PROJECTS_ENABLED` flag (it must not remove the project tier — see above). To back out the tier itself,
revert the Phase 4 commit; the safe interim state is leaving the read-only lookup wired and setting
affected projects' policy off.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** the e2e above passes; a deliberately failing `ProjectPolicyLookup` results in zero LLM
calls for a project-owned container.

## Phase 5 — Management plane: accounts wrappers, CASL, HTTP routes

**Why next:** the only sanctioned path from the browser to `projects/` (rule 7, ADR 0005). Depends on 2
(and 4 for the policy fields).

- `accounts/app` thin authorize-then-delegate wrappers (no logic), one per use case, mirroring
  `create-webhook-container.ts` / `update-webhook-container.ts` / `disable-webhook-container.ts`
  (`CreateAccountProject`, … plus `ListAccountRepoCandidates` for the picker and
  `SetAccountProjectSourcePolicy` delegating to Piece 1's admin port, and `GetAccountProjectSourceStatus`
returning Phase 3's `ProjectSourceStatus` per source).
- CASL subject **`Project`** (`manage`, admin-only; `read` for members) in
  `packages/accounts/src/domain/authorization.ts`, same shape as `manage WebhookContainer`.
- `accounts/adapters/http`: new `project-handlers.ts` following `connector-action-handlers.ts`:
  Zod request validation, shared `ErrorResponse` taxonomy (400 `validation_failed`+`field`, 403
  `forbidden`, 404 `not_found`, 401 `unauthenticated`), CSRF + session as every other mutating route,
  request body size cap, and a **rate limit + result cap on the repo-discovery endpoint** (it walks a
  filesystem).
- Amend `spec-accounts.md` (wrappers, CASL subject, routes) and `spec-projects.md` (final contract).

**Tests:** *Unit (majority):* each wrapper → 403 for member / success for admin / delegates exactly once
(fakes at the port); handler validation mapping. *Integration:* one `*-handlers.integration.test.ts`
per the existing pattern (real Postgres + real HTTP server). *E2E:* one — admin session creates a
project over HTTP; a member session gets 403.

**Observability & rollback:** existing accounts request metrics/logging; add a structured
`project_created` / `project_policy_changed` log line (actor user id, tenant id, project id, previous →
new policy) — the repo has no audit-log capability (`spec-licensing.md` note, 2026-09-08), so this is
the closest available record; say so in `spec-projects.md`. Rollback: routes return 404 when
`PROJECTS_ENABLED` is off.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** admin can create/list/update/disable a project over HTTP; member cannot mutate; a
discovery request outside the tenant's roots returns 400 with no filesystem information leaked.

## Phase 6 — Lifecycle: disable, delete, optional purge

**Why before UI:** the UI must not offer a destructive action the backend cannot do safely.

- `DisableProject` (already Phase 2) stops syncing, keeps indexed data.
- `DeleteProject`: removes project + sources; **indexed data retained by default**
  (`spec-webhook-connector.md` "Privacy & data handling" precedent: stopping new events never
  retroactively deletes).
- On source removal or project delete, **delete the source's container policy row** via Piece 1's
  admin port (prevents a stale override attaching to the next project that reuses the container key —
  Phase 4 clears on create as defence in depth; both are tested).
- `PurgeProjectData` (explicit opt-in, separate confirm; **deferrable** — if Phase 0 prefers a smaller
  v1, ship delete-without-purge and move this to a follow-up; nothing else depends on it): enumerates the project's documents through
  `indexing/`'s existing ports (`listDocumentRefs`, `listCodeContainerFiles`) and deletes through the
  existing `DeleteDocument` use case — no direct table access (rule 11). For `code` v1 only; other
  sources join in Phase 8.
- `connectors/runtime`: new narrow **`ForgetContainerSyncState`** use case so deleted sources do not
  linger as stale/failing rows in `ListConnectorHealth` (which reads `connector_sync_state`).
- Wrappers + routes for the three actions (extends Phase 5 files).

**Tests:** *Unit:* purge enumerates and deletes exactly the project's documents and none of another
project's; delete-without-purge leaves documents; forget removes only the named container's state.
*Integration:* purge against a real indexing store. *E2E:* delete+purge → documents gone, search returns
nothing for them.

**Observability & rollback:** counters `projects_deleted_total{purged}`, `projects_purge_documents_total`;
purge is **not reversible** — it is idempotent and resumable (re-run continues), and always preceded by
a UI confirm. Rollback of the code = revert; deleted data is not recoverable except from the nightly
backup (`docs/ops/hosting.md`).

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** after delete (no purge) documents remain searchable and no sync state lingers; after
purge they are gone.

## Phase 7 — Admin UI: Projects screens

**Why here:** consumes the Phase 5/6 API only; no business logic (ADR 0005). The wizard's "GitHub"
choice is added with Phase 7B and its token field with 7D; until then it offers local folders only.

- `packages/admin/src/screens/projects/`: `ProjectsScreen` (list: name, status badge **with text**,
  source count, policy summary), `AddProjectWizard` (steps via `ds-steps`: 1 Name → 2 Sources
  [type picker: `code` enabled; Confluence/Slack/GitHub shown disabled with "coming soon"] → 3 Source
  config [code: "local folder" or "GitHub"; repo picker populated from the discovery endpoint or the GitHub installation, include/exclude globs, scopes,
  trust tier, sensitivity] → 4 Indexing [LLM enrichment explicit choice, per-layer toggles, plain-
  language "what leaves your server" summary] → 5 Review & create), `ProjectDetailScreen` (edit,
  per-source override, disable, delete with purge confirm, "Sync now" reusing the existing
  `connector-action` trigger).
- Register the nav item in the existing `shell/AppShell` and the route in `App.tsx`; reuse
  `@knowhow/ui` components (`ds-table`, `ds-field`, `ds-modal`, `ds-switch`, `ds-badge`, `ds-steps`,
  `ds-empty-state`, `ds-skeleton`, `ds-alert`, `ds-toast`) and the loading/error/retry + sortable-table
  conventions of `ConnectorsScreen.tsx`. No new `@knowhow/ui` component unless a gap is proven.
- States: loading skeleton, empty ("no projects yet"), error with retry, success toast, server
  validation errors mapped to fields, per-source `ProjectSourceStatus` badge (text, not colour alone) so a
  created-but-not-yet-synced or shadowed source is visible, discovery-empty ("no repositories found under your allowed
  roots — ask your operator to configure `CONNECTORS_CODE_ROOTS`"), shadowed source warning, 401
  redirect via the existing client.
- Accessibility: wizard focus management on step change, `aria-live` for async results, error summary
  with field links, keyboard-only completion, contrast tests like `ConnectorsPanel.contrast.test.tsx`.
  Responsive down to phone width (Sheet nav already exists).
- Perceived performance: repo picker debounced/cached; discovery spinner after 300 ms.

**Tests:** *Unit/component (majority):* each screen with a mocked API client (empty/loading/error/
success/validation), wizard step logic as a pure reducer, a11y assertions, contrast test. *E2E (one):* `packages/admin` has
only vitest (no browser harness — verified), so the e2e is API-level in the existing
`apps/server/src/__tests__/*.e2e.test.ts` style (admin session → create `chaptered` with LLM off over
HTTP → run a sync → source appears in `ListConnectorHealth`, zero LLM calls). No new browser-test
framework is introduced by this plan; adding one is a separate decision.

**Observability & rollback:** UI errors surface existing client error reporting; no new server metrics.
Rollback: hide the nav item behind the server flag (`PROJECTS_ENABLED` exposed through the session/
config endpoint); API remains.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** an admin completes the wizard with keyboard only, the created project appears in the
Connectors health screen after its first sync, and the Review step states unambiguously whether content
will be sent to an LLM.

## Phase 7A — Secret protection with a key-vault seam

> **Status (2026-12-18): 7A-7D built** behind `PROJECTS_GITHUB_ENABLED` / `PROJECTS_GITHUB_PAT_ENABLED`; contract in `spec-projects.md` "GitHub sources contract". Tested against fake HTTP servers and a local git server only; real GitHub unverified. Laws: `laws/projects-secrets-seal.test.ts` (7A), `laws/github-installation-binding.test.ts` (7B), `laws/projects-repo-mirror.test.ts` (7C), `laws/github-token-confidentiality.test.ts` (7D), each shown able to fail by breaking its guard. Deviation: `AppJwtSigner.sign` takes a `{tenantId, connectionId}` ref. The "connect, pick a repo, sync" e2e is `apps/server/src/__tests__/m28-github-connect-and-sync.e2e.test.ts` (two organisations, a forged installation id, a new commit, no token on disk), run against a throwaway test Postgres.

**Why first:** nothing may store a GitHub secret before this exists. Depends on Phase 0 and 2.

- Two narrow ports owned by `projects/domain` (rule 3), plain data only, **async** so a network-backed
  vault fits without changing callers:
  - **`SecretProtector`**: `seal(plaintext, context) -> { keyId, ciphertext }` and
    `open({ keyId, ciphertext }, context)`. `context` = (tenant id, record id, secret kind).
  - **`AppJwtSigner`**: `sign(claims) -> jwt`. Separate from `SecretProtector` on purpose: a vault can
    hold the App private key as **sign-only**, so the key never enters the knowhow process. A caller
    that asked for the key itself would rule that out.
- v1 adapters: AES-256-GCM through `@knowhow/crypto` with key `PROJECTS_CREDENTIAL_ENCRYPTION_KEY` (its
  own env var, validated at the composition root); the signer opens the sealed private key and signs.
- **Extend `@knowhow/crypto` with optional additional authenticated data** so `context` is bound to the
  ciphertext (it takes none today). Existing callers keep their format.
- **`keyId` is stored with every secret.** The adapter accepts one current key plus previous keys
  (`PROJECTS_CREDENTIAL_PREVIOUS_KEYS`), and a `RewrapSecrets` job re-seals rows to the current key. The
  same job moves secrets into a vault later: open with the old adapter, seal with the new one, chosen
  per row by `keyId`. No schema change and no user re-entry.
- Secrets are write-only: no API, DTO, log line or error returns one.

**Tests:** *Unit:* round trip; wrong context, tenant or record fails to open; unknown `keyId` fails
closed; previous key opens and rewrap moves it; rewrap is idempotent. A contract suite both ports'
adapters must pass, so a vault adapter is tested by running it. *Integration:* sealed round trip in
Postgres.

**Observability & rollback:** `projects_secret_open_failures_total{kind}`. A secret that cannot be
opened fails its own source only. Rollback: revert; nothing reads the rows yet.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** a row copied to another tenant cannot be opened; rotating the key loses no secret.

## Phase 7B — Connect GitHub with a GitHub App

**Why next:** the preferred way in: no user token is stored. Depends on 7A and 5.

- **Register the app by [manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)**:
  "Connect GitHub" posts a manifest (permissions `contents: read`, `metadata: read` only; webhook
  inactive); the server exchanges the returned code within the hour and seals the private key. Keep
  nothing from the response that is not used.
- **One connection per GitHub organisation or user account**, any number per tenant: "Add organisation"
  runs the flow again, registering the app under that account. Each connection stores its own app id,
  sealed key and installation, and each repo source names its connection, so one project can mix repos
  from several organisations. App names are unique across GitHub, so suggest one with the account name. **Verify on the dogfood host** that a tailnet-only
  redirect URL works: the docs do not say either way.
- **Install and prove ownership.** `state` is single-use and bound to the admin session. The
  `installation_id` on the setup URL
  [can be spoofed](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url):
  get a user access token for the installing user, check the installation is in their list, then discard
  that token. Only then record (tenant, installation).
- **Mint per fetch.** [Installation tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)
  last one hour; request one narrowed to the single repo with `contents: read`. Keep it in memory only.
  Do not assume a token length or format.
- Accounts wrappers, admin-only routes, and a repo picker fed by the installation's repo list.
- Disconnect and uninstall: a revoked installation marks its sources `failing` with a plain reason;
  disconnect deletes that connection's sealed secrets and leaves the others working.

**Tests:** *Unit:* manifest permissions are exactly the two reads; spoofed or foreign
`installation_id` rejected; replayed or other-session `state` rejected; token request narrows to one
repo. *Integration:* GitHub API adapter against a fake server. *E2E (one):* connect, pick a repo, sync.

**Observability & rollback:** `projects_github_token_requests_total{outcome}`. Flag
`PROJECTS_GITHUB_ENABLED`, off by default.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** an admin connects and picks a repo without copying any secret; another tenant cannot
claim the installation; two organisations can be connected and synced at the same time.

## Phase 7C — Clone and keep GitHub repos updated

**Why next:** turns a connected repo into files the `code` connector reads. Depends on 7B (7D reuses it).

- Port `RepoMirror` (`ensureUpToDate(source) -> local path`), adapter in `connectors/code`. Mirrors live
  in a server-owned volume, one directory per tenant, outside `CONNECTORS_CODE_ROOTS`; the path is built
  from ids, never from user input. Verify `CodeConnector` can read the chosen clone shape.
- Fetch before each sync. A failed fetch keeps the last good copy and shows on the source's status with
  the age of that copy (a hand-synced mirror sat three months stale without anything saying so).
- **The token never appears in the URL, `.git/config` or argv.** Pass it to the single git child process
  through [`GIT_CONFIG_COUNT`/`KEY`/`VALUE`](https://git-scm.com/docs/git-config) as
  `http.https://github.com/.extraheader`, with `GIT_TERMINAL_PROMPT=0`. Processes of the same OS user can
  read that environment, so do not spread it to any other child. A
  [credential helper](https://git-scm.com/docs/gitcredentials) on stdin is the alternative if that is
  not acceptable.
- **Only `https://github.com/<owner>/<repo>`**, built from validated parts. No redirects, no
  submodules, no LFS; the S2 git hardening applies.
- Disk and time limits: per-tenant quota, per-repo size cap, clone timeout, limited concurrency. Removing
  a source deletes its mirror.

**Tests:** *Unit:* URL builder rejects other hosts, userinfo and traversal; token absent from argv, logs
and errors. *Integration:* against a local git HTTP server: clone, fetch, failed fetch keeps the old
copy, `.git/config` holds no token, quota refusal. *E2E:* covered by 7B's.

**Observability & rollback:** `projects_mirror_fetch_total{outcome}`, gauge
`projects_mirror_bytes{tenant}`, mirror age per source. Rollback: flag off; delete the volume.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** a new commit on GitHub is indexed after the next interval with no shell access.

## Phase 7D — Pasted token fallback

**Why last:** only for users who cannot create or install an app. Depends on 7A and 7C. Can be cut.

- Accept a **fine-grained** token only (reject classic `ghp_`). The form asks for selected repos,
  contents read-only, and an expiry.
- Seal it with `SecretProtector`; write-only; "replace" rather than view. Show the expiry GitHub reports
  and warn before it passes. Deleting the source deletes the token.
- Say in the UI that this is a long-lived token tied to a person, and that the app is preferred.

**Tests:** *Unit:* classic token rejected; token in no response or log; expiry warning. *Integration:*
covered by 7A and 7C.

**Observability & rollback:** `projects_pat_expiring` gauge. Own flag, off by default.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** a private repo syncs with a fine-grained token that no route can return.

## Phase 8 — Credentialed sources: Confluence, Slack, GitHub (separately gated, later)

**Why last:** needs secret storage, per-source HTTP clients built from per-container credentials
(today baked into each connector instance at construction), and SSRF controls — each is its own risk.
Gated on Phase 0's D6 sign-off; each source ships independently behind its own flag.

- Credentials are stored through Phase 7A's `SecretProtector`. **Write-only**: never returned by any
  API, never logged, shown as "set" + "replace".
- Per-source descriptors; Confluence/GitHub base URLs validated with `packages/net-guards`
  (`isAllowedHostInProduction`, `noRedirectFetch`) as `wiki/`'s Confluence export already does.
- Connector refactor (same seam as Phase 1's `CodeContainerResolver`) so Confluence/Slack/GitHub
  build clients lazily from a per-container credential resolver; Confluence `page_subtree` mode reuses
  the existing container field.
- `PurgeProjectData` support for each source's `sourceId` shape.
- The webhook and OIDC ciphers' keys stay deployment-wide and un-rotatable; this plan does not fix
  that. Secrets sealed through Phase 7A are rotatable.

**Tests:** *Unit:* descriptors, cipher key validation (delegates to crypto's own tests), credential
never present in any DTO/serialization (a snapshot-style test over every response shape). *Integration:*
encrypted round-trip against Postgres; one real-HTTP contract test per connector against its existing
fake server. *E2E:* one per source behind its flag.

**Observability & rollback:** counters per source for credential-decrypt failures (a bad/rotated key
must degrade one source, not the process). Rollback: per-source flag; rows stay encrypted at rest.

**Laws:** identify and implement this phase's laws ("Laws" above); they pass in CI.

**Acceptance:** a Confluence source can be added in the wizard with a token that is never retrievable
afterwards via any route; a private-network base URL is rejected.

## Security review

One pass across every new trust boundary this plan introduces.

- **S1 — Arbitrary file read via `repoPath`.** An admin-supplied path would otherwise let the server
  read any directory it can see. Controls: allowed-roots allowlist, `realpath` canonicalization, symlink
  and `..` rejection, git-repo check, stored canonical path **revalidated at sync time**, picker offers
  only discovered repos, API rejects paths not under a root with no filesystem details in the error.
- **S2 — Running git on repos the app did not create.** Hooks/`core.fsmonitor`/`core.sshCommand` in a
  repo's config can execute commands when git runs. `git-cli.ts` (lines 37–38) shows no hardening —
  **verify in Phase 2 and harden before enabling DB-created code sources**; roots are operator-owned,
  which limits but does not remove the risk.
- **S3 — Cross-tenant disclosure on multi-tenant hosts.** A shared roots list would let tenant A index
  tenant B's repos. Control (D4): roots are **per tenant**; a tenant without an entry cannot add `code`
  sources; the managed multi-tenant SaaS offers no local-path sources at all. RLS on all new tables;
  tenant isolation tests in Phase 2.
- **S4 — Privilege.** Mutations are `manage Project` (admin) via existing session + CSRF; members read
  only. Wrappers hold no logic, so there is one authorization point (`accounts/app`).
- **S5 — Secrets (Phases 7A-8).** Sealed at rest and bound to tenant and record, write-only, own key,
  rotatable, never in logs/errors/DTOs; a serialization test enforces it. Sealing protects a stolen
  database or backup, **not** a compromised running server, which holds the key until a sign-only vault
  holds it. Short-lived, single-repo tokens limit what a leak is worth.
- **S11 — Claiming another tenant's repos.** Spoofed `installation_id`; ownership check and
  session-bound `state` (7B).
- **S12 — SSRF and token leakage through clone.** github.com only, no redirects or submodules, token
  outside URL, config and argv (7C).
- **S6 — SSRF (Phase 8).** `net-guards` host allowlist + no-redirect fetch for admin-supplied base URLs.
- **S7 — Resource exhaustion.** Discovery endpoint: depth/count/time caps + rate limit; per-tenant project
  and source count soft ceilings enforced in the use case (default generous, configurable) so one tenant
  cannot create unbounded sync load; sync scheduling already throttled by the runtime.
- **S8 — Privacy-claim integrity (the purpose of the feature).** Fail-closed policy lookup (Phase 4),
  creation ordering (policy before visibility), and an e2e that fails if any LLM path ignores the flag.
  Residual: data already sent to an LLM cannot be recalled; the UI says so.
- **S10 — Git argument injection.** An admin-chosen branch/ref reaching `git` as an option-position
  argument (`--output=…`, `-c …`) is command-influencing input. Controls: ref validation (Phase 2),
  `--` separators / resolve to a SHA first, `execFile` without a shell (already true,
  `git-cli.ts:19`), unit tests with hostile refs.
- **S9 — Injection.** Parameterized SQL only; Zod at the HTTP edge; project/source names rendered as
  text (React escaping), never HTML; globs validated by the existing `isValidGlobPattern`.

## Compatibility & rollout

- **Additive only.** New module, new tables, new routes, new nav item, new optional env vars
  (`PROJECTS_ENABLED`, `CONNECTORS_CODE_ROOTS`, `PROJECTS_INSTANCE_CACHE_TTL_MS`, later
  `PROJECTS_CREDENTIAL_ENCRYPTION_KEY`, `PROJECTS_CREDENTIAL_PREVIOUS_KEYS`, `PROJECTS_GITHUB_ENABLED`). No existing table, API, or env var changes shape.
- **Existing env-declared instances are untouched** and win on any collision (D8). `CONNECTORS_*_INSTANCES`
  remains the operator-owned path; nothing is migrated automatically.
- **Order:** Phase 1 ships and soaks alone (pure refactor, flag-less) → Phases 2–6 ship dark behind
  `PROJECTS_ENABLED=false` → Phases 7A-7D ship behind `PROJECTS_GITHUB_ENABLED` → Phase 7 enables the UI for the dogfood tenant first (`docs/ops/hosting.md`
  dogfood host) → general enablement after the Phase 4 e2e has run against real dogfood data and the
  owner has verified, with a canary project, that no LLM call occurs. Rollback at every step is the flag.
- **Flag-off after use:** if `PROJECTS_ENABLED` is turned off once projects exist, their sources stop
  syncing (composite → static only), the UI/API hide, and the **policy lookup stays on** (Phase 4) so
  no project-owned container can start sending to an LLM. Documented in the ops runbook entry this plan
  adds to `docs/ops/hosting.md`.
- **Failure containment:** a failing `ConnectorInstanceSource` keeps the last good list (Phase 1); a
  failing project policy lookup fails closed; a failing credential decrypt degrades one source.
- **Multi-replica:** config changes propagate within the cache TTL; documented, not solved (D7).
- **Docs sequencing:** `spec-projects.md` + ADR 0010 + `spec-modules.md` land in Phase 0; the
  `spec-connectors.md`, `spec-indexing.md`, `spec-accounts.md`, `documentation_index.md`, and
  `knowhow/CLAUDE.md` (module list) amendments land in the phase that introduces the change.

## Appendix A — PRD-level decisions this plan assumes (validate in Phase 0)

| # | Decision | Status | Notes |
|---|---|---|---|
| D0 | A **project** is a named group of ≥1 connector sources with a shared indexing policy; a source may override it | **Decided** (user, 2026-11-24) | |
| D1 | `projects/` is a **new module** (not part of `connectors/runtime` or `accounts/`) | Assumption pending validation | Rule 6: a project spans several connector types and owns its own data; `runtime` owns sync state/scheduling (adding project CRUD makes a god-module); `accounts/` owns human users/authz and, per the webhook precedent, only *wraps* other modules' admin ports. Needs ADR 0010. |
| D2 | Admin-UI editable; webhook-style management plane (accounts wrappers, CASL admin, write-time validation) | **Decided** (user: "editable in the admin ui") | Mechanism follows the webhook precedent. |
| D3 | v1 source types: **`code` only**; Confluence/Slack/GitHub in Phase 8 | Assumption pending validation | Code needs no credentials, which defers the secret store. |
| D4 | Code repos come from **operator-configured, per-tenant allowed roots** (`CONNECTORS_CODE_ROOTS`, no arbitrary paths) **or from GitHub**, cloned by knowhow; no local-path sources on managed multi-tenant hosting | GitHub: **decided** (user, 2026-12-16). Roots: assumption pending validation | Per-tenant roots added by this plan (S3). |
| D5 | Runtime config comes through a new `ConnectorInstanceSource` port; env + DB composite | Assumption pending validation | Alternatives (restart-on-change, direct DB read in runtime) rejected: restart defeats the goal; direct read breaks rule 11. |
| D6 | Credentialed sources use AES-256-GCM at rest, write-only, own key env var | Assumption pending validation | Precedent: `OidcClientSecretCipher`, `WebhookSigningSecretCipher`. |
| D7 | Config changes propagate within a bounded TTL (default 30 s); no cross-replica push | Assumption pending validation | Single-process today (`spec-modules.md`: one deployable). |
| D8 | Coexistence: env instances keep working and **win** on collision; no auto-import | Assumption pending validation | |
| D9 | New-project LLM control is a required explicit choice, pre-filled from the tenant default (privacy-safe: off) | Assumption pending validation | Depends on Piece 1's tenant-default decision. |
| D10 | No project/source caps tied to licensing; ingestion is never license-gated | Assumption pending validation | `spec-licensing.md`: only query-time paths disable. Soft per-tenant ceilings for abuse only (S7). |
| D11 | Delete retains indexed data; purge is explicit opt-in and irreversible | Assumption pending validation | Webhook "Privacy & data handling" precedent. |
| D12 | Turning LLM off applies to future ingests; previously derived enrichment data is not auto-deleted; re-index optional via existing `TriggerFullSync` | Assumption pending validation | The UI states this plainly. |
| D13 | Policy precedence: container override > project > tenant default > source default | **Decided** (user/Piece 1 contract) | |
| D14 | Source keys: DB-created sources use `project-<id>-<source>` instance keys | Assumption (sequencing, A3) | |
| D15 | A source-level (container) override may only **narrow** the project policy (turn LLM/layers off), never re-enable | Assumption pending validation | Mirrors `spec-fact-context.md` axis 6 narrow-only; needs Piece 1's resolver to support it for project-owned containers. |
| D16 | GitHub access is through a **GitHub App** registered by manifest flow; 1-hour, single-repo, read-only tokens | **Decided** (user, 2026-12-16) | Phase 7B. |
| D17 | A pasted **fine-grained** token is the fallback | **Decided** (user, 2026-12-16) | Phase 7D; may ship after 7B. |
| D18 | A **key vault** comes later; v1 uses an env-var key behind `SecretProtector` and `AppJwtSigner` | **Decided** (user, 2026-12-16) | Which vault is open. |
| D19 | github.com only in v1 | Assumption pending validation | |
| D20 | A tenant can connect **several GitHub organisations**. Each gets its **own private app** (a private app installs only on its owning account), so nothing is public and a leaked key reaches one organisation | Several organisations: **decided** (user, 2026-12-16). One app per organisation: assumption pending validation | Alternative: one public app installed on each. Fewer keys, but anyone can install it and one key reaches every organisation. |
| D21 | GitHub repos are part of v1 and ship with the Projects screens | Assumption pending validation | Without it, onboarding still needs shell access. |

## Appendix B — Reuse map (verified in this codebase while drafting)

| Need | Reuse | Location |
|---|---|---|
| DB-backed container config + admin | webhook module's store/admin/use cases | `packages/connectors/webhook/src/{app,domain,adapters/postgres}` |
| accounts wrappers | `create/update/disable-webhook-container.ts` | `packages/accounts/src/app/` |
| HTTP handlers + error taxonomy | `connector-action-handlers.ts`, `contract.ts` | `packages/accounts/src/adapters/http/` |
| CASL subject | `authorization.ts` | `packages/accounts/src/domain/` |
| Secret-at-rest (needs additional authenticated data, Phase 7A) | `@knowhow/crypto`, `WebhookSigningSecretCipher` | `packages/crypto`, `packages/connectors/webhook/src/adapters/crypto` |
| SSRF guard | `isAllowedHostInProduction`, `noRedirectFetch` | `packages/net-guards` |
| Instance/container resolution helpers | `resolveContainerConfig`, `listSourceContainers` | `packages/connectors/runtime/src/app/` |
| Glob validation, default excludes | `isValidGlobPattern`, `default-exclude.ts` | `packages/connectors/code` |
| Document enumeration / deletion | `listDocumentRefs`, `DeleteDocument` | `packages/indexing/src/app/` |
| Admin UI shell, screens, DS | `AppShell`, `ConnectorsScreen`, `@knowhow/ui`, KnowHow DS GUIDE | `packages/admin/src/`, `_synthesisui/ds/knowhow/v3/GUIDE.md` |
| Test-DB isolation | `tools/assert-safe-test-postgres.ts` | `tools/` |
| Boundary enforcement | `tools/module-graph.json`, `.dependency-cruiser.cjs` | repo root |

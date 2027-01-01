# knowhow

`knowhow` is a knowledge base that indexes content from multiple sources (Confluence, Slack,
GitHub, code, etc.) and exposes it to LLM agents over MCP. It's a descendant of the
knowledge-base indexing system in `justos` (see `packages/ingestion/src/knowledge/` there for
prior art referenced throughout this repo's specs).

The system is fully implemented: `apps/server` and every module under `packages/` are built,
tested, and CI-gated. Current contents:

- `docs/rules/architecture.md` — normative module/dependency boundaries (hexagonal-ish: domain
  → app → adapters, ports owned by domain).
- `docs/rules/rule-testing.md` — normative testing pyramid rules.
- `docs/specs/spec-modules.md` — normative decomposition of the whole system into bounded
  modules (`llm-provider`, `embedding`, `enrichment`, `tenancy`, `identity`, `llm-usage`,
  `indexing`, `connectors/*`, `search`, `mcp-server`, `wiki`, `reconciliation`), the
  modular-monolith bet, and the data-ownership/composition-root rules every other spec
  implements within.
- `docs/specs/spec-indexing.md` — technical PRD for the indexing subsystem: chunking, embedding,
  and a five-layer enrichment pipeline (prefix-fusion, HyDE, propositions, RAPTOR summaries,
  GraphRAG entities/communities) over Postgres + pgvector + Apache AGE. **Amended
  (2026-08-09, `plan-context-intelligence.md`):** `fact_context` gains `recurrence`/`components`
  columns (Decisions D1/D2), the Enricher port's `ExtractedContext` widens to match, and a new
  `INDEXING_RECURRING_WINDOWS` kill switch is documented.
- `docs/specs/spec-fact-context.md` — resolved decisions spec on how extracted facts carry
  context (scope, temporal validity, epistemic status, trust tier, etc.); normative for the
  fact-context model. **Amended (2026-08-09, `plan-context-intelligence.md`):** axis 2 revised
  for annual recurring windows (`recurrence`, Decision D1, closing this spec's own axis-2
  deferral) and a new axis 11 (`components`, Decision D2) for intra-project topical
  applicability, both folded into "Retrieval requirements" alongside the internal
  `includePastExpired` temporal-widening rule Decision D3's query-context inference needs.
- `docs/specs/spec-tenancy.md` — normative multi-tenancy design: shared schema + `tenant_id` +
  Postgres RLS by default, with a per-tenant `db_target` routing key as the escape hatch to a
  dedicated instance.
- `docs/specs/spec-connectors.md` — microkernel/plugin architecture for source connectors
  (Confluence, Slack, GitHub, code): a shared `connectors/runtime/` kernel plus one plugin
  module per source.
- `docs/specs/spec-webhook-connector.md` *(decided, implemented)* — generic HTTP push ingestion
  for no-code tools (Zapier, Make, custom scripts): a fifth connector-family module,
  `connectors/webhook/`, that implements no `Connector` SPI; adds `IngestPushEvent`/
  `DeliverPushEvents` plus a durable `connector_push_inbox` to `connectors/runtime/app`, a
  `webhook_token` `identity/` credential, and DB-backed, management-plane-managed container
  config (the API-key model, not composition-root YAML).
- `docs/specs/spec-connector-health.md` *(decided, implemented 2026-08-09)* — connector &
  ingestion health visibility for `packages/admin`: exposes `connectors/runtime`'s
  `connector_sync_state` and `connectors/webhook`'s container health through a new persistent
  admin nav/dashboard shell, plus three admin-only remediation actions (retry sync, clear
  quarantine, redeliver parked webhook events). Amends `docs/adr/0005-admin-webapp-package.md`
  (introduces the nav/dashboard shell), `spec-connectors.md`, `spec-webhook-connector.md`, and
  `spec-accounts.md` (new management-plane wrapper use cases, HTTP routes, CASL abilities). No
  new tables — every deliverable is new ports/use-cases/routes/UI over data that already existed.
- `docs/specs/spec-search.md` — technical PRD for the `search/` query subsystem: a two-stage
  retrieve-then-re-rank pipeline behind the `Search`/`GetRef`/`GetRelated` use cases, HyDE query
  rewriting, and the fact-context ranking model. **Amended (2026-08-09,
  `plan-context-intelligence.md`):** "Ranking model" gains a sixth multiplier `W_components`
  (Decision D2); "Query planning" gains query-context inference — components plus a past-only
  `historical` temporal marker folded into the existing planned-path LLM call, gated by
  `SEARCH_INFER_CONTEXT` (Decision D3); "Pagination"'s cursor payload gains the resolved
  widening; an erratum note records the shipped `noDecayApplies` staleness-decay defect, fixed
  in code without a spec change.
- `docs/specs/spec-mcp-server.md` — the MCP tool/resource surface
  (`knowhow_search`/`knowhow_fetch`/`knowhow_related`) as a thin adapter over `search/app`.
  **Amended (2026-08-09, `plan-context-intelligence.md`):** "Shared shapes" gains wire
  `query_context.components?` (reject-on-invalid) and `fact_context.components?`/`recurrence?`
  on every result; `include_expired`'s omitted-vs-explicit distinction now threads into the
  internal `QueryContext` instead of being defaulted away at the wire boundary. **Amended
  (2026-08-17, `spec-axi.md`):** "Shared shapes" gains `response_format`, `full_context`,
  `has_more`, `content_truncated`/`content_full_length`, and `suggested_next`; documents TOON as
  an alternate wire encoding with its `TOON_ENCODING_ENABLED` kill switch/`TOON_MAX_INPUT_CHARS`
  cap, and the tool-description example-invocation/ref-prefix requirement. **Amended (2027-01-01):** a fourth read tool, `knowhow_sources`, lists what is indexed for the caller (projects, sources, document counts, freshness, sync state), with visibility derived from search's own predicates; `mcp-server/` owns `SourceCatalogPort`, `indexing/` exposes `SourceCoverageReader`, the join is a composition-root read model.
- `docs/specs/spec-shared-memory.md` *(Phase 4 decisions recorded 2026-12-27, P4-1)* — adds per-tenant admin-panel costing settings (`memory_costing_settings`, `indexing/`-owned, migration `0029`; closed model-tier enum; micro-USD limits; spend read from `llm-usage` call sites `observations_*`; CASL `MemoryCosting`; always on since 2026-12-28, no flag) ahead of the Phase 5 observations job; see its "Phase 4 decisions" section. Phase 5 built 2026-12-27 (P5-1 decisions, P5-13 close-out): the beliefs job writes documents in source `agent-beliefs` (origin `agent_belief`, unverified, LLM-forbidden) through `DocumentIngest`, no migration, metrics `memory_observations_*`; the job runs whenever `AGENT_NOTES_ENABLED` is on (owner decision 2026-12-28, flags removed) but writes nothing for a tenant until an admin turns on that tenant's `observationsEnabled` (default off); real-model Step B measured 2026-12-29, positive on a seeded set only, not on real notes (`pnpm bench:agent-notes-belief-real`, `bench:agent-notes-noise`, `eval:agent-notes-quality`); traceability in `plan-agent-memory.md`.
- `docs/specs/spec-agent-notes.md` *(built 2026-12-23, flag default off; revision 3, sequenced by `docs/plans/plan-agent-notes.md` (removed; see git history), Phases 0-5 done: amendments, seams, credential, module and listener on port 3680, read-side marking, `knowhow-axi` commands, one E2E; not enabled on any instance, SEA binary and the 5,000-note benchmark not yet verified; shared-memory Phase 1 decisions 2026-12-27: private-by-default (flag `AGENT_NOTES_PRIVATE_ENABLED` removed 2026-12-28, always on), migrations indexing `0027_*` and runtime `0012_*`, `/mcp` viewer null until Phase 2)* — lets each member's coding agent push curated notes into knowhow, shared tenant-wide: a new `agent-notes/` module (owns zero tables, calls `connectors/runtime`), an `agent_note_key` credential in `identity/`, an own-listener HTTP endpoint, `knowhow-axi` `remember`/`forget`/`notes`, and the `note:<slug>` scope kind (`unverified`/`origin` marking on every read surface); amends several other specs (listed in its "Required amendments to other specs"). Extended by `docs/specs/spec-shared-memory.md` (proposed; Phase 0 verified; Phase 1 visibility core built 2026-12-27 (always on since 2026-12-28); Phases 2-4 not built): private/org note visibility and MCP write tools.
- `docs/specs/spec-axi.md` *(decided, implemented 2026-08-17)* — adapts `mcp-server/`'s tool
  surface to AXI's agent-ergonomics principles (the calling LLM agent as end user): caller-opt-in
  TOON wire encoding (`response_format`), compact-by-default `fact_context` with a `full_context`
  escape hatch (`knowhow_fetch` unaffected), unconditional `has_more`/content-truncation/
  `suggested_next` metadata on `knowhow_search`, and enriched tool descriptions. Sequenced by
  `docs/plans/plan-axi-mcp-adaptation.md`'s four phases, all landed; golden-set benchmark
  recorded ~49.8% response-token reduction against a ≥30% target.
- `docs/specs/spec-identity.md` — normative caller-identity/authentication spec: an
  `IdentityResolver` port with pluggable credential adapters, resolving `tenant_id`/`access_level`
  at the transport request edge.
- `docs/specs/spec-llm-observability.md` — normative per-call, per-tenant LLM usage/cost tracking:
  a new `llm-usage/` module plus an `InstrumentedChatModel` decorator that is the sole
  implementer of the `ChatModel` port, making tracking structurally unavoidable.
- `docs/specs/spec-wiki.md` *(accepted)* — a live, human-facing browsable/searchable surface
  over the KB, read-only over `search/app`.
- `docs/specs/spec-accounts.md` *(accepted 2026-07-27, implemented)* — human user
  accounts + management-plane authorization for a tenant: registration, login, invitations,
  sessions, password reset, and a binary admin/member role (CASL) gating management actions
  only; query-time authorization is untouched.
- `docs/specs/spec-self-hosted.md` *(decided)* — self-hosted packaging/distribution: bundled,
  minified, source-free Docker images (no raw TypeScript, no sourcemaps, no bytecode); a
  build/ops decision, not a `packages/*` module.
  **Amended (2026-12-25):** a labelled DEMO image (`Dockerfile.demo`, `docker/demo/`, `just demo`) layers
  Postgres and Caddy over the unchanged production image; `knowhow-axi install|uninstall|status|hook` connect
  coding agents (`docs/tenant-guides/agent-install.md`). Neither is verified against a live agent or a published release.
- `docs/specs/spec-reconciliation.md` *(decided, implemented)* — background peer-conflict
  detection: a weekly-per-tenant sweep resolves same-subject fact pairs with no explicit
  ordering to supersede/split-scope/flag-unresolved, via a fourth `enrichment/` arm
  (`ConflictJudge`) and two new `indexing/`-owned ports (`ReconciliationSource`, consumed by
  `reconciliation/app`; `ConflictAdmin`, consumed by `accounts/`'s admin list/dismiss/revert
  screen). `reconciliation/` itself owns zero tables — every read/write goes through
  `indexing/`'s new `fact_conflicts` audit log. Unresolved conflicts surface as a `conflictFlag`
  annotation on `search`/`mcp-server` results, never a ranking signal.
- `docs/ops/hosting.md` *(decided 2026-08-07, sequenced by `docs/plans/plan-setup-hosting.md`)* —
  how we host our own instances (not what ships to customers — that's `spec-self-hosted.md`): one
  host per environment running the same compose stack; dogfood as a resident systemd service on a
  dev machine (tailnet ingress, LM Studio); the managed multi-tenant SaaS on one Hetzner-class VPS
  (dropped 2026-09-10; see the doc's status note); all host state managed by
  Ansible under `infra/ansible/` (`docs/adr/0006`).
- `docs/adr/0001-implementation-language-typescript-over-go.md` — accepted decision record for
  TypeScript over Go, driven by the local-embeddings pathway and the I/O-bound nature of the
  system's core work.
- `docs/adr/0002-marketing-site-separate-from-wiki.md` — accepted (revised) decision record:
  superseded — the marketing site moved to the separate `synthdev-org-site` repo.
- `docs/adr/0003-ui-component-library-package.md` — accepted decision record for `packages/ui`
  (`@knowhow/ui`), a presentation-only React component library outside the module dependency
  graph and the backend build/lint pipeline; `packages/admin` is its consumer.
- `docs/adr/0004-rbac-library-casl.md` — accepted decision record for CASL (`@casl/ability`)
  as the authorization library backing `accounts/`'s admin/member checks.
- `docs/adr/0005-admin-webapp-package.md` — accepted decision record for `packages/admin`, the
  tenant self-service management UI: a client-rendered Vite/React SPA (not a static export,
  unlike a static export) served as a route inside `apps/server`, calling
  `accounts/adapters/http` at runtime — same non-module carve-out as `packages/ui`.
- `docs/adr/0006-infra-ansible-directory.md` — accepted decision record for `infra/`, a new
  top-level directory (sibling of `apps/` and `packages/`, not a `packages/*` module) holding
  `infra/ansible/`'s configuration-management code for `docs/ops/hosting.md`'s dogfood + managed
  hosts — a different *kind* of carve-out than ADRs 0002/0003/0005, which are all still
  TypeScript packages inside `packages/`.
- `docs/adr/0010-projects-module.md` *(accepted 2026-12-18)* — a new `projects/`
  module plus a `connectors/runtime` `ConnectorInstanceSource` port; the port (Phase 1), the module core (Phase 2) and the runtime wiring (Phase 3, behind `PROJECTS_ENABLED`) are built.
- `docs/specs/spec-codebase-conventions.md` *(decided 2026-12-18; D3-D18 adopted by the owner's instruction to implement
  `docs/plans/plan-codebase-conventions.md` (removed; see git history); Phases 1-5 built, deterministic generation, LLM layer deferred; Phase 6 not)* — a searchable, evidence-backed profile of how an
  indexed code container is built, generated by `packages/conventions/` and published as one `source = 'conventions'`
  document per container through `indexing/`'s `DocumentIngest`; module decision in
  `docs/adr/0011-conventions-module.md`. Phases 1-2 built: deterministic evidence, `convention_run`, `PublishProfile`, the
  always-on protective `ReconcileProfiles` (sensitivity re-check, orphan removal), `PurgeProfiles` and `pnpm conventions:purge`,
  `CONVENTIONS_ENABLED`/`CONVENTIONS_LLM_ENABLED`/`CONVENTIONS_TENANT_IDS` (default off). Generation is deterministic (no model call;
  operator CLI plus scheduler, Phases 3-4); Phase 5 exposes the profile through the existing tools: `indexing/`'s
  `ContainerProfileLookup` port, a `suggested_next` fetch pointer on code hits and a tool-description instruction, both behind
  `CONVENTIONS_ENABLED`, no new tool, `knowhow-axi` unchanged.
  Ops: `docs/ops/hosting.md` "Codebase conventions profiles". The LLM layer is deferred: three pre-registered gates (v1, v2, v3 Propose-and-Measure) returned NO-GO, the last on 2026-12-19, and its code was deleted the same day (history: spec decision log, `packages/conventions/test-fixtures/m2-run-*`, git `6739e77`); the deterministic pattern catalog (`docs/plans/plan-conventions-pattern-catalog.md` (removed; see git history), R57-R72, D21) is integrated through Phase 6 (2026-12-19): 17 registered measure modules, all `experimental` (hidden from every published profile, which stays byte-identical to the pre-catalog one), a pattern-signature engine with 14 labels behind `CONVENTIONS_PATTERNS_ENABLED`, and the item-level kill switch `CONVENTIONS_DISABLED_ITEMS`; the Phase 7 gate M5 ran 2026-12-19 and returned NO-GO (0 of 17 entries passed; pattern faithfulness 2 of 8; `nonDiscoverable` agreement 66.9 percent; one safety check failed), so nothing was released and every module stays `experimental`; the re-gate (rubric v5, fresh draw) the same day also returned NO-GO (0 of 17 entries; pattern faithfulness 4 of 8; flag agreement 74.0 percent; safety and performance pass); evidence in `packages/conventions/test-fixtures/m5-run-2026-12-19/` and `m5-regate-2026-12-19/`; any further step needs a new dated plan, rubric version and run. The sourced-rules layer (`docs/plans/plan-conventions-sourced-rules.md` (removed; see git history), flag `CONVENTIONS_RULES_ENABLED`, default off) had its gates G1 and G2 decided 2026-12-20: NO-GO both times, nothing released (the judges never scored; evidence in `packages/conventions/test-fixtures/rules-gate/run-1/` and `run-2/`); all rule classes stayed `experimental`. G3 (rubric-g3, seed rules-gate-v3, 2026-12-20) scored for the first time: PARTIAL, only the `ci` class passes every criterion and is `released` in `classes.ts` (flag stays default off per tenant, every rule still needs admin approval); the other nine classes stay `experimental`; see the spec decision log entry "G3 RESULT" and `test-fixtures/rules-gate/run-3/`.
- `docs/specs/spec-projects.md` *(decided 2026-12-18; D20 one-app-per-org open; Phases 1-7 built (Phase 7: `packages/admin` Projects screens); Phase 8 credentialed Confluence/Slack/GitHub-issues sources built 2026-12-21 behind `PROJECTS_CREDENTIALED_SOURCES_ENABLED`, default off, fake-server tests only, not verified live (`docs/plans/plan-projects-phase8.md` (removed; see git history)): runtime seam, `projects/` core, runtime wiring behind `PROJECTS_ENABLED`, project policy tier in `indexing/` always wired, accounts management plane `/api/accounts/projects*` behind `PROJECTS_ENABLED`, lifecycle: delete keeps data, opt-in purge through `indexing/` ports, sync-state and container-policy cleanup; Phases 7A-7D GitHub sources, default off behind `PROJECTS_GITHUB_ENABLED` / `PROJECTS_GITHUB_PAT_ENABLED`: sealed secrets via `SecretProtector`/`AppJwtSigner` with `@knowhow/crypto` AAD, per-organisation GitHub App manifest flow, `RepoMirror` in `connectors/code`, pasted fine-grained token fallback)* — named projects

  of connector sources with a shared indexing policy, added in the admin UI; sequenced by
  the phases in `spec-projects.md` "Phasing".
- `docs/synthesisui.md` — reference note (not normative) tracking the SynthesisUI CLI's effect
  on this repo: the `_synthesisui/` design-system assets, this file's component manifest, the
  and the `packages/ui` Storybook workshop.
- `docs/tenant-guides/webhook-connector.md` — customer-facing guide for connecting Zapier/Make/
  custom scripts via `connectors/webhook/`, including the explicit-delete-only deletion
  limitation surfaced in `spec-webhook-connector.md`.

Module architecture, indexing, fact-context, tenancy, identity, connectors, the webhook
connector, search, mcp-server, its AXI agent-ergonomics adoption, LLM usage/cost observability,
wiki, accounts, and
reconciliation are decided/normative; self-hosted packaging/distribution is likewise decided
(`spec-self-hosted.md`). The stack is fixed:
TypeScript, pnpm-workspace monorepo, local embeddings via `@xenova/transformers`. See
`docs/documentation_index.md` for the authoritative status of each and which to read when.

## Before starting any task

1. Read `docs/documentation_index.md` — it lists every document with a "read when" condition.
2. Identify which documents are relevant and read them.
3. Do not proceed with coding until you have read `docs/rules/architecture.md` and
   `docs/rules/rule-testing.md` — binding rules for all work in this repo.

## Project structure

Repo shape resolved by `spec-modules.md`'s "Open decisions": TypeScript, one pnpm-workspace
monorepo, one package per module. `apps/` holds every deployable process (composition roots,
architecture rule 5); `packages/` holds every module from `spec-modules.md`'s module list, each
following the `domain/app/adapters` split (`docs/rules/architecture.md`, "Directory shape"),
plus a documented non-module exception — `ui/` (ADR 0003).
Adding a new service means adding a folder under `apps/`; adding a new module means adding a
folder under `packages/` — root itself does not grow, with one deliberate exception: `infra/`
(ADR 0006), a third top-level directory holding `infra/ansible/`'s host-configuration code for
`docs/ops/hosting.md`'s dogfood + managed deployments — not a deployable, not a module, no
TypeScript at all, so it earns its own carve-out rather than an awkward fit under either.

```
knowhow/
  package.json                 workspace root (pnpm)
  pnpm-workspace.yaml
  tsconfig.base.json           shared compiler options; every package's tsconfig extends this
  docs/
    documentation_index.md   ← start here
    synthesisui.md            ← reference note: SynthesisUI CLI's effect on this repo
    rules/
      architecture.md        ← mandatory architecture rules
      rule-testing.md        ← mandatory testing rules
    ops/
      hosting.md              ← how we host dogfood + the managed SaaS (ops decisions)
    tenant-guides/
      webhook-connector.md    ← customer-facing guide for connectors/webhook/
    specs/
      spec-modules.md          ← normative module boundaries & dependency graph
      spec-indexing.md         ← indexing subsystem PRD
      spec-fact-context.md     ← fact-context model decisions spec
      spec-tenancy.md          ← multi-tenancy decisions spec
      spec-connectors.md       ← connectors subsystem PRD
      spec-webhook-connector.md ← generic webhook push-ingestion connector PRD (decided, built)
      spec-search.md           ← search subsystem PRD
      spec-mcp-server.md       ← MCP tool/resource surface spec
      spec-identity.md         ← caller-identity/auth spec (decided)
      spec-llm-observability.md ← LLM usage/cost tracking spec (accepted)
      spec-wiki.md             ← human-facing wiki spec (accepted)
      spec-accounts.md         ← human accounts / management-plane authz spec (accepted, built)
      spec-self-hosted.md      ← self-hosted packaging/distribution spec (decided)
    adr/
      0001-implementation-language-typescript-over-go.md ← TypeScript-over-Go decision record
      0002-marketing-site-separate-from-wiki.md ← superseded: marketing site moved out
      0003-ui-component-library-package.md ← packages/ui presentation-package decision record
      0004-rbac-library-casl.md ← CASL-for-accounts-authorization decision record
      0005-admin-webapp-package.md ← packages/admin presentation-package decision record
      0006-infra-ansible-directory.md ← infra/ top-level-directory decision record
  .claude/
    rules/
      knowhow.md              ← agent pre-initialization gate
  apps/                       ← every deployable process; the only place new services get added
    server/                    today's one deployable — mcp-server + connectors/runtime +
                                indexing ingest, wired together at its composition root
      src/
        main.ts                composition root — wires port → adapter for this process
        config/                 per-module config loading (LLM_PROVIDER_*, TENANCY_*, ...)
  packages/                   ← every module from spec-modules.md's module list, one package
                                each, plus eleven listed non-module exceptions (ui/, admin/,
                                crypto/, net-guards/, lazy-load/, framing/, oidc-test-fixtures/,
                                cursor-codec/, timeouts/, secret-shapes/, injection-shapes/; knowhow-axi/, content-preview/ and text-utils/ also exist as non-module packages, documented in ADR 0007/spec-modules.md and not itemised here; before agent-notes the count word said "eleven" over a list of nine names, a pre-existing discrepancy left unwidened)
    crypto/                    non-module exception (architecture.md's own "skip ceremony for a
                                plain function with no plausible second backing technology" — no
                                domain/app/adapters split): shared AES-256-GCM buffer cipher, the
                                one low-level primitive wiki/ and connectors/webhook/ need
                                for their own module-owned secret-at-rest ciphers
    net-guards/                non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split): shared SSRF host-allowlist guard,
                                originally extracted from accounts/'s SSO issuer-host guard (SSO since removed,
                                see spec-accounts.md 2026-12-25 note); used by
                                wiki/'s Confluence export adapter (docs/plans/plan-complete-
                                wiki.md) can validate its admin-supplied Confluence base URL with
                                the same primitive rather than duplicating it
    lazy-load/                 non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split): shared "memoize an async factory,
                                never cache a rejection" primitive, extracted after embedding/'s
                                and reranking/'s xenova adapters independently reimplemented the
                                identical ONNX-pipeline lazy-load fix byte-for-byte and drifted
                                (code-review finding, fixed 2026-08-13)
    framing/                   non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split): shared 4-byte length-prefix byte-framing
                                primitive, extracted after search/'s cursor codec and reranking/'s
                                memoizing-reranker cache-key hashing independently reimplemented the
                                identical uniquely-decodable-concatenation fix and drifted
                                (code-review finding, fixed 2026-08-13)
    oidc-test-fixtures/        non-module exception (TEST-ONLY — same ceremony-skipping rule as
                                crypto/ — no domain/app/adapters split, never wired at any
                                composition root): shared mock OIDC/JWKS HTTP-server test fixture,
                                extracted after four independent, drifted hand-copied
                                implementations across identity/'s and accounts/'s integration
                                tests and apps/server's m9/m11 e2e tests (code-review finding)
    cursor-codec/              non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split): shared composite `(sortKey, id)`
                                keyset-cursor codec, extracted after llm-usage/'s and indexing/'s
                                Postgres adapters independently implemented the identical
                                base64-JSON overfetch-by-`limit+1` cursor and drifted
                                (code-review finding)
    timeouts/                  non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split): shared `withTimeout`/`TimeoutError`
                                race-against-timeout primitive, promoted out of search/'s HyDE
                                timeout helper (Phase 2)
    secret-shapes/             non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split; spec-agent-notes.md, plan-agent-notes.md
                                A18/S4, 2026-12-23): shared secret-shape pattern list (with pattern
                                names), extracted from conventions/'s secret-shapes.ts so both
                                conventions/ and agent-notes/ consume it (agent-notes/ cannot import
                                conventions/); built (plan Phase 1)
    injection-shapes/          non-module exception (same ceremony-skipping rule as crypto/ — no
                                domain/app/adapters split; plan-rag-gaps-2026-12.md (removed; see git history) A10/S5, decided
                                2026-12-25): shared prompt-injection tripwire (`foldForInjection`,
                                `INJECTION_PATTERNS`, `injectionLike`, a `matchedIds()` variant, the
                                invisible-character strip), extracted from conventions/'s
                                rules/injection.ts and normalise.ts so search/ (read-time annotation)
                                and conventions/ both consume it (search/ cannot import conventions/);
                                a leaf, not in tools/module-graph.json; built (plan-rag-gaps-2026-12.md Phase 5)
    tier1-ports/               non-module exception (same ceremony-skipping rule as crypto/; MIT, `@knowhow/tier1-ports`):
                                types for the SSO plugin handshake (`SsoPluginModule`, `SsoLoginPort`, `SsoAdminPort`,
                                `SsoPluginDeps`) plus `SSO_PLUGIN_API_VERSION`; zero dependencies, a leaf not in
                                tools/module-graph.json; `apps/server/src/bootstrap/sso-plugin.ts` loads the plugin named by
                                `KNOWHOW_SSO_PLUGIN`, `accounts/domain/sso-noop.ts` is the fail-closed default
    client/, client-py/, integrations/*  non-module client packages (ADR 0012, MIT): TS and Python clients over
                                the MCP endpoint plus n8n/LangGraph/CrewAI/LlamaIndex/OpenAI-agents adapters;
                                not in tools/module-graph.json; nothing published, see docs/tenant-guides/sdks.md
    tenancy/                   leaf: TenantResolver port + Postgres/RLS adapter
    llm-usage/                 leaf: usage/cost ledger, depends on tenancy/ plus the shared
                                cursor-codec/ non-module leaf (its Postgres adapter's cursor
                                pagination)
    identity/                  leaf: IdentityResolver port + credential adapters
    embedding/                 Embedder port + local-embedding adapter (shared: indexing + search)
    enrichment/                Enricher port (prefix-fusion, propositions, HyDE; shared)
    llm-provider/              ChatModel port + lm-studio/bedrock/vertex adapters
    reranking/                 Reranker port + local cross-encoder ONNX model adapter
                                (Xenova/ms-marco-MiniLM-L-6-v2 default, swappable via
                                RERANKING_MODEL; stage 4.5 of search/'s pipeline)
    indexing/                  chunking + ingest use cases; owns the Postgres/AGE schema
    connectors/
      runtime/                 Connector SPI, cursor state, retry/backoff, sweep-diff;
                                also owns connector_push_inbox + IngestPushEvent/
                                DeliverPushEvents for push ingestion (spec-webhook-connector.md)
      confluence/               one plugin module per source, implementing runtime's
      slack/                    Connector port; stateless
      github/
      code/
      webhook/                 (implemented — generic HTTP push receiver; implements no
                                SPI, produces IngestPushEvent calls instead; owns
                                webhook_container config)
    search/                    retrieve-then-rerank, RankingPolicy, HyDE
    mcp-server/                thin MCP tool adapter over search/app — no business logic
    reconciliation/            (decided, implemented — background peer-conflict detection;
                                owns zero tables, reads/writes indexing/'s new fact_conflicts
                                audit log via ReconciliationSource/ConflictAdmin)
    accounts/                  human users, sessions, invitations, password reset,
                                admin/member (CASL) management-plane authz; adapters/http +
                                packages/admin (below) are its transport, built; also gains
                                connectors/webhook/'s WebhookContainerAdmin + identity/'s
                                webhook-token trio as six thin management-plane wrappers
    conventions/               (plan Phases 1-5 built, wired into apps/server; deterministic codebase-conventions evidence,
                                `convention_run` (owns that one table), PublishProfile/ReconcileProfiles/PurgeProfiles; depends on
                                tenancy/, indexing/ (public read ports + DocumentIngest), enrichment/, code-analysis/;
                                spec-codebase-conventions.md, ADR 0011)
    projects/                  (Phases 2-6 built, wired into apps/server behind PROJECTS_ENABLED; accounts/ wraps its ProjectAdmin port — named projects of
                                connector sources + shared indexing policy; owns project and
                                project_source; depends on tenancy/ only, knows source types through
                                an injected SourceTypeDescriptor registry, never a connector module;
                                spec-projects.md, ADR 0010)
    wiki/                      live, human-facing browsable/searchable surface over the KB
    ui/                        (non-module exception, ADR 0003 — presentation-only React
                                component library, outside the module graph and backend build)
    admin/                     (non-module exception, ADR 0005 — tenant self-service
                                management SPA, Vite/React consuming ui/, served as a route by
                                apps/server; calls accounts/adapters/http at runtime)
  infra/                      ← new top-level directory (ADR 0006) — not apps/, not packages/,
                                no TypeScript; host configuration management only
    ansible/
      inventory.yml            groups: dogfood (localhost), managed (VPS, added Phase 7)
      playbook.yml              wires roles per group
      group_vars/all.yml        shared vars: service user, install dir, HTTP surface ports
      roles/
        docker/                 Docker Engine + daemon.json dns-search fix (idempotent)
        knowhow/                systemd unit + Doppler token + compose pull/up deploy
        ingress/                tailscale serve (dogfood) vs Caddy + Let's Encrypt (managed)
        backup/                 (managed only) nightly pg_dump, encrypt, upload, retention
        hardening/              (managed only) sshd key-only auth, ufw allowlist
```

## Environment

Env vars come from Doppler only — no `.env` files. Local dev: `just dev`
(runs `doppler run -- docker compose up`). Images: `just docker-push`.

This file will expand as the project takes shape.

<!-- synthesisui:start -->
## Design Systems (via SynthesisUI)

This project uses design system(s) brought in by the `synthesisui` CLI. **When creating or editing
components, read the system's GUIDE.md and follow it:** use only semantic tokens
(`var(--ds-color-semantic-*)`, `--ds-spacing-*`, etc.), scope the UI with `data-ds="<slug>"`,
and reuse the `.ds-*` classes. Do not use raw values outside the system's scale. **Before
creating any UI element, check the component manifest below - if it exists, use or extend
it (`synthesisui component <slug> <name>` materializes it as your code).** To review a
component, create an isolated sample page (e.g. `app/synthesisui-samples/<component>/`) - do not
apply it to real production pages unless asked.

- **KnowHow** (`knowhow`, v3) - guide: `_synthesisui/ds/knowhow/v3/GUIDE.md`
  Components (42) - USE these before creating new ones:
  - `ds-alert` - Inline message. [tone]
  - `ds-avatar` - Identity token - a sized circle showing initials (the fallback) or an image via the ds-… [size: sm|md|lg]
  - `ds-avatar-group` - Cluster of overlapping avatars.
  - `ds-badge` - Small status / label badge. [tone: danger|neutral|primary|success]
  - `ds-breadcrumb` - Trail of ancestors.
  - `ds-button` - Action button. [intent: ghost|primary|secondary]
  - `ds-card` - Surface container that groups related content. [padding: none]
  - `ds-checkbox` - Native checkbox/radio tinted to the system via accent-color.
  - `ds-chip` - Compact entity/filter token - a pill holding an avatar/icon, a label and an optional ds… [active: true]
  - `ds-count` - Notification indicator to overlay on an icon/button. [dot: true]
  - `ds-divider` - Hairline separator. [orientation: vertical]
  - `ds-empty-state` - Zero-data placeholder.
  - `ds-field` - Form field group.
  - `ds-heading` - Display heading on the system's type scale - the display family at a semibold weight. [size: lg|xl|2xl|display]
  - `ds-icon-button` - Square, label-less action for toolbars and row controls - a quieter sibling of button.
  - `ds-input` - Single-line text field - the workhorse of forms.
  - `ds-kicker` - Mono uppercase eyebrow with wide tracking - the HUD microtype that labels a section ("0… [tone: accent]
  - `ds-menu` - Dropdown/popover surface.
  - `ds-modal` - Centered dialog over a scrim.
  - `ds-navbar` - Horizontal navigation bar.
  - `ds-pagination` - Page navigation.
  - `ds-progress` - Determinate track - the fill carries the primary.
  - `ds-radio` - Native radio tinted to the system via accent-color.
  - `ds-readout` - HUD data readout - a mono tabular value over a micro uppercase label ("42s · AVG RENDER").
  - `ds-row` - Horizontal layout primitive - a centered flex row with a token `gap` (defaults to sm). [gap; justify: start|center|between|end; align: start|center|end|stretch]
  - `ds-select` - Select trigger.
  - `ds-sheet` - Off-canvas panel (drawer) for mobile nav and side detail.
  - `ds-sidebar` - App navigation rail.
  - `ds-skeleton` - Loading placeholder block.
  - `ds-slider` - Native range slider tinted to the system via accent-color.
  - `ds-stack` - Vertical layout primitive - a flex column with a token `gap` (defaults to md). [gap; align: start|center|end|stretch]
  - `ds-stat` - KPI / metric - a label over a prominent value, with an optional delta.
  - `ds-stepper` - Numeric stepper - a value flanked by minus/plus controls.
  - `ds-steps` - Step indicator for a multi-step flow (wizard/checkout/onboarding).
  - `ds-switch` - Binary toggle - the track wears the system, on flips primary. [state: on]
  - `ds-table` - Data table.
  - `ds-tabs` - Segmented control.
  - `ds-text` - Body copy on the system's type scale. [size: xs|sm|base|lg; tone: default|muted]
  - `ds-textarea` - Multi-line text field - the input's taller sibling.
  - `ds-toast` - Transient notification. [tone]
  - `ds-tooltip` - Small label bubble - inverted surface for contrast against the canvas.
  - `ds-topbar` - App top bar - brand/search on the left, actions on the right.
  Engagement blocks (5):
  - `ds-badge-level` - Level / rank badge - recognizes earned status. [tier: bronze|silver|gold]
  - `ds-leaderboard` - Leaderboard - ranks peers to motivate progress (use sparingly in B2B).
  - `ds-progress-ring` - Circular progress ring - goal completion at a glance.
  - `ds-streak` - Consecutive-day streak counter - rewards consistent return without nagging.
  - `ds-xp-bar` - Experience / level progress bar - visualizes advancement toward a goal.

_Block managed by the CLI - do not edit by hand; run `synthesisui add <slug>` to update._
<!-- synthesisui:end -->

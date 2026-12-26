# Projects & Source Onboarding — PRD

Status: **Decided** (2026-12-18; owner ratified Appendix A by instructing implementation of the whole plan; D20's one-app-per-organisation half stays open) · Owner: Andy Beak · Last updated: 2026-12-21 (Phase 8 contract added)

Converts Appendix A of the (since removed) project-onboarding plan into a spec, following
`spec-manage-confluence-index.md`'s section layout. **A plan decides nothing:** only the rows
marked **Decided** below are decided (rows ratified 2026-12-18 are marked as such); a row still
**Open** is a gate for the phase named in "Phasing". Phases 1 (the runtime seam) and 2 (the `projects/` core, unwired) are built; nothing
else in this spec is. Extends `spec-connectors.md` ("Configuration") and `spec-webhook-connector.md` ("Container
config — DB-backed, management-plane-managed", the precedent this generalizes); builds on
`spec-indexing.md` "Container indexing policy" (Piece 1, built) and `spec-connector-health.md` /
`docs/adr/0005` for the admin UI. Implements within `docs/rules/architecture.md`; module decision in
`docs/adr/0010-projects-module.md`.

**There is no earlier PRD.** The `prd-create` interview was paused after two answers (project =
named group of connector sources; code-repo acquisition). `prd-review` has not been run on this
spec yet (Phase 0 deliverable).

## Problem & Goal

**Problem.** Today a tenant's connector sources exist only as operator-authored
`CONNECTORS_*_INSTANCES` env JSON read at boot (`spec-connectors.md` "Configuration"). A tenant admin
cannot add a repo, a Confluence space or a Slack channel without shell access and a restart, and
cannot say, in one place, "this group of sources is the `chaptered` project and its content must never
go to an LLM". The privacy control that exists (Piece 1's per-container indexing policy) is keyed by
`(tenant, source, container_key)` and has no notion of a group.

**Goal.** An admin adds a **named project** in the admin UI. A project owns one or more connector
sources (e.g. a git repo + a Confluence space + a Slack channel) plus one shared **indexing policy**
(does content go to an LLM, which enrichment layers run). A source may narrow that policy. New sources
sync with no restart. The Review step states unambiguously whether content will be sent to an LLM.

**Non-goals** are under Scope / Out of scope.

## Scope

### In scope

- New **`projects/` module** (project aggregate, source membership, project policy, source-type
  descriptor registry), RLS-scoped Postgres storage (ADR 0010).
- A **`ConnectorInstanceSource` port** in `connectors/runtime` so instances/containers can come from
  the DB at runtime, plus a per-call `CodeContainerResolver` in `connectors/code` (Phase 1; amends
  `spec-connectors.md`).
- v1 source type **`code`**, from operator-allowed per-tenant root directories and from **GitHub repos
  knowhow clones and keeps updated** (GitHub App via manifest flow; pasted fine-grained token as
  fallback; key-vault seam).
- `accounts/app` wrappers, a CASL `Project` subject (admin manage, member read), HTTP routes, and the
  `packages/admin` Projects screens.
- The **project policy tier** in Piece 1's resolver, failing closed.
- Lifecycle: disable, delete, explicit opt-in purge.
- Later, separately gated (Phase 8): credentialed Confluence/Slack/GitHub sources.

### Out of scope (follow-ups, not rejections)

- Hosts other than github.com; a key vault (the seam is built, no vault adapter); GitHub webhooks
  (repos are fetched on the sync interval); auto-importing env-declared instances; non-policy connector
  tuning beyond `scopes`/`trust_tier`/`sensitivity`/`include`/`exclude`; per-project billing or limits
  (licensing never gates ingestion); un-sending data already sent to an LLM and auto-deleting derived
  enrichment when LLM is turned off; cross-replica config push beyond a bounded TTL; project as a
  search filter.

## Requirements

- **R1.** An admin can create, rename, list, edit, disable and delete a project; a member can read.
  Mutations are `manage Project` (admin) via the existing session + CSRF.
- **R2.** A project has >=1 sources. `code` sources name a repo from an allowed root or a GitHub repo;
  each carries `scopes`, `trust_tier`, `sensitivity` and, for code, `include`/`exclude` globs.
- **R3.** A project has an indexing policy (`llmEnrichment`, `layer2Enabled`, `layer4Enabled`). The
  wizard requires an explicit LLM choice, pre-filled from the tenant default (D9).
- **R4.** Effective policy is container override > project > tenant default > source default (D13); a
  container override may only narrow the project (D15).
- **R5.** Content of a container whose effective policy is "no LLM" never reaches an LLM, whatever the
  order of policy edits, syncs and flag changes; a policy lookup failure fails closed.
- **R6.** A source created while the server runs begins syncing within `tick + TTL` with no restart;
  env-declared instances win on `(tenant, source, containerKey)` collision, and a shadowed source is
  shown, never silently dropped.
- **R7.** Every source shows a per-source status (`pending_first_sync | syncing | healthy | failing |
  quarantined | shadowed | runtime_disabled`) as text, not colour alone.
- **R8.** Delete retains indexed data by default; purge is a separate, explicit, irreversible,
  resumable opt-in (D11).
- **R9.** Secrets are write-only: never in a response, log line, error or DTO; sealed at rest bound to
  tenant and record (Phase 7A).
- **R10.** A GitHub installation is bound only to a tenant that proved it owns it.
- **R11.** Existing env-declared behaviour is unchanged; flag off restores env-only behaviour.

## Non-Functional Requirements

### Performance, Reliability, Scale

- Runtime re-reads its instance source each tick; the DB-backed source caches with a TTL (default 30 s,
  `PROJECTS_INSTANCE_CACHE_TTL_MS`) and invalidates in-process on project writes (D7).
- A failing `ConnectorInstanceSource.list()` keeps the last good list; before any successful read the
  runtime runs on env instances only, never an empty list (architecture rule 12).
- Soft per-tenant project/source ceilings (generous, configurable) bound sync load (S7).
- Discovery endpoint: depth/count/time caps plus rate limit.

### Security

Controls per the plan's Security review S1-S12: allowed-roots allowlist with `realpath` and symlink
rejection and **revalidation at sync time** (S1); git hardening before DB-created sources can point at
repos the app did not create (S2); per-tenant roots, no local paths on managed multi-tenant hosting
(S3); one authorization point in `accounts/app` (S4); sealed, write-only, rotatable secrets, with the
honest limit that sealing protects a stolen database, not a compromised running server (S5); SSRF via
`net-guards` (S6); resource caps (S7); fail-closed policy and policy-before-visibility creation order
(S8); ref/branch validation and `--` separators (S10); installation-ownership proof and single-use
`state` (S11); github.com only, no redirects/submodules, token outside URL/config/argv (S12).

### Observability

Counters and gauges per phase (see plan: `projects_created_total`, `projects_source_rejected_total`,
`projects_runtime_active_sources`, `projects_instance_source_refresh_failures_total`,
`projects_policy_lookup_failures_total`, `indexing_llm_skipped_by_policy_total{tier}`,
`connectors_runtime_instance_source_errors_total`, and the 7A-7D set). The repo has no audit-log
capability (`spec-licensing.md` note, 2026-09-08), so `project_created` / `project_policy_changed`
structured log lines (actor, tenant, project, previous -> new policy) are the closest available record;
this spec says so rather than implying an audit trail.

### Privacy / Compliance

The feature's purpose. Residual, stated in the UI: data already sent to an LLM cannot be recalled, and
previously derived enrichment is not auto-deleted when LLM is turned off (D12).

### Rollout & Release Safety

Additive only (new module, tables, routes, nav item, optional env vars: `PROJECTS_ENABLED`,
`CONNECTORS_CODE_ROOTS`, `PROJECTS_INSTANCE_CACHE_TTL_MS`, later `PROJECTS_CREDENTIAL_ENCRYPTION_KEY`,
`PROJECTS_CREDENTIAL_PREVIOUS_KEYS`, `PROJECTS_GITHUB_ENABLED`). `PROJECTS_ENABLED` is default-off
(`=== "true"`, A5). Phase 1 ships and soaks alone. **The project-tier policy lookup is not gated by
`PROJECTS_ENABLED`** (flag-off must never let a project-owned container fall to an LLM-on default).

## UX & Design

**Built (Phase 7; GitHub stays disabled until 7B; no add/remove-source on the detail screen yet, the nav item is hidden when `GET /session` reports `projectsEnabled: false`, and the screen still shows a "not enabled" notice on a 404).** `packages/admin/src/screens/projects/`: `ProjectsScreen` (list), `AddProjectWizard` (1 Name, 2 Sources,
3 Source config, 4 Indexing, 5 Review & create; `ds-steps`), `ProjectDetailScreen` (edit, per-source
override, disable, delete with purge confirm, "Sync now"). Reuse `@knowhow/ui` and the loading / empty /
error-retry / success-toast conventions of `ConnectorsScreen.tsx`; status badges carry text; wizard
focus management, `aria-live` results, error summary with field links, keyboard-only completion,
contrast tests, responsive to phone width. Confluence/Slack/GitHub-connector types show disabled "coming
soon" until Phase 8 (Phase 8E enables each radio when `GET /session` reports it in `credentialedSources`). The wizard offers local folders only until Phase 7B adds "GitHub" and 7D its token
field. No new `@knowhow/ui` component unless a gap is proven; no new browser-test framework (the e2e is
API-level).

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak. **Owner sign-off** on D1, D3, D4, D5, D9, D12, D15,
  D16-D21 recorded 2026-12-18 (ratified by the owner instructing implementation of the whole plan),
  except D20's one-app-per-organisation half, which stays open until before Phase 7B.
- **Engineering sign-off:** owners of `connectors/runtime`, `connectors/code`, `indexing` (Phase 4),
  `accounts`, `crypto`, `packages/admin`.
- **Review gate:** `prd-review` on this spec (not yet run; owner sign-off does not wait on it).
- Design, QA, legal: no dedicated function; the design-system conformance requirements, the testing
  pyramid and the privacy section above are the checkable substitutes.

## Decisions

Status vocabulary: **Decided** = owner decision recorded; **Decided (ratified 2026-12-18)** = the
plan's assumption, ratified when the owner instructed implementation of the whole plan; **Open** =
still genuinely undecided (D20, one app per organisation only).

| # | Decision | Status | Notes |
|---|---|---|---|
| D0 | A **project** is a named group of >=1 connector sources with a shared indexing policy; a source may override it | **Decided** (user, 2026-11-24) | |
| D1 | `projects/` is a **new module**, not part of `connectors/runtime` or `accounts/` | **Decided** (ratified 2026-12-18) | Rule 6. ADR 0010. |
| D2 | Admin-UI editable; webhook-style management plane (accounts wrappers, CASL admin, write-time validation) | **Decided** (user, "editable in the admin ui") | Mechanism follows the webhook precedent. |
| D3 | v1 source types: `code` only; Confluence/Slack/GitHub connectors in Phase 8 | **Decided** (ratified 2026-12-18); **closed by Phase 8 (built 2026-12-21, behind `PROJECTS_CREDENTIALED_SOURCES_ENABLED`, not verified live)** | Code needs no credentials, which defers the secret store (GitHub-hosted *code* repos are D4/D16). |
| D4 | Code repos come from operator-configured **per-tenant allowed roots** (`CONNECTORS_CODE_ROOTS`) **or from GitHub**, cloned by knowhow; no local-path sources on managed multi-tenant hosting | **Decided** (ratified 2026-12-18) | The plan records the GitHub half as user-decided 2026-12-16; the roots half is an assumption. Per-tenant roots are new in this plan (S3). |
| D5 | Runtime config via a new `ConnectorInstanceSource` port; env + DB composite | **Decided** (ratified 2026-12-18) | Rejected: restart-on-change (defeats the goal); direct DB read in runtime (breaks rule 11). |
| D6 | Credentialed sources use AES-256-GCM at rest, write-only, own key env var | **Decided** (ratified 2026-12-18) | Precedent: `WebhookSigningSecretCipher` (and the SSO `OidcClientSecretCipher`, removed 2026-12-25 with SSO). |
| D7 | Config changes propagate within a bounded TTL (default 30 s); no cross-replica push | **Decided** (ratified 2026-12-18) | Single process today (`spec-modules.md`). |
| D8 | Coexistence: env instances keep working and **win** on collision; no auto-import | **Decided** (ratified 2026-12-18) | |
| D9 | New-project LLM control is a required explicit choice, pre-filled from the tenant default | **Decided** (ratified 2026-12-18) | Depends on Piece 1's tenant default (built: absent row = `true`; privacy-safe pre-fill "off" therefore needs the wizard to default off explicitly, see Piece 1 verification). |
| D10 | No project/source caps tied to licensing; ingestion is never license-gated | **Decided** (ratified 2026-12-18) | Soft per-tenant ceilings for abuse only (S7). |
| D11 | Delete retains indexed data; purge is explicit opt-in and irreversible | **Decided** (ratified 2026-12-18) | Webhook "Privacy & data handling" precedent. |
| D12 | Turning LLM off applies to future ingests; derived enrichment is not auto-deleted; re-index optional via `TriggerFullSync` | **Decided** (ratified 2026-12-18) | The UI states this plainly. |
| D13 | Policy precedence: container override > project > tenant default > source default | **Decided** (user / Piece 1 contract) | See Piece 1 verification: the pure resolver already carries the slot. |
| D14 | DB-created sources use `project-<projectId>-<source>` instance keys | **Decided** (ratified 2026-12-18) | Sequencing assumption A3. |
| D15 | A container-level override may only **narrow** the project policy, never re-enable | **Decided** (ratified 2026-12-18) | Mirrors `spec-fact-context.md` axis 6. Needs a resolver change (below). |
| D16 | GitHub access through a **GitHub App** registered by manifest flow; 1-hour, single-repo, read-only tokens | **Decided** (user, 2026-12-16) | Phase 7B. |
| D17 | A pasted **fine-grained** token is the fallback | **Decided** (user, 2026-12-16) | Phase 7D; may ship after 7B. |
| D18 | A **key vault** comes later; v1 uses an env-var key behind `SecretProtector` and `AppJwtSigner` | **Decided** (user, 2026-12-16) | Which vault is open. |
| D19 | github.com only in v1 | **Decided** (ratified 2026-12-18) | |
| D20 | A tenant can connect several GitHub organisations; each gets its own private app | Several organisations: **Decided** (user, 2026-12-16). One private app per organisation: **Open**, confirm before Phase 7B | The plan records "several organisations" as user-decided 2026-12-16; "one private app per organisation" is the assumption (alternative: one public app, fewer keys but one key reaches every organisation). Confirm before Phase 7B. |
| D21 | GitHub repos are part of v1 and ship with the Projects screens | **Decided** (ratified 2026-12-18) | Without it onboarding still needs shell access. |

### Narrative decisions

1. **Module (D1).** `projects/` depends on `tenancy/` (plus `crypto/` from 7A) and on no connector
   module; source-type knowledge arrives through an injected `SourceTypeDescriptor` registry. See ADR
   0010 and the `spec-modules.md` amendment of 2026-12-17.
2. **Runtime seam (D5).** `connectors/runtime` owns the consumer-side `ConnectorInstanceSource` port
   (`list(): Promise<readonly ConnectorInstanceConfig[]>`, plain data, last-good on failure). The
   composition root supplies a `CompositeConnectorInstanceSource` (env + `projects/` adapter, env wins).
   `connectors/code` gains a per-call `CodeContainerResolver`. The `Connector` SPI is unchanged.
3. **Data ownership.** `projects/` solely owns `project` and `project_source` (RLS verbatim per
   `spec-tenancy.md`). A source's per-container policy override lives in Piece 1's
   `container_indexing_policy` (indexing-owned), written only through its admin port.
4. **Policy tier (D13, D15).** Specified under "Piece 1 verification" because the existing code
   constrains the design.
5. **Lifecycle (D11).** `DeleteProject` retains data; `PurgeProjectData` (deferrable) enumerates and
   deletes through `indexing/`'s `listDocumentRefs`/`listCodeContainerFiles`/`DeleteDocument`;
   `connectors/runtime` gains `ForgetContainerSyncState`.

## Piece 1 verification (Phase 0 deliverable, checked 2026-12-17 against code)

Checked `spec-indexing.md` "Container indexing policy" and `packages/indexing/src` (domain
`container-indexing-policy.ts`, `ports.ts`, app `resolve-indexing-policy.ts`, adapter
`pg-container-indexing-policy-store.ts`). **Result: Piece 1 matches the plan's headline contract but
does not yet expose a usable project tier. Phase 4 must widen it, and the widening is larger than the
plan's "additive resolver argument".**

Matches the plan:

- The pure `resolveEffectivePolicy` already has an optional `project` layer between `container` and
  `tenant`, in the plan's order. `spec-indexing.md` records the project tier as "reserved for Piece 2".
- Fail closed is built: `resolveIndexingPolicy` catches any resolver throw/timeout (5 s), returns
  `{llmEnrichment:false, layer2:false, layer4:false}`, stamps the document off and never dedup-stamps it.
- The admin port (`ContainerIndexingPolicyAdmin`: `get/list/set/delete/...TenantDefault`) is what the
  plan assumes Phase 4/5/6 call. `set` merges and returns `stampsPending`; `delete` exists.
- Container key normalisation (`normalizeContainerKey`: trim, blank = none) is the one to reuse for
  project source keys.

Gaps Phase 4 must close (record: **Phase 4 widens the resolver, and more**):

1. **Resolver port has no project input.** `ContainerIndexingPolicyResolver.resolve({tenantId, source,
   containerKey, language})` and the Postgres `RESOLVE_SQL` (container row + tenant default + layer
   config, one statement, never cached) know nothing of projects. Phase 4 widens it additively, as the
   plan says (mirrors the 2026-09-07 language widening). Design constraint: `projects/` data must not be
   read inside indexing's SQL (rule 11) nor inside one transaction with another module's call (rule 9),
   so the adapter consults the `ProjectPolicyLookup` port in a separate call and merges in the pure
   resolver; a lookup throw reaches `resolveIndexingPolicy` and fails closed.
2. **Narrow-only (D15) is not supported.** `resolveEffectivePolicy` is plain first-defined-wins, so a
   container `llmEnrichment=true` beats a project `false` today. Phase 4 adds the narrow-only rule for
   containers that a project owns (container rows for non-project containers keep plain-override
   semantics), as a pure-domain change with table-driven tests.
3. **The persisted stamp has no project tier (not mentioned by the plan).** `documents.llm_enrichment`
   is what RAPTOR, community summaries, reconciliation and wiki synthesis read, and it is computed in SQL
   from the container row and tenant default only: `UPSERT_DOCUMENT_SQL`'s write guard
   (`COALESCE(container, tenant default, true)`), `STAMP_BATCH_SQL`, and `STAMP_TENANT_DEFAULT_BATCH_SQL`
   (which re-stamps every document with no container policy row, so `setTenantDefault(true)` would flip
   a project-off container's documents to `true` for the batch jobs). Likewise `delete` re-stamps to the
   tenant default. Phase 4 must make stamping project-aware (or materialise the project tier as container
   rows through the admin port), and project policy edits must re-stamp. This is the highest-risk part
   of Phase 4; the `Laws` row for Phase 4 and the e2e must cover the batch jobs, not only `enrichChunk`.
   **Closed (2026-12-18):** `ContainerIndexingPolicyAdmin.restamp` re-stamps one container to its
   effective policy without writing a row (off strictly in one tx, on in budgeted batches).
   `ProjectAdmin.update` calls it for every source on every policy-bearing edit (not only a detected
   change, so a re-save resumes a failed run; a failure rejects the update, the policy row is already
   committed so new ingests are protected). D12 clarified: the persisted stamp follows the project policy on
   edit and is preserved on removal (`delete(..., {restamp:false})` from `removeSource`/`delete`, so
   removing an LLM-off project never widens its kept documents to the tenant default); derived
   enrichment is still not deleted. Residual: after removal the container is no longer project-owned, so a
   later `setTenantDefault(true)` re-stamps it on.
4. **Clear-on-create via `delete` is unsafe in order.** The plan clears a pre-existing container row
   through the admin port, but `delete` re-stamps to the tenant default (possibly on). The project's
   policy must be visible to stamping before the clear, or the clear must be a stamp-preserving variant.
5. **Plan reference drift, no behavioural effect:** the plan cites `index-document.ts:141` as a
   degrade-to-default site; policy resolution there is already fail-closed (the degrade-to-default
   wording describes the replaced pre-Piece-1 code). The "five runtime use cases" line numbers in Phase 1
   are approximate (`sync-container.ts` consumes `deps.instances` at line 372, not 364).

## Phasing

Per the plan: 0 ratify (this spec, ADR 0010, `spec-modules.md`, `documentation_index.md`) -> 1 runtime
seam (pure refactor, soaks alone) -> 2 `projects/` core -> 3 runtime wiring + per-source runtime status (built 2026-12-18) ->
4 project policy tier (parallel to 3; see verification above) -> 5 management plane -> 6 lifecycle -> 7
admin UI -> 7A secret protection -> 7B GitHub App -> 7C clone and mirror -> 7D pasted token (cuttable)
-> 8 credentialed sources. Phases 5 -> 6 -> 7 are strictly ordered; 7A-7D ship behind
`PROJECTS_GITHUB_ENABLED`. Every phase from 1 identifies, implements and proves-can-fail its laws
(`laws/`), starting from the plan's "Laws" table.

### Management plane contract (Phase 5, built 2026-12-18)

Final HTTP contract, authorization and error taxonomy: `spec-accounts.md` "Amendment (2026-12-18): Projects management
plane". In short: `/api/accounts/projects*` and `/project-repo-candidates`; `read Project` for members, `manage Project`
(admin) for every mutation and for repo discovery; 404 for every route while `PROJECTS_ENABLED` is off; `project_created` /
`project_policy_changed` / `project_disabled` log lines carry actor, tenant, project and previous -> new policy (a log
line, not an audit trail). Laws: `laws/projects-management-authz.test.ts` (no action by a member changes a project; no
tenant changes another's).

### Credentialed sources contract (Phase 8, built 2026-12-21, default off)

Plan: `docs/plans/plan-projects-phase8.md`. Source types `confluence`, `slack` and `github` (the issues/PRs connector with
container key `owner/repo`, not the Phase 7 `code` + `origin: "github"` mirror), each with a pasted per-source credential
(config field `token`) sealed by `SecretProtector` under its own `SecretKind` and AAD (`confluence_api_token`,
`slack_bot_token`, `github_issues_token`), so one kind's ciphertext never opens as another.

- **Flag:** `PROJECTS_CREDENTIALED_SOURCES_ENABLED` (literal `true`; needs `PROJECTS_ENABLED` and the projects credential key; boot
  fails otherwise). Off: no descriptor is registered, `credentialedSources` on `GET /session` is all false, the wizard radios stay
  "coming soon", and behaviour is the pre-Phase-8 one. Stored rows and purgers outlive the flag.
- **Write-only credential:** no response, DTO, log or audit line carries a token; the DTO exposes only `hasCredential`. On update a
  blank token keeps the stored secret only when the target (Confluence `baseUrl`/`email`, Slack channel, GitHub `repo`) is unchanged;
  a changed target requires a new token (the token must not be redirected to another host).
- **Resolver seam:** each connector takes a per-call credential resolver beside the env array form (`spec-connectors.md`
  amendment 2026-12-21); a project-built instance opens its secret per call. Env-declared instances are unchanged.
- **Egress guard:** project-built Confluence instances use a guarded fetch (https only, private/loopback/multicast refused unless
  `PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK`, link-local and metadata always refused, no redirects, 10 MiB cap). Slack and GitHub
  always talk to their fixed API hosts.
- **Probe:** create/update validate the credential with a read-only call; failures give a generic message (no host or timing detail)
  and are rate limited per tenant (20 per minute, in memory; over the limit answers `unreachable`).
- **Purge:** each type has a prefix-scoped `SourceDocumentPurger` over `indexing/`'s ports; project removal and `purge` behave as in
  the Lifecycle contract. Known gap: `connector_document_status` rows of purged Confluence pages are not removed.
- **Closed decisions (plan defaults, owner sign-off outstanding):** per-source credential (D2), pasted fine-grained token for GitHub
  issues (D4), the existing credential key (D5), private networks refused by default (D7), one flag (D6), one Confluence site per
  space key per tenant (A7), Slack public and invited private channels only, never DMs, no Atlassian personal spaces.
- **Laws:** `laws/projects-credentialed-{confidentiality,confluence,github}.test.ts`, each proven able to fail by mutation. Not
  written: the DB isolation law and the purge-law/authz-law extensions. The `m29` e2e and per-connector fake-server integration tests
  are not written either.

**Operator checklist for the first live run (none of this is verified against a real service):**
1. Confluence: Cloud (Basic auth, email + API token) versus Data Center (Bearer personal access token); CQL on both; whether the
   guarded fetch's no-redirect rule breaks a site that redirects its canonical host.
2. Slack: the bot token needs `channels:read`, `channels:history` (plus `groups:read`, `groups:history` for invited private
   channels); confirm `conversations.history` rate limits (Tier 3 for non-Marketplace apps may be far lower) against the schedule.
3. GitHub issues: the fine-grained token needs read access to Issues and Pull requests on the one repo; confirm issues pagination
   and the shape of a 403 rate-limit response (primary versus secondary) so the retry classification is right.
4. After a first sync, run a purge on a throwaway project and check that no document or secret row remains.

### Lifecycle contract (Phase 6, built 2026-12-18)

- `ProjectAdmin.delete(tenantId, projectId, { purge? })` removes the project and its sources (cascade). **Indexed data stays**
  unless `purge` (D11). A purge runs first: the project is disabled (the write invalidates this process's instance cache at once, and
  `SyncContainer` re-reads the container before every document write and aborts the run if it is gone or re-keyed to another
  tenant, so an in-flight sync stops writing; other replicas converge within the instance-cache TTL, D7. The residual is one
  write already past its check, or another replica's sync inside its TTL, which a repeat purge removes), then each source's `SourceDocumentPurger`
  deletes its documents, then the rows go. A failed purge leaves the project in place, so re-running resumes (each run lists what
  is left). `ProjectAdmin.purge` is the same purge without the delete; it leaves the project disabled.
- A purger is a `projects/`-owned port (`SourceDocumentPurger`), one per source type, built at the composition root over
  `indexing/`'s ports only (rule 11): for `code`, `DocumentStore.listCodeContainerFiles` to enumerate and `DeleteDocument` to
  delete. Code documents are keyed by repo label + branch, not container key, so a source whose label+branch is shared with
  another project's source, or with an env-declared container, is **skipped and reported** (`sourcesSkipped`), never purged.
  A source type with no purger is skipped the same way (Phase 8 added `confluence`, `slack` and `github` purgers).
- On source removal and on delete, the source's container policy row is deleted (`ContainerPolicyClearer`) and its
  `connector_sync_state` row is forgotten (`SyncStateForgetter`, backed by `connectors/runtime`'s `ForgetContainerSyncState`),
  so no stale override or failing health row outlives it. Both run after the commit and are logged (`project_cleanup_failed`),
  not thrown, on failure: the removal stands and a leftover override can only narrow (D15).
- Routes: `DELETE /projects/{id}` (data retained), `DELETE /projects/{id}?purge=true`, `POST /projects/{id}/purge`
  (`spec-accounts.md`); log lines `project_deleted{purged}` and `project_purged`. Counters `projects_deleted_total{purged}`,
  `projects_purge_documents_total`. Purge is not reversible; only the nightly backup (`docs/ops/hosting.md`) recovers it.
- Laws: `laws/projects-lifecycle.test.ts` (a purge deletes that project's documents and no others, safe to repeat and to
  crash part way; delete without purge removes none; no sync state lingers), and `laws/projects-management-authz.test.ts`
  now covers delete and purge. Not covered yet: the lifecycle law over the real Postgres store (`laws/db/`).

### GitHub sources contract (Phases 7A-7D, built 2026-12-18)

All behind `PROJECTS_GITHUB_ENABLED` (GitHub App) and `PROJECTS_GITHUB_PAT_ENABLED` (pasted token), both default off; with both off no key is read, no route exists and no table is touched. Boot fails if a flag is on without `PROJECTS_ENABLED`, `PROJECTS_CREDENTIAL_ENCRYPTION_KEY` and `PROJECTS_MIRROR_ROOT`.

- **7A, secret protection.** `projects/` owns two ports: `SecretProtector` (`seal`/`open`/`currentKeyId`) and `AppJwtSigner` (signs with an app key it opens itself; it takes a `{tenantId, connectionId}` ref, a deviation from the plan, because there is one app per organisation). The AES-256-GCM adapter binds every value to its context with AAD `JSON.stringify([tenantId, recordId, kind])`, so a value copied to another row, tenant or kind does not open. `@knowhow/crypto`'s cipher gained an optional `aad` argument; without it the byte format is unchanged. A sealed value is `{keyId, ciphertext}`; `keyId` is the first 8 hex of the key's SHA-256. `PROJECTS_CREDENTIAL_PREVIOUS_KEYS` lets old values open during a rotation; `RewrapSecrets` (CLI: `pnpm rewrap:project-secrets`) re-seals every row under the current key, with compare-and-set per row, so it is idempotent and safe to interrupt. A vault later is another `SecretProtector` adapter and the same job. No vault adapter is built.
- **7B, GitHub App via the manifest flow.** One private app per organisation or user account (D20, confirmed in code, not on real GitHub). Permissions exactly `contents:read` and `metadata:read`, no events, inactive webhook. Tables (RLS enabled and forced): `github_connection` (sealed key and client secret, `installation_id`, a global unique index so one installation binds to one connection in the whole system), `github_connect_state` (SHA-256 of a random state, session-bound, single-use, expiring, consumed with one atomic `DELETE ... RETURNING`), `project_source_secret` (below). Ownership proof: the OAuth code is exchanged, the installation id must be in `/user/installations`, then the user token is discarded. Each fetch mints an installation token narrowed to one repository with `contents:read`; it lives in memory only. A 404/401 on that mint marks the connection `revoked`, the sources show it, nothing is deleted. Routes (admin-only, `manage Project`, audited, 404 while both flags are off; no response carries a secret): `GET /api/accounts/github/connections` (also says which paths are on), `POST .../connections/start`, `GET .../manifest-callback`, `GET .../setup-callback`, `DELETE .../connections/{id}`, `GET .../connections/{id}/repositories`. The callbacks are GET navigations from GitHub, protected by the session-bound single-use `state`, and redirect to fixed `/admin/projects?github=...` URLs. Management routes keep the existing no-CSRF-token posture (SameSite=Lax session cookie). Errors: 409 `github_connection_revoked`, 502 `github_unavailable`. `ProjectSourceDto` gains `mirror?`. (`spec-accounts.md` is unchanged for the same reason.)
- **7C, mirror.** `connectors/code` gains the `RepoMirror` port (`ensureUpToDate`, `remove`) and `GitRepoMirror` adapter: a bare clone at `<PROJECTS_MIRROR_ROOT>/<tenantId>/<sourceId>.git`, read by the `code` connector through `GitCli`; the credential arrives through a `MirrorCredentials` port so `connectors/code` never imports `projects/`. The token reaches git only via `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` environment (an origin-scoped `http.extraheader`), never in a URL, argv or `.git/config`; the child environment is built from scratch; hardening flags on every call (no hooks, fsmonitor, submodules, redirects or credential helper; https only); github.com only. Clone to a temp dir then rename. A failed fetch serves the last good copy and says why (`stale`, `fetchedAt`); an auth refusal fails the source visibly. Only a refused credential counts as `auth` (`MirrorAuthRefusedError`: revoked installation, unreadable secret, GitHub 401/404, mapped in the composition root); a GitHub 5xx or DB blip is `network` and keeps serving the last good copy. A fetch that leaves the repo over the size cap removes it (git cannot undo a fetch). Per-repo and per-tenant byte quotas, timeout, concurrency limit, per-mirror serialisation, minimum fetch interval. Removing a source deletes its mirror. (`spec-connectors.md` is unchanged: the mirror sits in front of an unchanged connector.) A GitHub source is `source = "code"` with `config.origin = "github"`, so the `code` connector, `CodeSourceDescriptor` (which delegates to `GithubRepoSourceDescriptor`) and the runtime need no new source type.
- **7D, pasted token.** Fine-grained tokens only (`github_pat_...`; `ghp_`, `gho_`, `ghu_`, `ghs_` are refused). The token is checked live against the repository when it is added. It is sealed bound to the new source's id (ids are generated before insert so the AAD can name it), stored in `project_source_secret` (FK cascade: deleting the source deletes the token), and is never in `config`, any response, log or error. A blank token on update keeps the stored one, only for the same repository. The expiry from GitHub's `github-authentication-token-expiration` header is stored in non-secret `config.patExpiresAt` and drives the `projects_pat_expiring` gauge and a warning.
- **Observability.** `projects_github_token_requests_total{outcome}`, `projects_mirror_fetch_total{outcome}`, `projects_mirror_bytes{tenant}`, `projects_secret_open_failures_total{kind}`, `projects_pat_expiring`. Mirror freshness and the plain failure reason are on the source's status row (`mirror`), shown in the project detail screen.
- **Not verified against real GitHub.** Everything above was tested against fake HTTP servers and a local `git http-backend`. Real-GitHub behaviour (manifest redirect on a tailnet host, `/user/installations` paging, the token-expiry header, rate limits) is unverified until a first live run.
- **Operator checklist for the first live run (nothing below is proven).** (1) *Manifest redirect on a tailnet host:* GitHub redirects the admin's **browser** to `redirect_url`, so a tailnet-only `PROJECTS_GITHUB_PUBLIC_BASE_URL` should work if that browser is on the tailnet; GitHub's docs do not say either way. Connect once and confirm the callback lands. (2) *`GET /user/installations`:* `FetchGithubApi` pages with `per_page=100` up to 10 pages and reads `installations[].id`; check a user with many installations. (3) *PAT expiry:* the `github-authentication-token-expiration` header is optional here; when absent the source has no expiry warning rather than failing. (4) *Rate limits:* a 403 with `x-ratelimit-remaining: 0` or a 429 is reported as `rate_limited`, never retried inside one call. Each item has a fake-server test for the shape assumed, not for GitHub's actual behaviour.
- **Rewrap tool.** `pnpm rewrap:project-secrets` needs only `PROJECTS_CREDENTIAL_ENCRYPTION_KEY` (and `..._PREVIOUS_KEYS` while rotating); it needs no mirror volume or public URL. It reaches tenants on the default pool only, because the server's pool map holds no other (`buildTenantPoolMap`). A tenant that resolves to a dedicated `db_target`, or is suspended or offboarding, is counted in `skippedTenants` and the exit code is 3 (2 if a row failed), so a rotation is never read as complete while an old key may still be the only one that opens something. Keep the old key in `PROJECTS_CREDENTIAL_PREVIOUS_KEYS` until a run exits 0. Run against a real Postgres on 2026-12-18: rows moved from the old to the new `keyId`, a second run changed nothing, and a `db_target` tenant was skipped with exit 3.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`: unit majority, one integration per adapter against a dedicated test
DB (rule 10, `tools/assert-safe-test-postgres.ts`), few e2e. Key scenarios: `validateRepoPath` table
(`..`, symlink out/in, sibling-prefix `/srv/repos2`, NUL, relative, trailing slash); hostile branch refs;
concurrent create of one container key -> exactly one wins; RLS isolation; env-vs-DB collision and
`shadowed`; TTL with a fake clock; flag-off equivalence; four-tier precedence incl. narrow-only;
lookup failure -> zero LLM calls; source not visible before its policy exists; **batch jobs (RAPTOR,
communities, reconciliation, wiki) skip project-off documents after a tenant-default flip**; purge
deletes only the project's documents and is repeatable; no secret in any response or log; spoofed
`installation_id` and replayed `state` rejected; token absent from argv, URL and `.git/config`; admin
creates a project over HTTP with LLM off -> sync -> zero LLM calls.

## Open items for validation

- Confirm D20's one-private-app-per-organisation half before Phase 7B; run `prd-review`.
- Phase 4's stamping design (verification gap 3): project-aware stamp SQL vs materialised container
  rows. Decide in Phase 4, with owner review, before UI promises the privacy guarantee.
- Whether `PurgeProjectData` ships in v1 (deferrable).
- A tailnet-only GitHub App redirect URL: unverified; check on the dogfood host before 7B.
- Whether the plan's D9 "pre-fill from tenant default (privacy-safe: off)" is consistent: Piece 1's
  tenant default is `true` when no row exists, so the wizard must explicitly default to off.

## Required amendments to other specs

Applied in Phase 0 (2026-12-17): `spec-modules.md` (module list, dependency graph, data ownership,
composition root, runtime's new port) and `documentation_index.md`. Outstanding, land with the phase
that introduces the change: `spec-connectors.md` (Phase 1, "Configuration" / instance source),
`spec-indexing.md` (Phase 4, precedence table, project-aware stamping, fail-closed), `spec-accounts.md`
(Phase 5, wrappers/CASL/routes; applied 2026-12-18), `docs/ops/hosting.md` (flag-off runbook), `knowhow/CLAUDE.md` module
tree and `spec-self-hosted.md` if new env vars ship in images.

## Decision log

- 2026-11-24: D0 decided by the owner (project = named group of connector sources; policy per project,
  source may override); D13 precedence agreed as the Piece 1 contract; D2 (admin-UI editable).
- 2026-12-16: owner asked for remote GitHub repos in v1 and a key vault later: D16, D17, D18 decided;
  several GitHub organisations and GitHub repos recorded (D4, D20 parts).
- 2026-12-17: spec drafted from Appendix A, status Proposed. Piece 1 verified against code (see above):
  Phase 4 must widen the resolver, add narrow-only, and make stamping project-aware. ADR 0010 number
  chosen (0009 was used by a since-removed ADR, never reuse it). No row beyond D0/D2/D13/D16/D17/D18 is
  decided; owner sign-off outstanding.
- 2026-12-18: owner ratified Appendix A (D1, D3, D4, D5-D12, D14, D15, D19, D21) by instructing
  implementation of the whole plan. Still open: D20's one-private-app-per-organisation half (confirm
  before Phase 7B). Phase 1 (runtime `ConnectorInstanceSource` seam) implemented. Phase 4 widening of
  the resolver port, narrow-only rule and `documents.llm_enrichment` stamp (see Piece 1 verification)
  remains required.
- 2026-12-18: Phase 2 implemented: `packages/projects/` (domain/app/adapters, `project` + `project_source`
  with RLS in migration `0001_create_project.sql`, `ProjectAdminService` use cases, `code` descriptor,
  `validateRepoPath`, branch validation, key derivation), `CodeGitRepoDiscovery` and git hardening in
  `connectors/code`, `CONNECTORS_CODE_ROOTS` boot validation. Choices made while building: project-tier
  `layer2Enabled`/`layer4Enabled` are nullable columns (NULL = inherit), `llm_enrichment` is NOT NULL (D9: an
  explicit choice); `scopes`/`trust_tier`/`sensitivity` are columns, code-specific fields live in `config` JSONB;
  a project must keep at least one source (the last cannot be removed; disable the project instead);
  `UpdateProject` does not re-enable a disabled project (no use case for it yet). Counters are a
  `ProjectsMetrics` port; its OpenTelemetry adapter is wired with the rest of the composition in Phase 3.
- 2026-12-18: Phase 3 implemented: `ListActiveProjectSources` and `NotifyingProjectStore` in `projects/`;
  `ProjectsConnectorInstanceSource`, `CompositeConnectorInstanceSource`, `ProjectCodeContainerResolver` +
  `CompositeCodeContainerResolver`, `ListProjectSourceStatuses` and `composeProjectsRuntime` in
  `apps/server/src/projects-runtime/`; `PROJECTS_ENABLED` (`=== "true"`) and `PROJECTS_INSTANCE_CACHE_TTL_MS`
  (`config/projects.config.ts`); gauge `projects_runtime_active_sources`, counter
  `projects_instance_source_refresh_failures_total`, and the OpenTelemetry adapter for Phase 2's `ProjectsMetrics`.
  Choices made while building: (1) the runtime status DTO is named `ProjectSourceRuntimeStatus`
  (`pending_first_sync | syncing | healthy | failing | quarantined | shadowed | runtime_disabled`) because
  `ProjectSourceStatus` already names the stored `active|disabled` flag; `runtime_disabled` also covers a disabled
  project or source; `syncing` means a cursor exists but no incremental run has completed (first backfill paging).
  (2) Tenants are enumerated by a SECURITY DEFINER function (migration `0002`, tenant ids only, the wiki
  export-scheduler pattern) because the RLS-forced tables cannot be read across tenants; each tenant is then read
  through the RLS-scoped store and keeps its last good result on a failed read. A tenant on a dedicated `db_target` is
  not enumerated (limit, same as the wiki scheduler). (3) Shadowing is computed against every env container, enabled
  or not. (4) The admin service, its write-time reserved-key port and the accounts wrapper that exposes
  `ListProjectSourceStatuses` are Phase 5; Phase 3 hands them `runtime.store`, the invalidating store, to write through.
  (5) Operator runbook: with the flag off after use, project sources stop syncing and rows stay inert; the policy
  lookup (Phase 4) is unaffected.

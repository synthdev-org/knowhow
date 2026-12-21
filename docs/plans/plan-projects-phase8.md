# Plan: Projects Phase 8 — credentialed Confluence, Slack and GitHub (issues/PRs) project sources

**Status (2026-12-21): DRAFT, adversarially reviewed once (fixes folded in below, marked "[review]"), nothing built.** Sequences "Phase 8" of `docs/specs/spec-projects.md`
("credentialed Confluence/Slack/GitHub sources", decisions D3 and D6). Built against `docs/rules/architecture.md`
(rules 1-14) and `docs/rules/rule-testing.md` (pyramid; rule 10 test-DB isolation). Plan format follows
`plan-codebase-conventions.md`: Scope, Assumptions, Requirements, Decisions, Laws, Phases, Tests, Docs, Open questions.
The earlier `plan-project-onboarding.md` is gone from the tree; scope here comes from the spec and the code.
**A plan decides nothing.** Every default marked "(owner)" below is an assumption until the owner signs off.
Nothing in this plan has been verified against real Confluence, Slack or GitHub (as with 7B-7D: fake-server tests only).

## Scope

In scope: three new project source types, `confluence`, `slack`, `github` (the issues/PRs connector in
`packages/connectors/github`, container key `owner/repo`; NOT the Phase 7 `code` + `origin: "github"` mirror), each with
a pasted per-source credential sealed by the existing `SecretProtector`, a per-call credential resolver in each
connector, descriptors, purgers, policy-tier wiring, accounts wiring, admin wizard/detail changes, config flag, docs.

Out of scope: OAuth flows for Slack/Atlassian, a shared per-tenant connection table (see D2), a GitHub App path for
the issues connector (see D4), Notion and other connectors, live-API verification, token-expiry tracking for
Confluence/Slack, changes to the frozen connector SPI (`FetchRequest` stays as is).

## Assumptions (verified by reading code, 2026-12-21, scouts; not run)

- A1. `ProjectsConnectorInstanceSource.toInstanceConfigs` is source-agnostic, so confluence/slack/github project
  sources are already scheduled by the runtime; their fetches fail today with "no configured instance" because
  `ConfluenceConnector`, `SlackConnector`, `GitHubConnector` bake `(tenantId, containerKey) -> credential` in at
  construction (`apps/server/src/main.ts` ~1872-1877). The `code` connector's `CodeContainerResolver` is the template.
- A2. `FetchRequest` has no `connectorInstance`; connectors must resolve by `(tenantId, containerKey)`. Containers are
  unique per `(tenant, source, containerKey)` across env and DB; env wins (D8).
- A3. `project_source_secret(tenant_id, source_id, sealed jsonb)` has one row per source, RLS forced, FK cascade, no kind
  column; the kind lives only in the AAD `[tenantId, recordId, kind]`. [review] VERIFIED in `0003_create_github_and_source_secrets.sql`:
  no kind column and no CHECK, so there is NO migration 0004 and open question 7 is closed. The trap is elsewhere:
  `PgSealedSecretStore.list` (pg-github-connection-store.ts ~170) labels EVERY `project_source_secret` row `github_pat`, so
  rewrap would count every new-kind row as `failed` (not throw) and a rotation would look half-done. The kind must come from
  `project_source.source` (join), changed in the same commit as the first new-kind seal.
- A4. `PROJECT_CAPABLE_SOURCES` in `apps/server/src/projects-runtime/project-policy-wiring.ts` is `{"code"}` and its
  own comment says Phase 8 must extend it, or project containers fail open to the tenant LLM policy.

- A5. [review] `GitHubConnector`'s container key is the full name `owner/repo` (it builds API paths from it) and the
  connector rejects duplicates per tenant. `deriveContainerKey`/`sanitizeKeyBase` (projects) strip `/`, and env claims are
  compared byte-exact (`claimKey`). GitHub names and Confluence space keys are case-insensitive, so `Acme/Repo` (env) and
  `acme/repo` (project) would both run, index twice and bypass env-wins. The descriptors must NOT use `deriveContainerKey`;
  each normalises its own key (github: lower-case `owner/repo`; confluence space: upper-case; slack: channel id as is) and
  `toEnvContainerClaims` entries are compared through the same normaliser for these three sources.
- A6. [review] `hasCredential` does not exist anywhere today (7D shows no such field) and `visibleConfig` in
  `project-handlers.ts` shows members only `repo`/`branch`. Both are new work in 8A/8E, not "confirm". `ProjectSource` must not
  gain the secret; add a store read `sourceIdsWithSecret(tenantId)` (projects owns the table, rule 11) and map it in the DTO.
- A7. [review] Slack/Confluence/GitHub containers are unique per `(tenant, source, containerKey)`. Two Confluence sites
  with the same space key (`DEV`) cannot both be project sources of one tenant. Accepted v1 limit (the connector SPI has no
  instance on `FetchRequest`); stated in the wizard error ("space key already used by another source") and the spec.

## Requirements

- R1. An admin can add a Confluence, Slack or GitHub-issues source to a project, with a write-only credential.
- R2. The credential is sealed (AES-256-GCM, `SecretProtector`, AAD bound to tenant + source id + kind) before it
  reaches the store; no route, DTO, log line, audit entry, metric label, error message, argv or env ever carries it.
- R3. A blank credential on update keeps the stored one only while the target is unchanged; any target change demands a
  fresh credential (anti-exfiltration; the `checkPat` rule from 7D). [review] The container key is immutable on update
  (`currentKey`), so channel id, space key / page id and `owner/repo` cannot change; the only editable credential targets
  are Confluence `baseUrl` and `email` (the token is sent to an admin-chosen host: the real exfiltration vector). Slack and
  GitHub tokens only ever go to fixed hosts, so there is no "workspace" field to bind (the earlier wording had none to
  compare) and nothing to re-check beyond the immutable key. The compare uses the NORMALISED baseUrl (scheme, lower-case
  host, default port, no trailing slash) so a cosmetic edit neither forces a re-paste nor smuggles a host change.
- R4. Confluence `baseUrl` is SSRF-guarded (`@knowhow/net-guards`) at write time AND at every fetch AND in the probe;
  redirects are not followed; private network is allowed only via an operator flag; link-local/metadata is always blocked;
  https only, no userinfo, no query/fragment, bounded length. [review] The restrictions apply to PROJECT-built instances
  only: env instances are operator-trusted and must behave exactly as today (R6), so the guard and `noRedirectFetch` must
  not become the connector's global `fetchImpl`.
- R5. Each connector resolves its credential per call through a connector-owned port; a resolver rejection is a
  transient `ConnectorError`, a miss is permanent, a refused credential (401/403) shows the source as failing with a
  plain reason. Connectors never import `projects/`. [review] A permanent error quarantines the container
  (`retry-policy.ts`: auth/permanent quarantine unconditionally), so see R14.
- R6. Env-configured instances keep working unchanged and win on collision; the existing conformance suites pass
  with the array constructor form.
- R7. Project-owned containers of the three new types resolve through the project policy tier (fail closed).
- R8. Purging a project deletes only that project's documents of the new types and skips documents still claimed by env
  or another project (`skippedShared`); safe to repeat.
- R9. Everything is behind `PROJECTS_CREDENTIALED_SOURCES_ENABLED` (default off). Off: no key read, no route, no table
  touched, no descriptor registered, wizard radios stay "Coming soon". [review] Flag turned OFF after sources exist: rows
  remain, `descriptorFor` would throw on them and `ProjectsConnectorInstanceSource` (source-agnostic, A1) would keep
  scheduling them into permanent "no configured instance" quarantine noise. Required: the instance source skips sources
  whose type has no registered descriptor (status "unavailable: feature off"), list/get never throw on them, and the
  policy tier (R7) stays on regardless of the flag, so their already-indexed content stays fail-closed.
- R10. Source add/update/remove and credential replacement emit audit log lines (actor, tenant, project, source type;
  never a value).
- R11. The wizard offers the three types gated by a capabilities field; the detail screen shows "Credential saved" and a
  Replace action, never the value.
- R12. Slack channel ids, Confluence space keys / page ids and GitHub `owner/repo` are strictly validated (CQL and URL
  injection). [review] Slack: `^[CG][A-Z0-9]{8,}$` only; DM (`D`) and group-DM ids are rejected (a bot token must not
  be pointed at private conversations by id guessing). Confluence: space key `^[A-Za-z0-9~]{1,255}$` with `~` personal
  spaces rejected unless the owner says otherwise, page id `^[0-9]{1,19}$`. Validation runs in the descriptor AND again at
  the connector edge before `buildCql` (defence in depth: stored rows are not trusted).
- R13. Creating a source cannot store a dead credential: validate does a bounded live probe (create and on
  credential/target change only), with generic error messages (no SSRF oracle). [review] The probe adapter uses the SAME
  guarded fetch as the connector (guard, `noRedirectFetch`, `capResponseBody`), a hard timeout (5 s), response cap, and
  returns only ok/refused/unreachable, never upstream text, status text or timing detail. A per-tenant limiter (in-memory
  token bucket, admin-only route already) bounds probe attempts: without it the wizard is a port-scan/oracle for any
  admin session. The probe receives the plaintext token through a plain-data port call (rule 10) and nothing logs its args.
- R14. [review] Replacing a credential or fixing a target must not leave the source quarantined: after a successful
  credential replace the use case asks the runtime to clear the container's quarantine and retry (new projects-owned
  `SyncRetrier` port, wired at the root to `connectors/runtime`'s existing `ClearConnectorQuarantine`/`RetryConnectorSync`,
  same shape as `SyncStateForgetter`), or the admin must be told in the UI to press the existing "Retry sync" action. Failure
  of that call is logged and never fails the credential write.
- R15. [review] The anti-confused-deputy rule: a resolver returns a credential only for an ACTIVE source of the right type
  whose tenant equals the request's tenant; a source of another project/tenant with the same container key never matches
  (key by `(tenantId, source, containerKey)` on the stored row, never by container key alone).

## Decisions (defaults flagged for the owner)

| # | Decision | Default (owner) | Alternative |
|---|---|---|---|
| D1 | Which sources | All three, in sub-phases 8B/8C/8D | Confluence + Slack only |
| D2 | Credential granularity | One sealed secret per source row, reuse `project_source_secret`; user re-pastes per space/channel | Shared per-tenant connection table like `github_connection` (own table, RLS, routes, rewrap) |
| D3 | Secret kinds | Add `confluence_api_token`, `slack_bot_token`, `github_issues_token` to `SecretKind` | One generic kind (weaker AAD separation) |
| D4 | GitHub issues credential | Pasted fine-grained token per source (D2 path) | Reuse the project's existing GitHub App installation token (needs an issues-connector token port to `GithubConnection`; larger) |
| D5 | Key | Reuse `PROJECTS_CREDENTIAL_ENCRYPTION_KEY` / `_PREVIOUS_KEYS` (one protector, one key). D6 says "own key env var": read as "projects' own, not the accounts key" | A dedicated `PROJECTS_CONNECTOR_CREDENTIAL_KEY` |
| D6 | Flag | One flag `PROJECTS_CREDENTIALED_SOURCES_ENABLED`; boot fails without `PROJECTS_ENABLED` and the key; does NOT require `PROJECTS_MIRROR_ROOT` | One flag per type |
| D7 | Private-network Confluence | `PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK` default false (Data Center is often private; operator opts in) | Default true |
| D8 | Slack token shape | Bot token `xoxb-` prefix check | Accept any non-empty |
| D9 | Resolver caching ([review] resolvers read the same per-tick active-source snapshot `ProjectsConnectorInstanceSource` already loads, not one `activeSources()` DB read per page fetch as `ProjectCodeContainerResolver` does; short TTL snapshot, invalidated on source write) | No secret cache: open per call (AES, cheap); cache only the built API client keyed by `(sourceId, sealed-secret hash, target)`, evicted on change; never key by token text | Short TTL cache of opened token |
| D10 | Probe | In `validate` via a projects-owned `SourceProbe` port (adapters in the connector packages, wired at the root) | Explicit test endpoint only |

## Laws (lexlegis, `laws/`)

| Law | Statement | File |
|---|---|---|
| Confidentiality | No secret substring appears in any DTO, status payload, log line, audit entry, error text, metric label or argv, after any sequence of create/update/replace/fail | `laws/projects-credentialed-confidentiality.test.ts` (model: `github-token-confidentiality.test.ts`) |
| Isolation | A token sealed for tenant A / source X never opens for B / Y; a copied row fails AAD; RLS hides other tenants' rows; the resolver never returns tenant B's token for tenant A's container | `laws/db/projects-credentialed-isolation.test.ts` (model: `notion-credential-isolation.test.ts`, `projects-keys-and-isolation`) |
| SSRF | Private, loopback, link-local, metadata, userinfo, non-https and redirecting hosts are rejected at write AND at fetch; link-local stays blocked with the private-network flag | `laws/projects-credentialed-ssrf.test.ts` |
| Keep-secret | Blank credential on update keeps the secret iff target unchanged; changed target without a credential is rejected | `laws/projects-credentialed-keep-secret.test.ts` |
| Purge | Purge deletes only that project's documents; env-claimed and other-project-shared documents are skipped; repeat is a no-op | extend `laws/projects-lifecycle` |
| Authz | A member cannot add/replace/remove a credentialed source; admin only | extend `laws/projects-management-authz` |
| Inertness | Flag off: no key read, no route, no table, no registered descriptor, identical boot | `compose-projects-credentialed.test.ts` (model: `compose-projects-github.test.ts`) |
| Fail-closed policy | Every type in the descriptor registry is in `PROJECT_CAPABLE_SOURCES` | extend `project-policy-wiring.test.ts` |
| Env-wins | A container claimed by env resolves to the env credential; the project source shows "shadowed" | extend `composite` tests |

## Phases (each independently shippable behind the flag; later ones need 8A)

### 8A. Foundations (no new source type visible)

Deliverables
- `packages/projects/src/domain/secrets.ts`: widen `SecretKind` (D3). `ports.ts`: widen
  `ValidatedSourceConfig.secret.kind`. `app/validation.ts`: widen `sealSecret`, generalise the "pasted tokens are not
  enabled" message.
- No migration (A3 verified). [review] New in `packages/projects`: narrow read ports modelled on `ProjectRepoTokenSource`
  (`app/repo-token-source.ts`): `SourceCredentialOpener.open(source) -> string` (store `getSourceSecret` + `protector.open`
  with the AAD context built HERE from `source.source` -> kind, so the root never rebuilds `SecretContext`), a
  `SourceProbe` port (`probe(sourceType, target, token) -> ok|refused|unreachable`), a `SyncRetrier` port (R14), and store
  read `sourceIdsWithSecret` (A6). Resolvers in `apps/server` depend on `SourceCredentialOpener` and an active-source
  snapshot, NOT on the whole `ProjectStore` (rule 14 red flag: one facade for unrelated consumers). All exported through
  the `projects` barrel only.
- [review] Runtime tolerance for flag-off rows (R9) in `ProjectsConnectorInstanceSource`/status mapping, and the
  same-case normaliser for env claims (A5), with their unit tests.
- `adapters/postgres/pg-github-connection-store.ts` `PgSealedSecretStore.list/replace` and `app/rewrap-secrets.ts`:
  map the new kinds to `project_source_secret` (else rotation silently skips them). Kind for a row derives from
  `project_source.source`.
- `apps/server/src/config/projects-credentialed.config.ts` (new): `PROJECTS_CREDENTIALED_SOURCES_ENABLED`
  (`=== "true"`), `PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK`; [review] move `loadCredentialKeys` out of
  `projects-github.config.ts` into a shared `projects-credentials.config.ts` that both import (rule 13: no config file
  importing a sibling's namespace), mirror-root requirement stays only in the GitHub loader; the key is required when
  EITHER flag is on. `apps/server/src/projects-runtime/compose-projects-credentialed.ts` (new): builds the shared protector
  (extract from `composeProjectsGithub` so one protector serves both).
- `project-policy-wiring.ts`: add `confluence`, `slack`, `github` to `PROJECT_CAPABLE_SOURCES` (landed with the
  descriptors, never before; covered by the fail-closed law). [review] Wired UNCONDITIONALLY like `code` (not behind the
  flag), so rows surviving a flag-off still fail closed. Caveat to test: an env container of the same key keeps the env
  policy only if env wins the claim; otherwise the project's wins.
- Capabilities: add `credentialedSources: {confluence, slack, github}` booleans to `GET /session`
  (`packages/accounts/src/adapters/http`) and `hasCredential` to the source DTO (A6; admin-only, like `visibleConfig`).
- `ProjectsMetrics`: new `RejectionReason` values; `SecretMetrics.secretOpenFailed(kind)` covers new kinds.
- Audit lines for source add/update/remove/credential-replaced in `packages/accounts/src/app/projects.ts`.
Tests: secret-protector contract run per kind; Pg store round-trip + RLS integration test; rewrap covers each kind;
config boot failures; inertness; audit never contains the value.
Rollback: flag off.

### 8B. Slack (smallest surface, no host to guard)

Deliverables
- `packages/connectors/slack/src/domain/instance-resolver.ts` (new port `SlackInstanceResolver.resolve(tenantId,
  channelKey) -> {botToken, digestGranularity?} | undefined`), export in `src/index.ts`; `slack-connector.ts`
  constructor accepts `resolver | readonly SlackInstanceConfig[]` (array wrapped in a static resolver keeping the
  duplicate check); API client + `displayNameCache` built per resolved credential and cached per D9. Resolver
  rejection -> transient, miss -> permanent, 401/`invalid_auth` -> permanent with a sanitized reason.
- `packages/projects/src/app/slack-source-descriptor.ts`: `{channelId, digestGranularity?}`, secret = bot token
  (`xoxb-`), strict key list, channel id regex, container key = channel id, keep-secret rule (channel immutable, so blank always keeps; R3),
  probe via `SourceProbe.slack`.
- `apps/server/src/projects-runtime/project-slack-resolver.ts` + composite (env first, same claim key as
  `composite-instance-source.ts`; `envContainerClaims` in `main.ts` ~1855 must include slack, including a disabled
  source's containers); `slack-document-purger.ts`; register descriptor in `compose-projects-management.ts`, purger and
  resolver in `main.ts`.
Tests: unit per file; conformance suite unchanged with the array form; fake Slack HTTP server integration; confidentiality
+ isolation + purge laws for the type.

### 8C. Confluence

Deliverables
- `packages/connectors/confluence/src/domain/instance-resolver.ts` (port returning `{baseUrl, apiToken, email?,
  container}`), constructor widened as in 8B; a fetch-time host check. [review] Design fixed: the resolver port result carries
  `restricted: true` (plain data) for project-built instances; the connector gets a second constructor argument
  `restrictedFetch` (supplied at the root: `isAllowedHostInProduction(url, {allowPrivateNetwork})` then `noRedirectFetch`,
  body through `capResponseBody`) used ONLY for `restricted` instances, while env/array instances keep the plain
  `fetchImpl` (R4, R6). Because the guard's DNS check and the socket connect are separate (documented residual), the guard
  runs per request, not per resolve. `RedirectBlockedError` maps to a permanent sanitized error. The Confluence page
  `baseUrl` also lands in stored document links: store the normalised URL only. Container ids validated against CQL injection in the descriptor and again before
  `buildCql`.
- `packages/projects/src/app/confluence-source-descriptor.ts`: `baseUrl` (normalised, guard injected as
  `isAllowedHost`, so projects keeps depending only on tenancy), `email?` (Cloud Basic vs Data Center Bearer),
  `mode` space | page_subtree, `spaceKey` | `rootPageId`; keep-secret rule bound to baseUrl + email.
- `project-confluence-resolver.ts`, composite, `confluence-document-purger.ts` (also handle
  `connector_document_status` rows for `source === "confluence"`), wiring.
- `docs/ops/hosting.md`: DNS-rebinding residual (address not pinned to the socket) and the allow-private flag.
Tests: SSRF law; guard rejects at write and at fetch; Cloud vs Data Center auth header; fake Confluence server.

### 8D. GitHub issues/PRs

Deliverables
- `packages/connectors/github/...` resolver port as in 8B (`{baseUrl, apiToken}`); base URL fixed to github.com in v1
  (D19-style), so no SSRF guard needed; descriptor `owner/repo`, container key `owner/repo`, secret kind
  `github_issues_token`, probe `GET /repos/{owner}/{repo}` expecting 200 and issues access; reuse
  `GithubRepoSourceDescriptor` repo-name validation (`isGithubRepoName`, `isGithubLogin`), not its source type.
  [review] Container key = lower-case `owner/repo` set by this descriptor, never `deriveContainerKey` (A5); accept
  fine-grained tokens only (`github_pat_`, same regex as 7D, classic tokens rejected, 300-char cap); the classic-token
  refusal matters more here because an issues token can read every repo the user can.
- `project-github-issues-resolver.ts`, composite, purger, wiring; the type is named `github`, distinct from `code`
  with `origin: github`; wizard copy must make the difference explicit.
Tests: as 8B; a law that a `code`/github PAT is never usable by the issues resolver (different kind, AAD).

### 8E. Accounts and admin UI

Deliverables
- `packages/accounts/src/adapters/http/contract.ts`: size cap on secret fields; confirm `ProjectSourceDto` exposes only
  `hasCredential` and non-secret config; descriptor-level `.strict()` key checks. No new CASL subject.
- `packages/admin/src/screens/projects/AddProjectWizard.tsx` (lines ~245-251 disabled radios), `wizard-reducer.ts`,
  `project-labels.ts`, `ProjectDetailScreen.tsx`: enable radios per capability; per-type step 3 with a
  `type="password"`, `autocomplete="off"` write-only field never pre-filled, aria-live probe result, error summary
  with field links; detail shows "Credential saved / Replace"; Review-step text on LLM use (project policy). `ds-*`
  classes and `@knowhow/ui` only. Update the "coming soon" text in `ProjectsScreen.test.tsx`, `App.test.tsx`,
  `AddProjectWizard.test.tsx`.
Tests: component tests, a11y/contrast tests, one e2e `apps/server/test/m29-credentialed-sources.e2e.test.ts` in the
style of `m26-project-management-plane.e2e.test.ts` against fake HTTP servers (create, sync, status, purge,
no secret anywhere).

### 8F. Docs and rollout

Amend `spec-projects.md` (Phase 8 contract, D3 closed, flag, operator checklist with "not verified live" items per
service), `spec-connectors.md` (resolver seam, as Phase 1 did for code), `spec-accounts.md` (capabilities, audit),
`docs/ops/hosting.md`, `documentation_index.md`, `CLAUDE.md` status lines. Operator checklist for the first live run:
Cloud vs Data Center auth, Slack `conversations.history` scopes and rate limits, GitHub issues pagination and 403
rate-limit shape.

## Test plan (rule-testing.md)

- Unit (rule 1): each descriptor (valid, bad host, SSRF, wrong shape, token never in error text, keep-secret, target
  change), each resolver (hit, miss, reject, bad secret -> sanitized + `secretOpenFailed`), each purger, config, client
  cache eviction. Fakes only at ports (rule 4).
- Integration (rule 7, 10, dedicated test DB with the existing guard): Pg secret rows + RLS; resolver against the real
  store; each connector against a local mock HTTP server.
- Laws as tabled above; each proves it can fail (mutate the guard / drop AAD / log a token and watch it go red).
- E2E (rule 8): [review] ONE file (`m29-credentialed-sources.e2e.test.ts`) with the minimum happy path plus one
  no-secret-anywhere sweep; per-type behaviour is covered by unit tests and the per-connector fake-server integration
  tests, so E2E stays the smallest tier (the earlier "one flow per source type" plus 8E's single file contradicted).
  Count check before merge: unit tests outnumber integration tests, which outnumber e2e, per sub-phase.
- Existing conformance suites for the three connectors must pass unchanged on the array form.

## Security review notes

Exfiltration via editable baseUrl (R3); SSRF oracle through probe errors (generic messages, no timing detail, per-tenant
rate limit on probes); DNS rebinding residual (documented); per-call open cost vs cache (D9); log hygiene (never log
config of a credentialed source beyond type and key); rotation (`pnpm rewrap:project-secrets` covers new kinds);
audit gap closed (R10).

## Open questions for the owner

1. Per-source credential (D2) or shared per-tenant connection? Re-pasting one Confluence token per space is the cost.
2. GitHub issues: pasted token (D4 default) or reuse the project's GitHub App installation?
3. Reuse the existing credential key (D5) or a dedicated one?
4. Allow private-network Confluence by default for self-hosted (D7)?
5. One flag or one per type (D6)?
6. Is the "GitHub" Phase 8 entry the issues/PRs connector (assumed) or already satisfied by Phase 7's code origin?
7. [review] CLOSED: migration 0003 has no kind column or CHECK, no 0004.
8. [review] Pin the resolved IP to the socket for Confluence (closes the DNS-rebinding residual, needs a custom
   agent/`lookup`) or accept and document the residual as 7B-7D did?
9. [review] Slack: allow private channels (`G...`) the bot was invited to (assumed yes), still never DMs?
10. [review] Atlassian personal spaces (`~user`) allowed? Assumed no.
11. [review] Accept A7 (one site per space key per tenant) for v1?
12. [review] Default `sensitivity`/trust tier for Slack and Confluence sources (Slack chat is usually more sensitive than
    wiki pages): keep the wizard's current defaults or default Slack to `internal`/tier 3?

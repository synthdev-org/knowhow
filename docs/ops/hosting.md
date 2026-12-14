# Hosting & Deployment — Ops Decisions

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `the former roadmap` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: decided (2026-08-07); managed/SaaS track dropped (2026-09-10).** This document
originally fixed how *we* host knowhow across two environments — a dogfood instance and our own
shared, multi-tenant managed SaaS for customers. **The managed/SaaS track is dropped, per the
product owner's 2026-09-10 business decision** (`platform/docs/adr/0003-open-core-licensing-and-
distribution-model.md`'s 2026-09-10 revision, `platform/docs/plans/plan-knowhow-phase-4.md`):
the target customer segment is larger companies expected to self-host for data-sovereignty
reasons, so a vendor-hosted offering isn't judged to have real demand. **Every section below
describing the "managed (SaaS)" environment is retained for reference (real design/infra work
already exists) but is no longer an active plan** — annotated inline as dropped/paused rather
than deleted, so the reasoning and any partially-built infrastructure remain visible if this is
revisited later. The dogfood environment (the vendor's own internal instance — unrelated to
selling hosting) is unaffected and remains the sole active target of this document.

This document is the operational sibling of `spec-self-hosted.md`, which deliberately scopes
itself to what ships to a self-hosted *customer*; nothing here ever changed what customers
receive or how they run it — that framing is now even more clearly the only thing this document
covers going forward. Licensing enforcement is `spec-licensing.md`'s concern; this document only
consumed its build variants (the managed-mode image, per `spec-self-hosted.md` Decision 1's
2026-08-04 amendment) for the now-dropped managed environment.

## Problem

The system is fully implemented but runs nowhere except a developer's foreground
`just dev` loop. We want to (a) start dogfooding it as a resident service on a developer
machine, and (c) manage that with configuration management instead of hand-applied host state.
**(b) — stand up the shared multi-tenant managed instance at minimal cost — is dropped (2026-09-10,
see status note above); retained here struck through only for context, not as active scope:**
~~stand up the shared multi-tenant managed instance at minimal cost~~.

## Constraints that decide the shape

Three facts about the system dictate hosting more than any preference:

1. **Apache AGE rules out managed Postgres.** RDS, Cloud SQL, Neon, and Supabase do not
   ship the AGE extension — which is why `docker/postgres.Dockerfile` exists. The database
   is self-run wherever we host, full stop. This removes the largest usual cloud line item.
2. **Embeddings are local CPU** (`@xenova/transformers`, in-process — ADR 0001). No GPU,
   no embeddings API bill, but the host needs real headroom: 8 GB RAM minimum, 16 GB
   comfortable once ingestion runs.
3. **It is a modular monolith on purpose** (`spec-modules.md`): one process
   (`apps/server`), one database, with connector scheduling, reconciliation sweeps, and
   every HTTP surface inside that process. No queues, no workers, no orchestrator.
   A single host running docker compose is the architecturally honest deployment;
   Kubernetes would be pure overhead at this scale.

## Decisions

### 1. Topology — DECIDED: one host per environment, running the same compose stack

**The "managed (SaaS)" column below is dropped (2026-09-10, see status note at top) — retained
for reference only.** Only the "dogfood" column is active scope.

Every environment is a single host running the same `docker-compose.yml` services
(`server` + custom `postgres` with pgvector/AGE), differing only in configuration:

| | **dogfood (active)** | **managed (SaaS) — DROPPED 2026-09-10** |
|---|---|---|
| Host | developer machine | ~~one VPS (Hetzner CPX31/CX42-class, 4 vCPU / 8–16 GB, ≈ €8–15/mo)~~ |
| Server image | built locally | ~~pulled from GHCR, `-managed` variant tag only~~ |
| Doppler config | `dev` (service token) | ~~`prd` (service token)~~ |
| LLM provider | LM Studio, local — zero enrichment cost | ~~Bedrock, cheap model tier — pay-per-token~~ |
| Ingress | `tailscale serve` (tailnet-only, free TLS, zero open ports) | ~~Caddy, automatic Let's Encrypt~~ |
| Backups | manual stopgap only — `just db-backup` (see "Local backup" below); real dogfood data is NOT expendable (2026-09-07 incident) and the automated `roles/backup` pg_dump pipeline doesn't run until this host is actually provisioned as resident dogfood (Rollout order below) | ~~nightly `pg_dump` → B2/R2 object storage~~ |

~~Baseline managed cost: **≈ €10–15/mo + LLM tokens.** Enrichment tokens are the only
usage-scaling cost, they are ingestion-driven (spiky, then quiet), and `llm-usage/`
(`spec-llm-observability.md`) reports them per-tenant from day one — so real dogfood usage
directly informs SaaS pricing.~~ **Moot — no managed environment to price (2026-09-10).**

**Alternatives considered:**
- *Kubernetes (any flavor).* Rejected — one process + one DB needs no orchestrator; every
  cluster is more monthly cost and more moving parts than the entire chosen stack.
- *PaaS (Fly.io, Render, Railway).* Rejected for now — their value is managed databases and
  build pipelines, and constraint 1 forecloses the managed database; running our custom
  Postgres image as a PaaS app costs more than a VPS for less control (volumes, extensions,
  backup discipline).
- *Oracle Cloud free ARM tier (4 OCPU / 24 GB, $0).* Not chosen as the primary — capacity
  and eviction flakiness make it a poor base for a licensed SaaS. Acceptable as a second
  dogfood target; `onnxruntime-node` has arm64 glibc builds, so nothing rules it out
  technically.

**Growth path** (no re-architecture at any step, per `docs/rules/architecture.md`'s
extraction rules): bigger VPS → dedicated DB host → extract modules into their own
services. The `db_target` escape hatch (`spec-tenancy.md`) covers a tenant needing physical
isolation — on their bill, not the baseline.

### 2. Ingress — DECIDED: reverse proxy per environment, same-origin preserved

`spec-modules.md`'s "HTTP surface topology" gives every surface its own port inside the
process; a fronting proxy maps public paths onto those ports. Two proxies:

- **Dogfood (active):** `tailscale serve` — tailnet-only exposure, TLS included, no public attack
  surface, no cost.
- ~~**Managed:** Caddy — automatic Let's Encrypt, one Caddyfile.~~ **Dropped 2026-09-10** — no
  managed environment to front.

The same-origin requirement below still applies to dogfood. Both MUST keep `/admin` and
`/api/accounts` on one public origin: `packages/admin`'s
session cookie is `SameSite=Lax` and the same-origin premise is load-bearing
(`docs/rules/architecture.md`, worked example on extracting `packages/admin`). A future
cross-origin deployment must revisit that premise explicitly (bearer token, or
`SameSite=None` + CSRF defense) — it is a stated prerequisite, not a detail.

### 3. Configuration management — DECIDED: Ansible, one inventory covering both hosts

**The `managed` inventory group and its two managed-only roles (`backup`, `hardening`) are
dropped (2026-09-10, see status note at top).** `docker`/`knowhow`/`ingress` remain active for
the `dogfood` group. The role directories below already exist on disk
(`knowhow/infra/ansible/roles/`) — this plan drop does not delete that code; whether to also
remove the now-unused `backup`/`hardening` role files, or leave them in place unused, is a
separate decision for the product owner, not made by this document.

All host state lives in Ansible under `infra/ansible/` in this repo — originally the dev machine
and the VPS as two hosts in one inventory running the same roles with different variables; now
just the dogfood host:

```
infra/ansible/
  inventory.yml          # groups: dogfood (localhost) [managed (vps) — dropped 2026-09-10]
  playbook.yml
  roles/
    docker/              # engine install + /etc/docker/daemon.json
    knowhow/             # compose file, systemd unit, Doppler service token, image pull/build
    ingress/             # tailscale serve (dogfood) [caddy + TLS (managed) — dropped]
    backup/              # pg_dump cron + object-storage upload — DROPPED (was managed only)
    hardening/           # sshd key-only auth, ufw allowlist — DROPPED (was managed only)
```

Everything previously tribal becomes declared and idempotent: restart policies, systemd
units, daemon.json, backup crons. One host-specific hazard worth encoding rather than
rediscovering: on hosts running Tailscale MagicDNS, Docker's embedded DNS inherits the
tailnet search domain and appends it to public lookups, hanging container DNS (connectors'
outbound HTTP, phone-home) for full timeout cycles — the fix is `"dns-search": ["."]` in
`/etc/docker/daemon.json`, owned by the `docker` role. Note the deploy-time blast radius:
applying it restarts the Docker daemon (every container on the host), and bridge networks
created before the change must be removed and recreated to pick it up.

`infra/` is neither an `apps/` deployable nor a `packages/*` module — the same class of
top-level carve-out as `packages/ui`/`marketing`/`admin`, each of which got an ADR. A short
ADR recording the `infra/` exception MUST accompany the commit that creates the directory.

**Alternatives considered:**
- *Kamal.* Rejected — a deploy tool, not configuration management; would not own
  daemon.json, systemd, or backups, so Ansible would still be needed underneath.
- *NixOS.* Rejected — a full OS commitment on the dev machine for a two-host estate;
  larger philosophical buy-in than the problem justifies.
- *Plain shell scripts / README steps.* Rejected — not idempotent, not reviewable as
  desired state, and exactly how the daemon.json fix got lost before.

### 4. Release flow — DECIDED: local build for dogfood; ~~GHCR pull for managed~~ DROPPED

The dev machine builds images locally (as `just dev` does today) — this remains active.
~~The VPS never builds — it pulls the `-managed` variant from GHCR, published by
`just docker-push`... Deploying a new version = push new image, bump the pinned tag in Ansible
vars, re-run the playbook.~~ **Dropped 2026-09-10** — no VPS, no managed environment, no need to
un-stub `just docker-push`'s GHCR credentials for this purpose. The `-managed` image variant
itself (`spec-self-hosted.md`) is a separate question for that spec to reconcile if it's no
longer needed for anything; not addressed here.

### 5. A third image variant — `-enterprise` — is scaffolded, not yet rolled out

Beyond the `-managed`/`-self-hosted` variants above, a third variant,
`-enterprise` (self-hosted plus the licensed Tier 1 plugin,
`docs/adr/0009-tier1-plugin-loading-mechanism.md`), is being built as part of
`plan-knowhow-phase-3.md`'s "expand step." Its build tooling — Dockerfile stage,
pinned-version manifest/lockfile, and credential handling for
`TIER1_PLUGIN_REGISTRY_TOKEN` — lives in the private `knowhow-enterprise` repo, at
`knowhow-enterprise/build/` (never in this repo, per ADR 0009). Wiring this variant into
this document's own Ansible rollout (Decision 3, `infra/ansible/`) — which host pulls it,
which Doppler config feeds it — is an explicit fast-follow named by the plan, not blocked
on by anything in this repo today.

**Activating this variant's real cutover (`tools/cutover-tier1-sso.ts`) is a brief,
full-service maintenance window, not just an SSO admin outage.** Because this document's own
one-host-per-environment, single-`docker compose`-container topology (Decision 1) is what
makes the final delta-sync atomic, the cutover script fully stops the `apps/server` container
for its duration — every user of that deployment is briefly unable to log in or use the
product at all, not only SSO admins. This is not new downtime this plan introduces (every
deploy on this stack already restarts the one container the same way), but it is worth
stating plainly here since this document is what an operator scans for availability-impacting
changes before scheduling a deploy. See `tools/cutover-tier1-sso.ts`'s own `--help`/header
comment for the single-instance-topology precondition this same script also requires before
running.

### 6. Managed-environment alerting — minimal, log-based, scoped to managed only, WIRED
**DROPPED 2026-09-10 — no managed environment left to alert on.** `infra/ansible/roles/alerting/`
joins `backup`/`hardening` (Decision 3) as managed-only infrastructure that already exists on
disk but is no longer part of the active plan; whether to remove it is the same separate,
not-made-here decision noted in Decision 3. Retained below for reference.

This system has no alerting/paging infrastructure of its own today. `tools/managed-alert-check.ts`
(`plan-knowhow-phase-3.md` Phase 4, "'Structured log is the alerting hook,' stated
honestly") is a small, disclosed deliverable of that plan, not an assumed inheritance: a
grep-and-notify check against `server`'s own `docker compose logs` (the actual centralized
log destination on this stack — see Decision 1; there is no separate log aggregator) for
Phase 4's four paging-worthy cutover events, plus a basic HTTP reachability check against
this deployment's own `/health` route (what actually catches a dead cutover script per that
phase's crash-recovery gap).

**Cron wiring and a real notification channel are `infra/ansible/roles/alerting/`'s job**
(2026-09-09 plan-audit fix — closing a gap where the script existed and was unit-tested but
had never actually been scheduled or connected to anything). Every 5 minutes on the managed
host, a wrapper script runs `pnpm ops:managed-alert-check` and pings a
`knowhow_alerting_healthcheck_ping_url` (e.g. a healthchecks.io check) ONLY on a clean exit —
the same dead-man's-switch mechanism `roles/backup` already uses for the nightly backup. A
failed run, a crashed cron, or a genuine finding all mean no ping, so the monitoring
service's own grace-period alert is what actually notifies a human. See
`infra/ansible/roles/alerting/README.md` for the full design and, critically, the
induced-failure drill that proves this chain actually fires end-to-end — the concrete
answer to Phase 4's own "confirmed actually configured and firing on a deliberately-induced
test event" Acceptance criterion, not left as an assumed-working cron entry.

**Scope: the managed environment only.** For self-hosted-enterprise, alerting
remains the customer's own operational responsibility, same as every other production alert
in their deployment.

### 7. Rollback after a Phase 4 cutover — the orphaned-tenant check

A code rollback after `tools/cutover-tier1-sso.ts` has run restores Phase 2's
`InRepoSsoProvider`, reading `accounts.oidc_config`/`oidc_identity`/`oidc_login_attempt` — the
tables `tier1_sso`'s equivalents superseded at cutover. Any SSO config change or login made
AFTER cutover and BEFORE the rollback decision wrote only to `tier1_sso`, never mirrored back.
For a tenant that first configured SSO or first enabled `sso_enforced` **after** cutover,
`accounts.oidc_config` has no row for them at all — a rollback then finds nothing, and
`InRepoSsoProvider` silently defaults `ssoEnforced` to off, turning active SSO-only enforcement
into open password login with **no operator signal**. This is a silent authentication-control
regression, not a data-entry inconvenience.

**Run `pnpm rollback:orphan-tenant-check --cutover-timestamp <ISO-8601> --tenants-file
<path>` before executing any post-cutover rollback**, and treat every tenant it flags as
requiring manual attention (re-enter their SSO config by hand, or at minimum notify them their
SSO enforcement may have been silently disabled) before considering the rollback complete. See
`tools/rollback-orphan-tenant-check.ts`'s own header comment for the exact check it runs and
why (2026-09-09 plan-audit fix — this used to be a documented-only mitigation with no
implementation).

### 8. Retrieval switches — `SEARCH_INCLUDE_SUMMARIES` (opt-in, default off)

Added by `plan-workstream-4` Phase 3a. `SEARCH_INCLUDE_SUMMARIES=true` makes RAPTOR
summaries search candidates (and `summary:<uuid>` fetchable). It is read once at process start
and must be listed in `docker-compose.yml`'s env allowlist (it is); an unlisted variable is
silently ignored regardless of Doppler. Check with `docker compose config` and the startup line
`server: search sourceTypes=chunk,proposition,summary`.

- **Restart to apply; flip all replicas together.** The effective source-type set is folded into
  the pagination cursor's `filterHash`, so flipping the switch (including as a rollback)
  invalidates in-flight page-2 cursors once with `INVALID_ARGUMENT`; clients retry from page 1.
  A mixed-version fleet alternates that error until every replica converges.
- **Job-log strings to grep** (the RAPTOR job, one line per tenant run, ISO timestamp is the run's
  end time): `raptor-job: run tenant=<id> levelsBuilt=<n> summariesCreated=<n> failures=<n>` at
  info (no failures; an empty corpus is also info), warn (failures and some summaries) or
  **error (failures and zero summaries: the emptied-set case)**; `raptor-job: cluster failure`
  per failed cluster (warn); `raptor-job: tenant run rejected` at error when a whole tenant run
  throws. If summaries are enabled but the job is not
  (`INDEXING_RAPTOR_TENANT_IDS` unset) the startup line carries a "summaries enabled but RAPTOR job
  not enabled" warning. **Emptied-set window:** a run clears the tenant's summaries first, so a
  failed run leaves none until the next successful one, and `RaptorScheduler.start()` does not tick
  immediately (a restart does not rebuild; it restarts the full wait, default 6 h). Remedy: lower
  `INDEXING_RAPTOR_INTERVAL_MS`, restart (the rebuild runs at restart plus the new interval), and
  restore it afterwards (every tick clears and re-summarizes with LLM spend). Search falls back to
  chunks and propositions meanwhile, and sees a partial or empty set while a run is in progress. An
  immediate first tick is a scheduler change, recorded as a follow-up.
- **Wiki and Ask share the switch** (one `Search` instance), so wiki search results and
  `SynthesizeAnswer` context change with it.
- **Rollback:** unset the variable and restart (not instantaneous). Existing summaries stay in the
  database harmlessly. To stop the clearing job also unset `INDEXING_RAPTOR_TENANT_IDS`, but note
  `raptor.enabled` derives from that list alone and `ResolutionScheduler` (cross-file
  import/call edge resolution, `main.ts` d.9) reuses the same list, so unsetting it stops that
  job too. Zero created with zero failures is either an empty corpus or zero clusters (check the
  chunk count). Per-tenant staleness is visible only through the job line. A missing summary
  `sensitivity` key is now treated as `confidential` by search and fetch (was `internal`), so
  legacy keyless summaries disappear for `internal` callers; reverting that after deploy
  re-exposes them. Any future managed enablement must add the error-level job line to that
  environment's alert set (section 6) and record an invalidation decision for deleted or
  reclassified members first (plan O2).
- **Telemetry:** `search_result_source_type_total{source_type}` counts first-page results by
  type. Zero is ambiguous (switch off versus an emptied set): read it with the startup and job lines.
  Series are seeded at 0 per enabled type at startup, so "enabled but empty" is a flat line.
- **RAPTOR job:** `indexing_raptor_run_total{outcome=ok|partial|emptied|malformed|rejected}`,
  `indexing_raptor_run_duration_ms` (the window search sees a partial set) and
  `indexing_raptor_last_success_timestamp_seconds{knowhow.tenant_id}`. Alert on `emptied` and on
  `now() - last_success > 2 × INDEXING_RAPTOR_INTERVAL_MS` — a job that never ticks logs nothing.
- **Container indexing policy fail-closed (alert rule text; no rule file, same as every other
  alert here, build it in your Grafana):** `indexing_llm_skipped_total{reason="fail_closed"}`
  counts documents whose policy lookup failed and were indexed with LLM layers off.
  - expr: `sum by (source)(increase(indexing_llm_skipped_total{reason="fail_closed"}[10m])) > 0`
  - for: `30m` (a single blip during a Postgres restart is expected; sustained means the policy
    store is unreadable)
  - severity: `warning` (page only if it persists past 2h: documents are under-enriched, never
    leaked, so this degrades retrieval quality rather than privacy)
  - runbook: check Postgres reachability and the `container_indexing_policy` /
    `tenant_indexing_default` tables and RLS for the tenant, restore the store, then re-sync the
    affected containers (affected documents were indexed without Layer 1/2/4 and stay so until
    re-ingested). `reason="policy"` is the admin's own choice working: never alert on it.
- **Fetch:** `mcp_fetch_duration_ms{ref_type, outcome}`. `summary`/`not_found` is aggregate refs
  dangling after a rebuild (summary ids change every run); `summary` latency is the aggregate
  member lookup, which is unbounded in `chunk_ids`.
- **Cursors:** `search_cursor_rejected_total{reason}`. Expect a one-off `filter_hash` spike after
  flipping `SEARCH_INCLUDE_SUMMARIES` (restart changes the filter hash); sustained `malformed` is
  client error.

### 9. Dense retrieval settings — `INDEXING_HNSW_EF_SEARCH`, `INDEXING_HNSW_ITERATIVE_SCAN` (opt-in, default unset)

Added by `plan-workstream-5` Phase 3; both are listed in `docker-compose.yml`'s env
allowlist (it is; an unlisted variable is silently ignored). Unset = today's behavior, byte for byte.
Neither is recommended on yet (owner decision 2026-10-17: iterative scan `relaxed_order` is the target
default, with a dogfood-only flip pre-approved iff a multi-tenant run on the real dogfood corpus shows recall@overfetch >= 0.95 vs exact and golden NDCG@10/MRR regression < .01; the Postgres image is to be rebuilt on the pinned pgvector 0.8.6 at the next dogfood deploy): the Phase 4 sweep (record: `git show 63216c2:knowhow/docs/roadmap.md`) found recall below the 0.95
floor on random vectors and could not certify a large tenant, so treat these as experiments.

- **What they do.** `INDEXING_HNSW_EF_SEARCH` (integer 1-1000) sets pgvector `hnsw.ef_search`
  per dense query, transaction-local and clamped up to the request limit.
  `INDEXING_HNSW_ITERATIVE_SCAN` (`off|relaxed_order|strict_order`, pgvector >= 0.8) sets
  `hnsw.iterative_scan`. An invalid value fails startup. Setting `INDEXING_HNSW_ITERATIVE_SCAN` (not `INDEXING_HNSW_EF_SEARCH` alone, which only tunes the
  GUC on today's statement because ef-only ANN starves small tenants) switches the dense
  arm to the ANN-ordered statement, which can return approximate (lower-recall) top-k and was
  measured at <= 36 ms p95 versus ~2.0 s for the shipped statement at 500k chunks. Hard filters
  (tenant, sensitivity, temporal window, supersession) still apply to every returned row.
- **Probe.** At boot the server probes `hnsw.ef_search` / `hnsw.iterative_scan`; if pgvector lacks
  the setting the knob is dropped, `indexing: <VAR> ignored — pgvector <guc> probe failed` is logged
  once at error level, and search runs the shipped statement. A bad setting never takes search down.
- **Reading the metrics (labeled by `shape` = `ann|default` only; no tenant or query text).**
  `indexing_dense_arm_duration_ms` is the dense statement's wall-clock per query. `indexing_dense_arm_short_total` counts queries that returned fewer rows
  than the requested limit: with ANN on, a rise relative to query volume that outpaces corpus
  growth means filters are starving the index scan (raise `ef_search` or use
  `relaxed_order`); on a small corpus or small tenant it is also normal, since a tenant with fewer
  eligible rows than the limit counts too. Compare against a baseline taken with the knobs unset.
  `indexing_dense_arm_guc_fallback_total{guc=ef_search|iterative_scan}` counts queries where the
  per-query `set_config` was rejected and the dense query degraded; non-zero means a `db_target`
  pool lacks the pgvector GUC that the boot probe saw on the default pool.
- **Restart to apply; flip all replicas together.** Read once at process start. The statement
  change is not folded into the cursor `filterHash`; a mixed fleet only gives replicas different
  recall and latency, so converge them in one rollout.
- **Rollback:** unset both variables and restart. No schema or data change is involved.

### 10. Query routing and multi-query — `SEARCH_ADAPTIVE_ROUTING`, `SEARCH_MULTI_QUERY` (opt-in, default off)

Added by `plan-workstream-6`; all three variables are in `docker-compose.yml`'s env
allowlist. Unset = today's behavior. Neither is recommended on yet, so treat both as experiments.
Verdict status: Phase 4 (routing) NOT RUN, UNRESOLVED, D9 decided 2026-10-17, run pending; Phase 7a/7b
(multi-query quality, cost and scale) cancelled 2026-10-17 (reranking is default-on; see `spec-search.md`
"Owner decisions"). The golden-set route mix is lookup 18, standard 76, complex 27 (121 queries), so the
`lookup` and `complex` bars are capped UNRESOLVED (under the 30-query floor). No default was flipped.

- **`SEARCH_ADAPTIVE_ROUTING=true`:** short keyword-style lookup queries skip the HyDE rewrite and
  use a smaller candidate pool. Wiki pagination over lookup-shaped queries gets shallower (about 20
  candidates instead of about 50), and `SEARCH_INFER_CONTEXT` is not applied to them.
- **`SEARCH_MULTI_QUERY=0-3`:** that many extra paraphrase arms, fused by max score before ranking.
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (same range, default = `SEARCH_MULTI_QUERY`) caps the
  rewrites a continuation cursor may carry; a cursor with more is rejected, so never lower it
  below the previous `SEARCH_MULTI_QUERY` while cursors are in flight (see Rollback).
- **Prohibition:** `SEARCH_MULTI_QUERY > 0` with `INDEXING_HYBRID_RETRIEVAL=true` fails startup
  (hybrid `baseScore` is not comparable across arms).
- **Dense-statement interaction (D10):** each arm runs the dense statement, which seq-scans
  `embeddings` unless an `INDEXING_HNSW_*` knob is set (Decision 9). Without one, startup logs
  `server: SEARCH_MULTI_QUERY=N multiplies the dense arm ...`. `T_max` will not be measured (decided
  2026-10-17): multi-query is supported only with an `INDEXING_HNSW_*` knob set, and startup will refuse
  otherwise once that change lands.
- **Restart to apply; flip all replicas together.** The cursor gains a trailing extension section; an
  older replica rejects such a cursor loudly (`search_cursor_rejected_total{reason="malformed"}`).
- **Reading the metrics:** `search_route_query_duration_ms{route=lookup|standard|complex|off}` is
  whole-call latency by route. `search_query_duration_ms` is unchanged and the two cover the same
  wall time, so alert on the route series and never sum them. `search_query_arms` is arms used per
  search; a sustained non-zero `search_query_arms_dropped_total` means reduced recall.
- **Rollback:** unset the variables and restart. To keep in-flight cursors paginating, first set
  `SEARCH_MULTI_QUERY=0` and `SEARCH_MULTI_QUERY_CONTINUATION_MAX=<previous N>` for one cursor
  lifetime, then unset the latter. Skipping the drain costs a one-time `malformed` blip in
  `search_cursor_rejected_total`. No schema or data change.
- **`SEARCH_INFER_CONTEXT`:** in the compose allowlist since 2026-10-17 (D11); default off.

### 11. Ingest dedup — `INDEXING_SKIP_UNCHANGED=shadow`, `INDEXING_DEDUP_SALT` (shadow only, default off)

Added by `plan-workstream-7` (Phases 3-4). Both variables are in `docker-compose.yml`'s
env allowlist. Unset = today's behavior. **Decided 2026-10-17: enable `shadow` on dogfood now; the enforce build and its flip for non-`code` documents are pre-approved iff the readout (14 days or 10k eligible deliveries) shows zero hash-match/row-mismatch disagreements. Not yet enabled; no readout recorded:** only `shadow` is built. The
enforce literal (`true`, Phase 4b) is not built and is not accepted by config; no shadow readout has
been recorded, so there is no go verdict and no skip-rate numbers to quote. Nothing in the pipeline
skips work today.

- **`INDEXING_SKIP_UNCHANGED=shadow`:** each non-`code` delivery looks up the stored row's stamp,
  decides whether it would have been skipped, counts it, and then writes exactly as today. Rows are
  identical apart from `ingest_fingerprint` and `updated_at` advancing as before. Any other value is off.
  Enable only after every replica runs the migration-0020 build (an older replica leaves a NULL or
  stale stamp; the row check re-verifies, but the reading is noisier).
- **`INDEXING_DEDUP_SALT`:** operator string (max 128 chars, not a secret) folded into the fingerprint.
  Bumping it makes every stored stamp mismatch, so the next sweep is one full write per document.
- **Build id:** baked into the image by the Dockerfile (`dist/bundle/build-id`); nothing to set.
  Release checklist line: an env-only or out-of-bundle change (chat model, a grammar/dependency
  bump) requires an `INDEXING_DEDUP_SALT` bump. The build id carries a cost: one full enrich/embed
  sweep per deploy whose bundle changed (shadow measures this because the id is in the fingerprint).
  (Chunk-size env overrides are part of the chunker id
  the composition root folds into the fingerprint, so they re-fingerprint on their own.)
- **Kill step:** unset `INDEXING_SKIP_UNCHANGED` and restart. Nothing then reads the stamp. The lookup
  is bounded by a 2000 ms `statement_timeout`, fails open (the write proceeds, `error_open` counted).
  Honest worst case per delivery is about 7 s (pool acquisition 5 s + tenant resolve + 2 s `statement_timeout`),
  not 2 s. Apply the kill step if `indexing_dedup_lookup_seconds` p95 exceeds 1 s.
- **Rollback after reverting to a pre-migration-0020 binary:** set a new `INDEXING_DEDUP_SALT` before
  re-enabling (an old binary can rewrite rows without touching the stamp). Re-running migration 0020
  is idempotent (`IF NOT EXISTS`, `lock_timeout` 5s; if it times out, re-run off-peak).
- **Expected first-sweep cost:** after enabling, and after any salt bump, a whole sweep reads
  `write_no_state`/`write_fingerprint_null`/`write_fingerprint_changed`; that is not a regression.
  A bulk reindex (`ReindexDocument`) is not deduplicated and never stamps (double work by design,
  plan D7: for `N` documents reindexed with the switch on, the next sweep does `N` extra
  enrich+embed passes, then they skip). **WS1 / embedder-migration procedure (D7):** leave the switch
  off through an embedder migration (reindex of the whole corpus) and enable `shadow` first after it;
  otherwise the migration pays one extra full-corpus enrich+embed.
- **Never skips:** `code` documents (`ineligible_code`) and, in practice, webhook documents.
- **Metrics:** `indexing_dedup_total{decision,stamp,source}` (exactly one per delivery),
  `indexing_dedup_content_bytes_total{decision,source}`, `indexing_dedup_lookup_seconds`.
- **Dashboard panels (build in your Grafana; none are provisioned as code):**
  1. skip share per source: `sum by (source)(rate(indexing_dedup_total{decision="unchanged_skip"}[1h])) / sum by (source)(rate(indexing_dedup_total[1h]))` (stays empty until enforce is built)
  2. shadow share: same with `decision="shadow_would_skip"`
  3. non-skip reasons: `sum by (source, decision)(rate(indexing_dedup_total[1h]))`
     (`write_stored_row_mismatch` is the defect signal; above 5% fix it before reading a verdict)
  4. `error_open` share of deliveries (alert input)
  5. `stamp="degraded"` share of writes (alert input)
  6. `graph_pending` share (evidence for a later post-commit-stamp plan)
  7. avoided-work share: `sum by (source)(rate(indexing_dedup_content_bytes_total{decision="shadow_would_skip"}[1h])) / sum by (source)(rate(indexing_dedup_content_bytes_total[1h]))`
  8. `histogram_quantile(0.95, sum by (le)(rate(indexing_dedup_lookup_seconds_bucket[5m])))`
- **Alerts (initial values, no empirical basis; dashboard warnings only until tuned):** `error_open`
  above 5% of deliveries over 15 minutes; `stamp="degraded"` above 50% of writes for 1 hour. The
  pre-enable requirement is that panels 4 and 5 exist and read sane in shadow. Owner: the
  dogfood operator; tune at the first readout (14 days of counters or 10k eligible deliveries,
  whichever is later) and record the values here.
- **Enable procedure (shadow then enforce):** set `shadow` on dogfood, read at least two sweeps
  per source (count, content-byte share, `graph_pending`/`degraded` shares, and every non-skip share),
  record the verdict below. Go builds Phase 4b (which also changes `updated_at` to mean "last content
  change" for non-`code` documents, a wire-visible change); no-go leaves shadow inert.
- **Quoting the skip rate:** quote it net of one per-deploy sweep at the owner's deploy cadence (each
  bundle-changing deploy forces one full sweep, which is not a steady-state miss), read after at least two sweeps.
- **Recorded verdict:** none yet. Not enabled; no shadow numbers recorded. Replace this line with the
  per-source shares and the owner's go/no-go when the dogfood readout exists.
- **Measured cost (2026-10-16, scratch Postgres, `tools/dedup-perf-check.ts 500`, pool max 10):** `writeDocument` insert p50 1.29 ms / p95 2.12 ms and stamped update p50 1.30 / p95 2.03 ms (n=500); `getDedupState` sequential p50 0.27 / p95 0.38 ms (n=500); 40 lookups in flight against pool max 10 p50 11.10 / p95 13.31 ms (n=40). Synthetic single-tenant data, not a dogfood readout.
- **Concurrency figure (D14, derived from code, not measured at scale):** lookups in flight = concurrently syncing containers x delivery parallelism per container. Fan-out is unbounded: `RunDueSyncs` runs every instance and container of a tick under `Promise.all` (`packages/connectors/runtime/src/app/run-due-syncs.ts`, ~l.186-201), so concurrency equals the number of due containers (no cap constant). Per container, `SyncContainer` awaits `indexDocument` one document at a time (`sync-container.ts` l.233), and push delivery is sequential per (tenant, container) (`deliver-push-events.ts`), so parallelism per container is 1. Peak lookups in flight = number of due containers. The pool is `new Pool` in `apps/server/src/main.ts` (~l.553) with no `max`, so node-postgres' default of 10 applies, and `connectionTimeoutMillis: 5_000`. With more than 10 due containers, lookups (and writes) queue for a connection; a wait past 5 s makes the lookup `error_open` (fail open). The 40-in-flight measurement above (p95 13.31 ms) shows queueing cost is small unless writes hold connections long.
- **Metric names:** verified against the installed `@opentelemetry/exporter-prometheus` 0.221.0 in a unit test (not a live server scrape): `indexing_dedup_total`, `indexing_dedup_content_bytes_total` (unit `By`) and `indexing_dedup_lookup_seconds` (`_bucket`/`_sum`/`_count`, unit `s`) export unchanged, with an added `otel_scope_name` label. Confirm once against the running server's scrape at the first dogfood readout.
- **Rollback:** unset + restart. No data change beyond the nullable `ingest_fingerprint` column.

## Prerequisites — compose hardening (LANDED)

The three gaps `docker-compose.yml` originally had, all now fixed:

1. **Named Postgres data volume.** ~~Data currently lands on an anonymous volume~~ —
   `pgdata:/var/lib/postgresql/data` landed, and `docker-compose.yml` additionally now
   pins an explicit top-level `name: knowhow` (2026-09-07) so the project/volume identity
   (`knowhow_pgdata`, etc.) can never silently change if this checkout is moved to a
   differently-named directory.
2. **Restart policies.** `restart: unless-stopped` is set on all three services
   (`server`, `postgres`, `proxy`).
3. **Server port exposure.** The `server` service now publishes every `*_HTTP_PORT`
   surface, bound to `127.0.0.1` (never `0.0.0.0` — the ingress role/Caddy is still the
   only thing that should ever bind a public interface).

**This did NOT prevent real data loss** (see "2026-09-07 data-loss incident" below) —
a named, restart-policy'd, port-published volume is still just as vulnerable to something
*inside* the database dropping its own tables, which is what actually happened. These
three items were the right fixes for what they targeted (accidental `docker compose down
-v`, container churn, unreachability) but were never a complete data-safety story on their
own.

Non-interactive startup additionally needs a Doppler **service token** per environment
(`DOPPLER_TOKEN` in the systemd unit's environment) — `doppler login`'s interactive auth
is a dev-loop convenience, not a service pattern. **Not yet needed**: no systemd unit has
ever actually been installed on this machine (see Rollout order below), so this remains a
documented requirement for when that happens, not a currently-satisfied one.

## 2026-09-07 data-loss incident — root cause and fix

Real indexed data (Confluence + code connector output) was lost from this dev/dogfood
database. Timeline reconstruction (cross-referencing `schema_migrations` timestamps,
`licensing.tenant_state`'s first state transition, and `journalctl`'s container
network-join event, all agreeing to the same second) showed the entire schema was
bootstrapped from nothing on 2026-09-05 ~12:08:54 UTC — so the actual window for data to
have existed on this specific volume before the loss was discovered (2026-09-07 ~09:19
UTC) was at most ~45 hours, not the "a week" initially assumed. Root cause, found via
systematic debugging: `indexing`/`wiki`'s
integration/e2e test suites run real migrations and real `DROP SCHEMA`/`TABLE` teardown
(`docs/rules/rule-testing.md` rule 7), and — because `POSTGRES_DB` locally resolved to the
*same* database `just dev`'s containers use — a local test or mutation-testing run dropped
those two modules' real schema without rolling back their `schema_migrations` ledger rows.
Not a `docker compose down -v`, not a volume issue, not this host's compose config at all —
a test run pointed at production-shaped data because nothing stopped it from being able to.

Fixed at the source, not papered over:
- A dedicated `knowhow_test` database (`docker/postgres-initdb/002-test-database.sql`) —
  `just test-integration` now points there, never at the real `knowhow` database.
- A hard `vitest` `globalSetup` guard (`tools/assert-safe-test-postgres.ts`, wired into
  `vitest.integration.config.ts`/`vitest.mutation.config.ts`) that refuses to run *any*
  integration/e2e/mutation suite if `POSTGRES_DB` ever resolves to `knowhow` again — a
  backstop for invocations that don't go through the justfile (e.g. an ad hoc mutation run).
- Codified as `docs/rules/rule-testing.md` rule 10.
- A related latent defect fixed alongside: `runMigrations`
  (`apps/server/src/bootstrap/migrate.ts`) applied a migration's DDL and recorded it in
  `schema_migrations` as two independent, non-transactional statements; now one atomic
  transaction, so a crash between them can never desync the ledger from the real schema.

Verified end-to-end: the exact suites implicated (indexing's and wiki's full integration
tests, 345 tests) run clean against `knowhow_test`, and the real dev database's
tenant/migration/table counts are provably unchanged before and after.

## Local backup (dogfood stopgap, added 2026-09-07)

Independent of the root-cause fix above (defense in depth, not redundant with it):
`infra/ansible/roles/backup/` (nightly `pg_dump` → age → object storage) only ever runs
against `hosts: managed` (see that role's README) — until this machine actually runs the
resident systemd deployment described above, it gets none of that automated protection.

Stopgap until dogfood is actually provisioned via Ansible: `just db-backup` /
`just db-restore <file>` (justfile) do a plain, unencrypted, disk-local `pg_dump`/`psql`
round-trip against the local compose stack, and `just down` now runs `db-backup`
automatically before stopping anything. `just db-status` prints tenant/migration/
connector-state row counts — run it after any stop/start cycle as a canary; a count that
unexpectedly drops to zero is the signal to stop and investigate immediately rather than
discover it days later.

This is explicitly **not** equivalent to `roles/backup`'s guarantees: the dump lives on
the same disk as the live data (no protection against disk failure, and `backups/` is
gitignored so it doesn't even leave the machine), and nothing runs it automatically. Once
this host is provisioned via `infra/ansible` as real dogfood (Rollout order below), fold
it into `roles/backup` (or a dogfood-scoped variant of it) instead of leaving this manual
step as the permanent answer.

## Rollout order

1. **DONE.** Compose hardening (prerequisites above).
2. **Code complete, NOT yet applied.** `infra/ansible/roles/{docker,knowhow,ingress}` are
   fully written (systemd unit template, `tailscale serve` mapping, the daemon.json DNS
   fix, everything `playbook.yml`'s `dogfood` play wires) — but `ansible-playbook` has
   never actually been run against this machine. There is no `/opt/knowhow`, no
   `knowhow.service`. What's running today is still the plain `just dev` foreground loop
   from this git checkout, functioning as a de facto (not actual) dogfood instance — which
   is exactly the gap the 2026-09-07 incident exposed. Running this playbook for real is
   the highest-leverage remaining step: it separates the persistent knowledge base from
   whatever's being actively edited in this checkout, and gets automated backups
   (once `roles/backup` is extended to the `dogfood` group — with the managed track dropped
   2026-09-10, dogfood would become this role's only remaining consumer, not one of two).
3. **Not started.** Dogfood for a few weeks; let `llm-usage/` establish real per-source
   enrichment cost. Blocked on step 2 actually running.
4. ~~Not started. Decide GHCR owner; complete the `docker-push` stub.~~ **DROPPED 2026-09-10** —
   was only needed for the managed release flow (Decision 4).
5. ~~Not started. Provision the VPS, add to inventory as `managed`, go live.~~ **DROPPED
   2026-09-10** — no managed environment to provision (see status note at top).

## Decision log

**Rows 2, 3 (partially), 5 (partially), 7, and 8 below describe the now-dropped managed
environment; retained for reference, not active.**

| # | Question | Decision |
|---|---|---|
| 1 | Orchestration platform? | None — one host per environment, docker compose, same stack everywhere (Decision 1) |
| 2 | Where does the managed SaaS run? | ~~Single Hetzner-class VPS, ≈ €8–15/mo, 8–16 GB RAM~~ **DROPPED 2026-09-10 — no managed SaaS** (Decision 1) |
| 3 | Managed Postgres? | Impossible (Apache AGE) regardless — self-run custom image; the "nightly `pg_dump` to object storage" half was managed-only and is **DROPPED 2026-09-10** (Constraints, Decision 1) |
| 4 | Dogfood host? | Developer machine, resident via systemd + Doppler service token, tailnet-only ingress (Decisions 1–2) |
| 5 | LLM provider per environment? | Dogfood: LM Studio (free, local). ~~Managed: Bedrock cheap tier (pay-per-token, tracked by `llm-usage/`)~~ **DROPPED 2026-09-10** (Decision 1) |
| 6 | Configuration management tool? | Ansible — one inventory, now one active group (`dogfood`; `managed` dropped 2026-09-10), roles for docker/knowhow/ingress active, backup/hardening dropped, in-repo under `infra/ansible/` with an ADR when created (Decision 3) |
| 7 | How do images reach the VPS? | ~~GHCR pull, `-managed` tag pinned in Ansible vars; VPS never builds~~ **DROPPED 2026-09-10 — no VPS** (Decision 4) |
| 8 | Managed-environment alerting? | ~~Minimal log-based cron check (`tools/managed-alert-check.ts`), wired via `infra/ansible/roles/alerting/`~~ **DROPPED 2026-09-10 — no managed environment** — self-hosted-enterprise alerting remains the customer's own responsibility, unchanged (Decision 6) |
| 9 | Search retrieval switches? | `SEARCH_INCLUDE_SUMMARIES`, opt-in, restart to apply, listed in the compose allowlist; (1) restart to apply and flip all replicas together (page-2 cursors invalidate once); (2) grep `raptor-job:` lines, error level = emptied set, remedy = lower `INDEXING_RAPTOR_INTERVAL_MS` + restart; (3) wiki and Ask share the switch; (4) rollback = unset + restart, `INDEXING_RAPTOR_TENANT_IDS` also gates `ResolutionScheduler`. Detail: Decision 8, `plan-workstream-4` 3a |
| 10 | Dense retrieval settings? | `INDEXING_HNSW_EF_SEARCH` / `INDEXING_HNSW_ITERATIVE_SCAN`, opt-in and unset by default, restart to apply, listed in the compose allowlist; metrics `indexing_dense_arm_duration_ms` / `indexing_dense_arm_short_total`; rollback = unset + restart. Detail: Decision 9, `plan-workstream-5` |
| 11 | Query routing and multi-query? | `SEARCH_ADAPTIVE_ROUTING` / `SEARCH_MULTI_QUERY` (+ `SEARCH_MULTI_QUERY_CONTINUATION_MAX`), opt-in and unset by default, restart to apply, flip all replicas together, listed in the compose allowlist; hybrid x multi-query forbidden; metrics `search_route_query_duration_ms{route}` (overlaps `search_query_duration_ms`, never sum), `search_query_arms`, `search_query_arms_dropped_total`; rollback = unset + restart. Detail: Decision 10, `plan-workstream-6` |
| 12 | Ingest dedup? | `INDEXING_SKIP_UNCHANGED=shadow` / `INDEXING_DEDUP_SALT`, opt-in and unset by default, shadow only (enforce `true` unbuilt, pending a recorded go verdict; no readout recorded); kill step = unset + restart; salt bump after any out-of-bundle change or old-binary revert; metrics `indexing_dedup_total`, `indexing_dedup_content_bytes_total`, `indexing_dedup_lookup_seconds`. Detail: Decision 11, `plan-workstream-7` |

## Open questions

- **GHCR owner/org and credentials** — ~~blocks Decision 4's un-stubbing~~ (that reason dropped
  2026-09-10 with the managed release flow); still listed as open by `spec-self-hosted.md` for
  the *customer* self-hosted image's registry distribution channel, which is unrelated to the
  now-dropped managed environment and remains a live open question there.
- ~~**Final VPS provider/size** — Hetzner-class is decided in kind; the exact provider, region,
  and size are picked at rollout step 5, informed by dogfood resource usage.~~ **Moot 2026-09-10
  — no VPS.**
- ~~**Backup target** — B2 vs R2 (both ≈ pennies/mo); picked when the `backup` role lands.~~
  **Moot 2026-09-10 — the `backup` role's only planned consumer (managed) is dropped**; would
  only resurface if `backup` is later repurposed for dogfood (Rollout order step 2's note).

## Non-goals

- **Customer self-hosted packaging/distribution** — `spec-self-hosted.md`.
- **License verification/enforcement** — `spec-licensing.md`.
- **CI/CD pipelines** beyond `just docker-push` (automated test-gated release trains can
  come later; nothing here precludes them).
- **High availability / multi-node scaling** — deliberately out of scope; the growth path
  in Decision 1 is the answer to "what when it outgrows one box."

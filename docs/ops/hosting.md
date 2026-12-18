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
covers going forward.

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
| Server image | built locally | ~~pulled from GHCR~~ |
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
  and eviction flakiness make it a poor base for a SaaS. Acceptable as a second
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
outbound HTTP) for full timeout cycles — the fix is `"dns-search": ["."]` in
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
~~The VPS never builds — it pulls the image from GHCR, published by
`just docker-push`... Deploying a new version = push new image, bump the pinned tag in Ansible
vars, re-run the playbook.~~ **Dropped 2026-09-10** — no VPS, no managed environment, no need to
un-stub `just docker-push`'s GHCR credentials for this purpose.

### 6. Managed-environment alerting — minimal, log-based, scoped to managed only, WIRED
**DROPPED 2026-09-10 — no managed environment left to alert on.** `infra/ansible/roles/alerting/`
joins `backup`/`hardening` (Decision 3) as managed-only infrastructure that already exists on
disk but is no longer part of the active plan; whether to remove it is the same separate,
not-made-here decision noted in Decision 3. Retained below for reference.

This system has no alerting/paging infrastructure of its own today. `tools/managed-alert-check.ts`
is a grep-and-notify check against `server`'s own `docker compose logs` (the actual centralized
log destination on this stack — see Decision 1; there is no separate log aggregator), plus a basic
HTTP reachability check against this deployment's own `/health` route. The log events it greps for
(a one-off SSO cutover) are no longer emitted, so only the reachability check can fire.

**Cron wiring and a real notification channel are `infra/ansible/roles/alerting/`'s job**
(2026-09-09 plan-audit fix — closing a gap where the script existed and was unit-tested but
had never actually been scheduled or connected to anything). Every 5 minutes on the managed
host, a wrapper script runs `pnpm ops:managed-alert-check` and pings a
`knowhow_alerting_healthcheck_ping_url` (e.g. a healthchecks.io check) ONLY on a clean exit —
the same dead-man's-switch mechanism `roles/backup` already uses for the nightly backup. A
failed run, a crashed cron, or a genuine finding all mean no ping, so the monitoring
service's own grace-period alert is what actually notifies a human. See
`infra/ansible/roles/alerting/README.md` for the full design and, critically, the
induced-failure drill that proves this chain actually fires end-to-end.

**Scope: the managed environment only.** For self-hosted deployments, alerting
remains the customer's own operational responsibility, same as every other production alert
in their deployment.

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
the first tenant row written, and `journalctl`'s container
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
  integration/e2e/mutation suite unless `POSTGRES_DB` names a test database ("test" or "ci"
  as a whole word) — a
  backstop for invocations that don't go through the justfile (e.g. an ad hoc mutation run).
- Codified as `docs/rules/rule-testing.md` rule 10.
- A related latent defect fixed alongside: `runMigrations`
  (`apps/server/src/bootstrap/migrate.ts`) applied a migration's DDL and recorded it in
  `schema_migrations` as two independent, non-transactional statements; now one atomic
  transaction, so a crash between them can never desync the ledger from the real schema.

Verified end-to-end: the exact suites implicated (indexing's and wiki's full integration
tests, 345 tests) run clean against `knowhow_test`, and the real dev database's
tenant/migration/table counts are provably unchanged before and after.

## GitHub project sources (Phases 7A-7D, added 2026-12-18)

Off by default. To let admins add GitHub repositories to a project, set (in Doppler, per environment):

| Variable | Meaning |
|---|---|
| `PROJECTS_GITHUB_ENABLED` | `true` turns on the GitHub App connection flow. Needs `PROJECTS_ENABLED=true`. |
| `PROJECTS_GITHUB_PAT_ENABLED` | `true` also accepts a pasted fine-grained token (the App is preferred). |
| `PROJECTS_CREDENTIAL_ENCRYPTION_KEY` | 32 random bytes, base64. Seals app keys and pasted tokens at rest. Losing it makes every stored credential unreadable (sources fail with a plain reason; reconnect to recover). |
| `PROJECTS_CREDENTIAL_PREVIOUS_KEYS` | Comma-separated old keys, still accepted for reading during a rotation. |
| `PROJECTS_GITHUB_PUBLIC_BASE_URL` | The https URL GitHub redirects the admin's browser to (this host, as the admin reaches it). Required for the App flow. On a tailnet-only host GitHub itself never calls it, only the browser does; this is untested against real GitHub. |
| `PROJECTS_MIRROR_ROOT` | Directory for the repository copies. Put it on a persistent volume sized for the quotas. |
| `PROJECTS_MIRROR_*` | Limits: per-repository bytes, per-tenant bytes, fetch timeout, concurrency, minimum fetch interval (defaults in `projects-github.config.ts`). |

**Rotating the key.** (1) Move the current key to `PROJECTS_CREDENTIAL_PREVIOUS_KEYS`, set a new `PROJECTS_CREDENTIAL_ENCRYPTION_KEY`, redeploy. (2) Run `pnpm rewrap:project-secrets` against that environment's database (idempotent; safe to re-run if interrupted; prints counts, never a secret). (3) When it reports zero failures, drop the old key. Never run it against a database you do not mean to change.

**Turning Projects off again (`PROJECTS_ENABLED=false`).** Redeploy with the flag unset. All `/api/accounts/projects*` routes return 404 and the admin Projects screen shows a "not enabled" notice. Nothing is deleted: project rows, sealed credentials and repository copies stay, so turning the flag back on restores them. The project policy tier in `indexing/` stays active on purpose, so a container a project owned keeps its LLM-off policy and is never indexed with an LLM-on default. Clear `PROJECTS_MIRROR_ROOT` yourself if you want the disk back. Turning only GitHub off (`PROJECTS_GITHUB_ENABLED=false`, `PROJECTS_GITHUB_PAT_ENABLED=false`) leaves projects working and removes the GitHub routes; stored credentials are kept. (Not verified: what happens to sources already syncing from GitHub.)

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
| 8 | Managed-environment alerting? | ~~Minimal log-based cron check (`tools/managed-alert-check.ts`), wired via `infra/ansible/roles/alerting/`~~ **DROPPED 2026-09-10 — no managed environment** — self-hosted alerting remains the customer's own responsibility, unchanged (Decision 6) |
| 9 | Search retrieval switches? | `SEARCH_INCLUDE_SUMMARIES`, opt-in, restart to apply, listed in the compose allowlist; (1) restart to apply and flip all replicas together (page-2 cursors invalidate once); (2) grep `raptor-job:` lines, error level = emptied set, remedy = lower `INDEXING_RAPTOR_INTERVAL_MS` + restart; (3) wiki and Ask share the switch; (4) rollback = unset + restart, `INDEXING_RAPTOR_TENANT_IDS` also gates `ResolutionScheduler`. Detail: Decision 8, `plan-workstream-4` 3a |
| 10 | Dense retrieval settings? | `INDEXING_HNSW_EF_SEARCH` / `INDEXING_HNSW_ITERATIVE_SCAN`, opt-in and unset by default, restart to apply, listed in the compose allowlist; metrics `indexing_dense_arm_duration_ms` / `indexing_dense_arm_short_total`; rollback = unset + restart. Detail: Decision 9, `plan-workstream-5` |
| 11 | Query routing and multi-query? | `SEARCH_ADAPTIVE_ROUTING` / `SEARCH_MULTI_QUERY` (+ `SEARCH_MULTI_QUERY_CONTINUATION_MAX`), opt-in and unset by default, restart to apply, flip all replicas together, listed in the compose allowlist; hybrid x multi-query forbidden; metrics `search_route_query_duration_ms{route}` (overlaps `search_query_duration_ms`, never sum), `search_query_arms`, `search_query_arms_dropped_total`; rollback = unset + restart. Detail: Decision 10, `plan-workstream-6` |
| 12 | Ingest dedup? | `INDEXING_SKIP_UNCHANGED` (`shadow` or `true`) / `INDEXING_DEDUP_SALT`, opt-in and unset by default; `true` skips unchanged documents, `code` included; kill step = unset + restart; salt bump after a chat-model, prompt, chunker-code or parser change, or an old-binary revert; metrics `indexing_dedup_total`, `indexing_dedup_content_bytes_total`, `indexing_dedup_lookup_seconds`. Detail: Decision 11, `plan-skip-unchanged-ingest` |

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
- **CI/CD pipelines** beyond `just docker-push` (automated test-gated release trains can
  come later; nothing here precludes them).
- **High availability / multi-node scaling** — deliberately out of scope; the growth path
  in Decision 1 is the answer to "what when it outgrows one box."

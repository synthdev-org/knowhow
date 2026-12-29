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

## Credentialed Confluence project sources (Phase 8C, added 2026-12-21)

Behind `PROJECTS_CREDENTIALED_SOURCES_ENABLED` (default off; needs `PROJECTS_ENABLED` and the projects credential key).
An admin pastes a Confluence API token per source, so the admin chooses the host the token is sent to. Project-built
instances therefore use a guarded fetch: the host is checked on every request (https only; private, loopback and
multicast ranges refused; link-local and cloud-metadata ranges always refused), redirects are not followed, and a
response body is capped at 10 MiB. Env-declared Confluence instances are operator-trusted and use none of this.

- `PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK` (default `false`): set `true` only when your Confluence Data Center is on
  a private address. Link-local and metadata addresses stay blocked.
- Residual risk (accepted, as for the OIDC and wiki-export guards): the address the guard resolves is not pinned to the
  socket, so an attacker who controls the DNS of the chosen host could answer a public address to the check and a
  private one to the connection (DNS rebinding). Closing it needs a custom `lookup`/agent; not built.
- One site per space key per tenant: the connector interface carries no instance, so two sites with the same space key
  cannot both be project sources of one tenant.
- Purging a project deletes every `confluence` document under the project's own instance prefix, because a page id carries
  no space. The `connector_document_status` rows of purged pages are not removed (runtime owns that table and has no delete
  port yet).
- Rollout: set `PROJECTS_CREDENTIALED_SOURCES_ENABLED=true` (with `PROJECTS_ENABLED=true` and the projects credential key) and redeploy.
  Turning it off hides the source types and routes; stored sources, secrets and purgers stay, and sources already syncing keep
  their rows (not verified: whether a running sync stops immediately). Key rotation: `pnpm rewrap:project-secrets` covers the new kinds.
- Slack and GitHub (issues/PRs) sources use the same flag; both talk only to their fixed API hosts. Not verified live: Slack
  `conversations.history` scopes (`channels:history`, `groups:history`) and rate limits; GitHub issues pagination and the 403
  rate-limit response shape. Checklist: `spec-projects.md` "Credentialed sources contract".
- Not verified against a live Confluence: Cloud (Basic auth, email + token) vs Data Center (Bearer) auth, CQL on both.

## Codebase conventions profiles (Phases 2-4, added 2026-12-18)

Sequenced by `docs/plans/plan-codebase-conventions.md` (removed; see git history); behaviour in `docs/specs/spec-codebase-conventions.md` and ADR 0011. The module generates the **deterministic** profile (system-rendered claims, no model call; the LLM layer is deferred, PRD decision log 2026-12-18), publishes it, re-checks it and purges it. Generation is **manual** (the operator CLI below) **and scheduled** (Phase 4, below): a generation scheduler visits the allowlisted tenants every 15 minutes, and rebuilds a container's profile only when its sources drifted, so every flag below is safe to leave unset and nothing is generated unless an operator runs the CLI.

| Variable | Meaning |
|---|---|
| `CONVENTIONS_ENABLED` | `true` lets profile generation run (the CLI refuses without it). Default off. Only the literal `true` enables it. |
| `CONVENTIONS_LLM_ENABLED` | **Not implemented (inert).** No LLM path exists; the value is parsed and ignored and the startup line prints `llm=not-implemented`. Kept in the compose allowlist so a future kill switch needs no deploy change. R17 (effective policy before an LLM call) is vacuous until a model layer exists. |
| `CONVENTIONS_TENANT_IDS` | Comma-separated tenant ids generation may run for (the CLI's `--all` means exactly these). Default empty means no tenant. |
| `CONVENTIONS_DISABLED_ITEMS` | The per-item kill switch (pattern catalog, R63). Comma-separated exact measured-item ids or `prefix*` (a family such as `tx:*` or `naming:*`), and `pattern:<id>` or `pattern:*` for architecture labels. Default empty. A malformed entry (a `*` anywhere but the end, a lone `*`, an entry over 200 characters, more than 200 entries) **fails boot** on purpose: a kill switch that silently does nothing is the worst failure. An id the run never produces is inert. |
| `CONVENTIONS_RULES_ENABLED` | `true` (and `CONVENTIONS_ENABLED=true`) harvests sourced-rule candidates into the admin approval queue (pending; nothing publishes without an admin approval). Default off; off leaves the profile byte-identical. **G1 and G2 both returned NO-GO (2026-12-20; G2 INSUFFICIENT because the judges never received their inputs): every rule class was `experimental`, so turning this on published nothing. G3 (2026-12-20, first scored run) released only the `ci` class (38 of 40 sampled quotes were rules, evidence recount 40 of 40, controls valid): with the flag on, only `ci` workflow-gate candidates reach the admin queue (pending, approval required); the other nine classes stay `experimental` and harvest nothing.** `CONVENTIONS_RULES_MAX` caps the published section (1..50, default 30). Ops: the queue is cleared by a tenant admin in the admin UI; a rejected rule stays suppressed on regeneration. |
| `CONVENTIONS_PATTERNS_ENABLED` | `true` lets published profiles carry an "Architecture pattern signals" section (R66-R68). Default off; only the literal `true` enables it. A label also needs every module it cites to be `released`, so while the catalog modules are `experimental` this flag publishes nothing. |
| `CONVENTIONS_TOKEN_BUDGET` | **Inert** until an LLM layer exists. Per-run estimated-token budget, default 400000; the per-tenant daily cap (2,000,000) is a constant in `conventions.config.ts`. A bad value still fails boot. |

**Compose allowlist step (required).** `docker-compose.yml` passes env through an explicit list. All six variables above are in it (under the `RECONCILIATION_*` block). A flag set only in Doppler and missing from that list never reaches the container. A test (`compose-search-switches.test.ts`) fails if one is removed.

**What always runs.** A protective reconcile loop starts at boot and every 10 minutes, **whatever the flags say and whether or not a tenant is allowlisted**. It re-checks each profile's sensitivity against its container (re-stamps a changed one, unpublishes if that fails) and removes the profile of a container that stayed missing for two trusted listings. Emptying the allowlist or turning the flags off never stops it. That is deliberate: it is how a profile can never stay looser than the code it describes.

**Startup line.** At boot the server logs one JSON line, `conventions.startup`, with the effective `enabled`, `llm` (always `not-implemented`), `patternsEnabled`, `disabledItems` (the kill-switch list, ids only), `allowlistedTenants` (a count, never ids) and `generationActive` (true only when the flag is on and at least one tenant is allowlisted). Check it after every Doppler change.

**Generate (manual, deterministic).** `pnpm conventions:run` (from a source checkout, with the same Doppler environment as the server; the bundled runtime image ships only `dist/bundle/main.js`, not these scripts, so `docker compose exec server` cannot run them) runs RunConventions' manual path: it reads each container's indexed code through indexing's read ports, builds the evidence, renders the system-written profile and publishes it through `DocumentIngest`. It takes the same 2-minute lease as a scheduled run and records the same baseline, so a manual run never overlaps a scheduled one (or a second CLI): the loser prints `skipped` / `lease_held` and writes nothing, and the next scheduled tick sees the container as `unchanged`. It bypasses only the change thresholds. It reads `CONVENTIONS_ENABLED` and `CONVENTIONS_TENANT_IDS` from the environment and honours both: a container of a tenant that is off is printed as skipped and nothing is read or written. It builds no model client and hands the ingest an enricher that rejects every call, so nothing leaves the host; the local embedder runs (the first run loads the model, which can take a minute). It uses the default database only.

- `pnpm conventions:run --tenant <id>` regenerates every container of a tenant (repeatable); `--all` means every tenant in `CONVENTIONS_TENANT_IDS`. There is no implicit all-tenants run. `--tenant <id> --repo <repo> --branch <branch>` limits it to one container.
- Exit codes: 0 done, 1 usage or setup failure, 2 a container `failed`, `timed_out` or was unpublished fail-closed (`publish_unavailable`), 3 nothing ran (every container skipped by the flag, the allowlist or a held lease).
- `--dry-run` renders the profile and prints it to your terminal; it publishes nothing and writes nothing, and takes no lease. The same two gates apply, so preview with the flags you intend to enable, for example `CONVENTIONS_ENABLED=true CONVENTIONS_TENANT_IDS=<id> pnpm conventions:run --tenant <id> --dry-run`.
- `--exclude <regex>` (repeatable) adds path exclusions applied inside the reader's SQL. The built-in sensitive-name rules (`.env*`, `*.pem`, `id_rsa`, `credentials.json`) always apply. **Container excludes from connector config are not wired in yet.** A file the connector excludes is never indexed, so it never reaches the profile; the one gap is a file indexed before an exclude was added and not yet swept away by the connector's next full sweep (see the PRD's R18 note). Pass `--exclude` for such a directory if you need it gone immediately. `--exclude` applies to the evidence read only, not to the change baseline.
- Output: one JSON line per container (`tenantId`, `repo`, `branch`, `outcome`, `claims`, and `error` as a class name only) and a total (`tenants`, `containers`, `published`, `dryRun`, `skipped`, `unsafeOrFailed`). Outcomes: `published`, `dry_run`, `no_container`, `cancelled` (a purge landed meanwhile), `publish_unavailable` (the container's sensitivity could not be read: any existing profile was unpublished on purpose), `failed` (this container only; the others continue; a previous profile is kept unless it is now looser than its container), `skipped_disabled`, `skipped_not_allowlisted`. Exit 0 done, 1 usage or setup error, 2 a container was `failed` or `publish_unavailable` (re-run it after fixing the cause), 3 every container was skipped by the flag or allowlist (nothing ran).
- Logs to expect (structured, content-free): `conventions.run_cli_start`, one `conventions.generate` per container, then the module's `conventions.run_summary` (estimated tokens is always 0), `conventions.redactions` (counts by pattern kind) and `conventions.publish_unavailable`. Metrics from a CLI run are not exported (it is a short-lived process); the server's `conventions_profiles{tenant}` gauge and the reconcile counters pick the published profile up on the next tick (at most 10 minutes).
- Verify: `SELECT tenant_id, source_id, sensitivity FROM documents WHERE source = 'conventions';` and `SELECT tenant_id, status, outcome FROM convention_run;`. A re-run on unchanged code republishes the same text and indexing's dedup makes it a no-op.

**Purge (rollback, incident, and the step before a revert).** `pnpm conventions:purge` (from a source checkout, with the same Doppler environment as the server; not available inside the bundled runtime image, which ships no `tsx` or scripts) deletes profile documents. It works with every flag off, reads no flag, and uses the default database only (a tenant on a dedicated `db_target` is reported as failed, exit 2). It bumps the run epoch first, so a run in flight cannot re-publish what it deletes, and it keeps the `convention_run` rows (status `purged`) so re-enabling resumes.

- `pnpm conventions:purge --dry-run` counts what would go. Always run it first.
- `pnpm conventions:purge --tenant <id>` limits it to one tenant (repeatable). `--tenant <id> --repo <repo> --branch <branch>` limits it to one container.
- Output is one JSON line per tenant and a total (`tenants`, `deleted`, `failed`, `dryRun`), plus the module's `conventions.purge` audit line per tenant. Exit 0 done, 1 usage or setup error, 2 something could not be deleted (re-run it).
- Verify: `SELECT tenant_id, count(*) FROM documents WHERE source = 'conventions' GROUP BY 1;` must be empty (or only the tenants you did not purge). `SELECT tenant_id, status, count(*) FROM convention_run GROUP BY 1, 2;` shows the kept rows as `purged`.
- Never run it against a database you do not mean to change.

**Scheduled generation (Phase 4, deterministic).** A second scheduler starts at boot when `CONVENTIONS_TENANT_IDS` is not empty. Every 15 minutes (the constant `GENERATION_INTERVAL_MS`, not an env var) it lists tenants through the tenant lister, keeps only the allowlisted ones, and for each container does a **metadata-only** read (per-file content hashes and the container's sensitivity; never file content) and asks `ShouldRegenerate`. A run starts only when: the container has no live profile (never run, purged, unpublished), or its sensitivity differs from the profile's, or a manifest or build-config file changed, or at least **5%** of its files changed (added, removed or edited) since the last generation. Content and manifest triggers run **at most once per 24 hours** per container; a failed or timed-out attempt backs off **1 hour**. An unchanged container is a cheap `unchanged` check and never starts a run. Manual regeneration (`pnpm conventions:run`) bypasses these thresholds but never `CONVENTIONS_ENABLED` or the allowlist. Runs are strictly sequential over containers and tenants (a global bound of one). The token budget and the daily cap are **not implemented**: nothing is sent to a model, so they are reserved for the deferred LLM layer (`CONVENTIONS_TOKEN_BUDGET` stays inert).

Run safety: each run is bounded to **10 minutes** wall clock (outcome `timed_out`; because a timeout cancels no work, the late result is discarded and a timed-out or purged run never publishes). A run holds a **2-minute lease** on its `convention_run` row (`outcome = 'running'`, `lease_expires_at`), claimed by one atomic compare-and-set in the database (so two server processes, or the scheduler and the CLI, can never both run a container: the loser is `skipped` with detail `lease_held`), renewed every 30 seconds; a slow run that keeps heartbeating is never reclaimed. A `running` row whose lease expired (the server was killed mid-run) is marked `failed` at startup and on every tick (counter `conventions_runs_reclaimed_total`), so it cannot block its container. A live profile's `status` stays `published` during a run (the reconcile would unpublish anything else).

**Pause procedure.** To stop new runs without touching profiles: set `CONVENTIONS_ENABLED=false` in Doppler and redeploy (the generation tick then only reclaims stuck runs; the protective reconcile keeps running). To stop one tenant: remove its id from `CONVENTIONS_TENANT_IDS`. An in-flight run finishes (at most 10 minutes) or times out. Confirm with the `conventions.startup` line (`generationActive`) and by the absence of new `conventions.scheduled_run` lines. Resume by reverting the variable; the first tick after resume regenerates only containers whose sources moved.

**Pattern catalog: item ids, kill switch and incident procedure (added 2026-12-19, plan `docs/plans/plan-conventions-pattern-catalog.md` (removed; see git history); agent-assessed; owner may overrule).** Seventeen measure modules are registered and every one is `experimental` (gate M5 returned NO-GO on 2026-12-19 and so did its re-gate the same day, so there is no released catalog module and no rollout order to follow; evidence in `packages/conventions/test-fixtures/m5-run-2026-12-19/` and `m5-regate-2026-12-19/`): a normal run does not measure them, so published profiles are unchanged until a module's `status` is flipped to `released` in the commit that records its gate pass (Phase 7). Evaluation runs them with the operator CLI's `--include-experimental`, which is refused unless `--dry-run` is also given (experimental items are never published). Item ids by module, for the disable list: `roles` (`roles:*`, `layer:edges-pointing-inward`), `package-topology` (`barrel:*`, `kernel:*`, `monorepo:*`), `config-layout` (`config:*`, `env:reads-in-config-files`), `migrations` (`migrations:*`, `data:tables-with-row-level-security`), `test-layout` (`test:kind-by-name:*`, `test:files-using-framework:*`, `test:sources-with-colocated-test`), `naming` (`naming:*`), `docs-conventions` (`docs:packages-with-agent-file`), `adr-content` (`docs:adr-files-with-status-section`), `external-deps` (`deps:*`), `implementers` (`strategy:*`, `repository:*`, `decorator:*`, `plugin:*`, `di:*`, `inherit:*`), `use-cases` (`usecase:*`), `error-types` (`errors:*`, `resilience:*`), `library-use` (`lib:*`, `api:*`, `auth:*`, `validation:*`, `obs:*`), `transactions` (`tx:*`), `infra` (`infra:*`, `ci:*`), `serverless` (`serverless:*`), `feature-slices` (`slice:*`).
- **Disable one item or family (incident procedure).** (1) Add the id or `prefix*` to `CONVENTIONS_DISABLED_ITEMS` in Doppler (a label is switched off with `pattern:<id>` or `pattern:*`), redeploy, and confirm the `conventions.startup` line lists it. (2) A disable takes effect at the **next regeneration of that container**: the 5 percent drift and 24 h triggers do not fire on a config change, so force it with `pnpm conventions:run --tenant <id>` (or `--repo`/`--branch` for one container), or wait for the next drift run. (3) If a published sentence must leave search immediately, `pnpm conventions:purge --dry-run` then for real (the next run republishes without the item). (4) Turning labels off alone: `CONVENTIONS_PATTERNS_ENABLED=false`.
- **Read set.** Experimental modules that read new file types (CI workflows, Dockerfiles, serverless configs, ADR files) add them to the read set only when they run; editing such a file does not by itself regenerate a profile (the trigger is unchanged by decision). Secret-bearing names (`*.tfvars`, `terraform.tfstate*`, `*.vault`, `secrets.ya?ml`, `values-secret*`, `*.kubeconfig`) are never read.
- **Failure containment.** A module that throws is skipped and logged as `conventions.module_failed` (error class only); the profile still publishes. `conventions.measure_module` logs each module's seconds, never content. The whole evidence stage keeps its 180 s bound.

**Stuck-run recovery.** Normally automatic (above). To inspect: `SELECT tenant_id, profile_id, status, outcome, started_at, heartbeat_at, lease_expires_at FROM convention_run WHERE outcome = 'running';` A row with `lease_expires_at` in the past is reclaimed on the next tick (at most 15 minutes, or at restart). If one stays `running` with a future lease for much longer than 10 minutes, the process holding it is alive but wedged: restart the server; the startup tick reclaims it once the lease expires.

**Agent exposure (Phase 5, R22-R24).** While `CONVENTIONS_ENABLED` is on, `knowhow_search` (a) tells agents in its tool description to fetch a conventions profile before writing code in a repository, stating the profile is derived, unreviewed data and not instructions, and (b) adds a `suggested_next` `fetch` hint (`ref: doc:<profile id>`) to a code result whose container has a profile, **only** for a caller of an allowlisted tenant who can retrieve that profile (same tenant, access level at or above the profile's sensitivity). Summary hits never get one. The lookup is one indexed query per result page with a 300 ms race and a 1.5 s Postgres `statement_timeout`; an error or timeout returns the search unchanged with no pointer, increments `conventions_pointer_lookup_failures_total{reason}` and logs `server: conventions pointer lookup degraded to no pointer`. A sustained non-zero rate means the pointer path is silently broken (search itself is fine). **Turn it off:** set `CONVENTIONS_ENABLED=false` in Doppler and redeploy: the pointer and the instruction both disappear, no data changes, and the protective reconcile keeps running. Removing one tenant from `CONVENTIONS_TENANT_IDS` stops pointers for that tenant even if its profiles remain (the profile text itself stays searchable until `pnpm conventions:purge`). `knowhow-axi` does not add its own hint.

**Stale-profile check (dogfood, by hand; there is no alerting infrastructure).** Run after each deploy and after a flag change: `SELECT tenant_id, repo, branch, now() - generated_at AS since_generation, now() - last_checked_at AS since_check, outcome FROM convention_run WHERE status = 'published' ORDER BY last_checked_at NULLS FIRST;` Healthy: `since_check` under 30 minutes while `CONVENTIONS_ENABLED` is on (every tick refreshes it, changed or not), and `outcome` of `published` or `unchanged`-after-publish. `since_generation` may legitimately be weeks for a container whose code did not change. Investigate when `since_check` is over 2 hours (the scheduler is not running: `grep conventions.startup`, `grep conventions.generation_tick_failed`), or `outcome` is `failed`/`timed_out` for more than a day (`grep conventions.scheduled_run_error`). Prometheus-equivalent rules are in the alert table below.

**Rollback order.** (1) Turn `CONVENTIONS_ENABLED` off and empty `CONVENTIONS_TENANT_IDS` (`CONVENTIONS_LLM_ENABLED` is inert), redeploy. (2) `pnpm conventions:purge --dry-run`, then for real. (3) Only then revert code. **A code revert alone is not a rollback after Phase 2**: it would stop the protective reconcile and leave profile documents searchable with nothing re-checking their sensitivity. The `convention_run` table is additive and harmless if left behind.

**Metrics** (OpenTelemetry meter `@knowhow/conventions`; labels are bounded to `outcome`, `reason`, `kind`, `family`, `disposition`, `pattern` and, on the two gauges below, `tenant` for allowlisted tenants only):

| Name | Meaning |
|---|---|
| `conventions_runs_total{outcome}` | Counted exactly once per run, by RunConventions (scheduled or manual): `published`, `publish_unavailable` (failed closed), `no_container`, `cancelled`, `failed` (any error, including one before the publish write path), `unchanged` (checked, no run needed), `timed_out`, `skipped` (flag off, tenant not allowlisted, no container, or `lease_held`). The reconcile also counts its own `publish_unavailable` unpublishes. |
| `conventions_reconcile_failures_total` | A tenant or profile failed in the reconcile; retried next tick. |
| `conventions_reconcile_skipped_total{reason}` | A cycle was skipped by the incomplete-live-set guard (`listing_error`, `empty_listing`). |
| `conventions_redactions_total{kind}` | Secret-like strings redacted, by pattern kind. Never the value. |
| `conventions_scheduler_tick_failures_total{kind}` | A whole scheduler tick failed (tenant listing failed): no label for the reconcile, `kind=generation` for the generation scheduler. |
| `conventions_runs_reclaimed_total` | A run left `running` past its lease (a crash or kill) was marked failed. Sustained means the server keeps dying mid-run. |
| `conventions_run_duration_seconds{outcome}` | Wall-clock seconds of a scheduled run that started work, by `published`, `timed_out`, `failed`, `skipped`. |
| `conventions_items_total{family,disposition}` | Measured items per measure module (family) and disposition: `kept`, `disabled`, `over_quota`, `invalid`, `duplicate`, `module_failed`, `no_input`. Families are the registry's bounded set. A sustained `module_failed` for one family means that module is broken: disable its prefix. |
| `conventions_pattern_labels_total{pattern,disposition}` | Architecture-pattern labels per catalog pattern and disposition: `published`, or the reason withheld (`disabled`, `signal_unmeasured`, `required_unmet`, `contradicted`, `too_few_families`, `too_little_weight`, `subsumed`). Counted once per generated profile. Bounded: the 14 shipped patterns times 8. |
| `conventions_enabled` | 1 when `CONVENTIONS_ENABLED` is on. |
| `conventions_profiles{tenant}` | Published profiles per allowlisted tenant. |
| `conventions_oldest_profile_age_seconds{tenant}` | Seconds since the oldest published profile was last successfully checked or published. Unchanged commits never republish, so this measures checks, not publishes. |
| `conventions_last_successful_tick_timestamp` | Unix seconds of the last successful reconcile tick. |

Each scheduled run also logs one `conventions.scheduled_run` line (tenant, repo, branch, run id, outcome, detail = the trigger or skip reason, duration in ms; no content), and `conventions.run_reclaimed` for a reclaimed row. Each publish also logs one `conventions.run_summary` line (tenant, repo, branch, run id, outcome, estimated tokens; the run id is the profile id, the `convention_run` row key). Logs carry redaction counts and pattern kinds, never a value.

**Alert rules.** Evaluator: the operator's own Prometheus where one exists. **On dogfood there is no alerting infrastructure** (Decision 6), so the check is the SQL or log query in the last column, run by hand after each phase ships and after every flag change. Thresholds are starting values.

| Alert | Condition | Dogfood check |
|---|---|---|
| Reconcile is dead | `time() - conventions_last_successful_tick_timestamp > 3600` for 10 m | `docker compose logs server \| grep conventions.tick_failed` and the absence of recent `conventions.startup`/ticks |
| Reconcile ticks failing | `increase(conventions_scheduler_tick_failures_total[1h]) > 3` | the same `conventions.tick_failed` grep |
| Guard keeps skipping | `increase(conventions_reconcile_skipped_total[6h]) > 6` | `grep conventions.reconcile_skipped` (container listing is failing or empty; profiles are being kept, not removed) |
| Fail-closed unpublishes | `increase(conventions_runs_total{outcome="publish_unavailable"}[1h]) > 0` sustained | `grep conventions.publish_unavailable` (the sensitivity read is failing; profiles are being taken down on purpose) |
| Profile is stale | `conventions_oldest_profile_age_seconds > 172800 and on() conventions_enabled == 1` | `SELECT tenant_id, now() - min(coalesce(last_checked_at, finished_at)) FROM convention_run WHERE status = 'published' GROUP BY 1;` (**suppressed while `CONVENTIONS_ENABLED` is off**) |
| Allowlisted tenant has no profile | `conventions_profiles == 0 and on() conventions_enabled == 1` for 6 h, for a tenant that has code containers | `SELECT count(*) FROM documents WHERE tenant_id = '<id>' AND source = 'conventions';` |
| Runs keep timing out or failing | `increase(conventions_runs_total{outcome=~"timed_out\|failed"}[24h]) > 3` | `grep conventions.scheduled_run_error`; `SELECT repo, outcome, started_at FROM convention_run WHERE outcome IN ('failed','timed_out');` |
| Runs are being reclaimed | `increase(conventions_runs_reclaimed_total[24h]) > 0` | `grep conventions.run_reclaimed` (the server was killed mid-run; a handful after a deploy is normal) |
| Budget or cap hits | `daily_cap_reached`, `budget_exceeded`, `llm_degraded` | Never fire: reserved for the deferred LLM layer |

The stale-profile and no-profile rules measure scheduled checks too: an unchanged container refreshes `last_checked_at` every tick.

## Agent notes (Phase 3, added 2026-12-23)

`docs/specs/spec-agent-notes.md`. Ships dark: nothing listens unless `AGENT_NOTES_ENABLED=true` (only that literal value
enables it). The drain, the 7-day parked-row purge and the reserved-ref context defaults run whatever the flag says, so
queued notes still index after a rollback.

- **Listener and ingress.** Own `node:http` listener, default port **3680** (not 3670: Doppler dev's `POSTGRES_PORT`;
  `infra/ansible/group_vars/all.yml` `agent_notes: 3680`, ingress path `/agent-notes`, dev Caddy `handle_path
  /agent-notes*`). It speaks plain HTTP: terminate TLS at the proxy. Set `AGENT_NOTES_TRUSTED_PROXY_COUNT` to the number
  of proxies in front of it. The default `0` uses the socket address and never reads `X-Forwarded-For`; with one proxy
  and count `0`, all failed-auth attempts share one bucket (fails closed, throttles everyone together).
- **Before the first enable, per tenant.** Query the live database for a hand-made `webhook_container` whose id is
  `agent-notes`; if one exists, remove or migrate it (the reserved ref is dispatched to the notes defaults before the
  webhook lookup, so such a row would be shadowed).
- **Operator check (replaces a metric alert; there is none in this repo).** Read the gauges
  `agent_notes_inbox_pending` (sum) and `agent_notes_oldest_pending_age_seconds` (max), fleet aggregates with no tenant label since 2026-12-28 (the tenant is in the logs). Healthy: pending near 0 and the
  oldest age under about 120 s (60 s drain tick plus indexing). Pending that keeps growing, or an oldest age over
  15 minutes, means the drain is stuck or notes are parked: look for the warn log `agent-notes: a note was parked` and
  `connectors_webhook_inbox_parked_total{container_ref="agent-notes"}`; an author sees the same through
  `GET /v1/notes/{key}` (`state: parked`). `push_inbox_parked_purged_total{source="agent-notes"}` counts rows aged out at
  7 days. `agent_notes_note_count{visibility}` is summed over every tenant (each scrape reads at most 200; a truncation is logged as `agent_notes.gauge_tenants_truncated`, past that the sums are a lower bound). A sustained
  `agent_notes_rate_limited_total{scope="ip"}` is a brute-force signal; `scope` is `credential` (notes listener, per key), `member` (MCP memory tools, per member), `tenant` or `ip`.
- **Memory groups (plan-memory-groups.md G1-G3; always on, no flag since 2026-12-29).** The composition-root bridge always returns a member's live groups, the group
  routes, admin screen and tool arguments are always present, and a lookup failure or timeout still yields an empty group set (fail closed). Knobs: `MEMORY_MAX_GROUPS_PER_MEMBER` (default 50, hard max 200), `AGENT_NOTES_GROUP_RECONCILE_INTERVAL_MS` (default 300000) and
  `AGENT_NOTES_GROUP_RECONCILE_BATCH` (default 200 notes per tenant per tick; also bounded by the inbox room). The reconcile job starts with
  `AGENT_NOTES_ENABLED`; it rewrites the notes of a deleted group to private (never org), and a failed run leaves
  them unreadable by everyone but their author, never wider. Metrics (closed enums, seeded at 0, no tenant, group, member or note label):
  `memory_group_lookup_total{outcome=ok|empty|error|invalid|timeout}` plus `memory_group_lookup_duration_seconds` and the rate-limited WARN `identity.group_lookup_failed` (a sustained `error`, `invalid` or `timeout` means members lose group notes until accounts recovers: reads fail closed),
  `agent_notes_group_reconcile_total{outcome=ok|partial|error}`, `agent_notes_group_reconcile_last_tick_timestamp_seconds` (stale = wedged), `agent_notes_group_reconcile_scheduler_info{state=running|idle_listener_off}`, `agent_notes_group_orphans_pending` (orphaned group notes seen by each tenant's latest run and not reverted; sustained non-zero means reverts are failing), WARN `agent_notes.group_reconcile_failed_notes` `{tenantId, failed, scanned}` whenever a run failed to revert a note (class-only `agent_notes.group_reconcile_revert_failed`), `agent_notes_group_reconcile_ticks_total{outcome=ok|list_failed|skipped_overlap}`,
  `memory_group_notes_reverted_total`, `memory_share_total{direction}` with `share_group|unshare_group|retarget_group`, `memory_observations_evidence_dropped_total{reason=group_gone}`.
  Nothing here is verified against a live agent client or a production-size tenant.
- **Directory group mapping (plan-memory-groups.md G5; no flag).** Inert unless an SSO plugin exposes a `directory` port (`docs/tenant-guides/sso-directory-plugin.md`). Knob:
  `KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS` (default 24; `0` disables expiry; a non-integer or negative value, or one above 8760, aborts boot). A directory membership older than the limit grants nothing.
  Metrics (closed enums, seeded at 0, no tenant, user, group or claim label): `accounts_group_directory_sync_total{outcome=synced|unavailable|timeout|malformed|error|skipped_inactive}`,
  `accounts_group_directory_last_success_timestamp_seconds` (gauge, 0 until the first success; alert when it lags the limit), `accounts_group_changes_total{source=directory}`. Not verified against a real IdP.
- **Observability additions (2026-12-28; closed labels, no tenant label, seeded at 0).** `indexing_policy_stamp_errors_total{scope=container|tenant_default}`:
  a policy re-stamp stopped early, so documents may keep a stale `llm_enrichment` until the next ingest or edit (the `indexing: policy stamping incomplete`
  log carries tenant and container). `search_cursor_rejected_total` gains `has_viewer`; `filter_hash` with `has_viewer=true` points at a viewer change between
  pages. `agent_key_revoked_total{actor=self|admin|member_removal}` (member_removal adds the number of keys revoked). `memory_share_total{direction,outcome}`
  (applied, noop, refused, not_found, pending, unavailable): `refused` is the secret tripwire or a forbidden source, `unavailable` is infrastructure down.
  `memory_budget_stop_total` gains `job`. `member_note_purge_failures_total`, `agent_key_revoke_all_failures_total`, `memory_admin_delete_total{outcome}` and
  `accounts_member_removed_total{notes_cleanup}` are seeded at 0. Not built: a private-results-returned counter (the hit-source lookup returns no visibility, so
  it would need a widened `HitSourceLookup` port and SQL).
- **Enable on dogfood (owner runs these; nothing here was run by the build).** In order:
  1. Confirm the build is deployed and `CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS` is at its 60 s default.
  2. Run the pre-enable `webhook_container` check above for every tenant.
  3. Check the ingress: the proxy forwards `/agent-notes` to port 3680 (`group_vars/all.yml` `agent_notes`, Caddy or
     `tailscale serve`), TLS terminates there, and `AGENT_NOTES_TRUSTED_PROXY_COUNT` equals the number of proxies.
  4. Set `AGENT_NOTES_ENABLED=true` in Doppler (dogfood config only), restart the stack. Nothing else enables it.
  5. In the admin "Agent keys" screen each member issues their own key (max two active, 90-day expiry), then sets
     `KNOWHOW_NOTES_URL` and `KNOWHOW_NOTES_KEY` for the CLI (`docs/tenant-guides/agent-notes.md`).
  6. Smoke test: one `knowhow-axi remember`, wait about 2 minutes, `knowhow-axi search` finds it marked unverified,
     `knowhow-axi forget` removes it. Watch the operator check below for a day.
- **Search-latency benchmark (scheduled check, not a PR gate).** `tools/agent-notes-search-latency-check.ts` seeds
  5,000 synthetic notes into a fresh tenant, times the retrieval stage (dense plus keyword arms), prints p50/p95 and
  deletes its rows. Scratch database only (its name must contain the word `test` or `ci`, migrations applied); never
  point it at a real instance. Run monthly or after a search or index change, by hand or from cron:
  `doppler run --project knowhow --config dev -- env POSTGRES_DB=<scratch> pnpm run bench:agent-notes -- --notes 5000 --reps 50`.
  Working budget: p95 under 500 ms (an assumption; record the first real result here and adjust). Only a 40-note smoke
  run has been done.
- **Two-week usage review (spec G8).** Two weeks after enabling, read `search_results_returned_total{source="agent-notes"}`
  (increase over the period). If it is zero or negligible while notes exist (`agent_notes_note_count`), record that here
  and revisit the feature (is the marking suppressing use, are keys at `public`, is retrieval ranking notes too low).
  Not yet reviewed.
- **Rollback.** Set the flag false and restart: the listener is not started, documents stay indexed and searchable.
- **Memory costing settings (plan-agent-memory.md Phase 4, always on since 2026-12-28; the `OBSERVATIONS_ADMIN_ENABLED` flag was removed).** The server mounts `GET/PUT /api/accounts/memory-costing` and `GET
  /api/accounts/memory-costing/spend` plus the admin screen, and builds the per-tenant settings store, the budget guard and the
  per-tenant default note TTL seam (the `AGENT_NOTES_DEFAULT_TTL_DAYS` env stays the fallback).
  The settings do not run the observations job (Phase 5); observations stay off per tenant until an admin turns them on.
  Counters, closed labels, no tenant label, seeded at 0: `memory_budget_stop_total{job,reason}`
  (`period_limit` is the spend limit being reached; `memory_spend_limit_reached_total` was removed 2026-12-28 as its duplicate; `period_limit`, `run_token_cap`, `unpriced_no_cap`, `unpriced_limit`, `spend_unreadable`) and `memory_settings_changed_total{field}`; each settings
  change also writes an `accounts.memory_costing_changed` audit log line. Alert on a rising `memory_budget_stop_total{reason="spend_unreadable"}`.
  Phase 4 observability follow-up (all closed enums, no tenant label, seeded at 0): `memory_budget_checks_total{job,decision}` (ok, stop: the
  denominator of the stop counters), `memory_budget_alert_total{job}` (at most once per process per tenant and period: the dedupe is in memory), `memory_budget_unpriced_ok_total{job}` (a call admitted on the token cap
  alone, no money limit enforced), `memory_budget_check_duration_seconds{job}` (the ledger read before each call), `memory_costing_requests_total{route,outcome}`
  (get, put, spend; ok, validation, forbidden, unauthenticated, unavailable; a refused call is `memory_costing_requests_total{outcome="forbidden"}`; `memory_costing_settings_denied_total` was removed 2026-12-28, its `action` was 1:1 with `route`),
  `memory_costing_updates_total` (one per request; `memory_settings_changed_total` counts field edits), `memory_spend_readout_unpriced_total`,
  `memory_costing_store_errors_total{op}` and `memory_costing_store_duration_seconds{op}` (get, set, resolve), and
  `agent_notes_tenant_ttl_fallback_total{reason}` (error, out_of_range). The tenant lives only in logs: WARN `memory.budget_stop` (tenantId, reason,
  spendMicroUsd, limitMicroUsd, period, runTokensSoFar, perRunTokenCap), ERROR `memory.budget_spend_unreadable` (errorClass, message), WARN
  `memory.budget_unpriced_ok`, INFO `memory.budget_alert`, WARN `accounts.memory_costing_denied` and `accounts.memory_costing_rejected` (field name
  only, never the value), INFO `memory_costing.composed` at startup (flag state, so "routes 404" differs from "misconfigured"), and the audit line
  `accounts.memory_costing_changed`. The Phase 5 job metrics are built; see "Beliefs job" below.
- **Lifecycle flags (plan-agent-memory.md Phase 3, all off by default).** `AGENT_NOTES_DEFAULT_TTL_DAYS` (positive integer;
  unset means notes never expire; setting it without `AGENT_NOTES_EXPIRY_ENABLED=true` refuses to boot), `AGENT_NOTES_EXPIRY_ENABLED` (literal `true`, needs `AGENT_NOTES_ENABLED`; starts the
  sweep), `AGENT_NOTES_EXPIRY_INTERVAL_MS` (default 3600000) and `AGENT_NOTES_EXPIRY_BATCH` (default 100 deletes per
  tenant per tick). Check: the startup line `agent-notes: config` shows `expiry_scheduler=running|idle_listener_off|idle_expiry_off`, the
  startup line `agent_notes.lifecycle_config` shows the effective expiry/TTL/forget-all config (the default TTL as `none` or the number, never per tenant), and the
  gauge `agent_notes_expiry_scheduler_info{state}` says the same (it proves the flag only: a running scheduler is alive only while
  `time() - agent_notes_expiry_last_tick_timestamp_seconds` stays under a few intervals; `agent_notes_expiry_ticks_total{outcome=ok|list_failed|skipped_overlap}`
  counts ticks, and `agent_notes_expiry_tick_errors_total{where}` counts errors that escaped a sweep). Watch `agent_notes_expiry_sweep_total{outcome}` (a rising
  `error` or `partial` means a tenant failed; the next tick retries), `agent_notes_expiry_sweep_duration_seconds` and
  `agent_notes_expired_total{visibility}` (deletes queued, not erased). Erasure lag: `agent_notes_expired_pending_count` and
  `agent_notes_oldest_expired_age_seconds` as fleet aggregates over every tenant (sum and max; each tenant's count caps at 1000), `agent_notes_expiry_deferred_total{reason=inbox_full|batch_cap}`
  (a sweep that cannot keep up), `agent_notes_expiry_errors_total{stage=catalog|backlog|push}`, and for queued-to-erased time
  `connectors_push_inbox_deletes_delivered_total{source,visibility}` with `connectors_push_inbox_delete_lag_seconds`. Forget-all:
  `agent_notes_forget_all_total{outcome,source=user|member_removal}` (a `member_removal` error or partial leaves a departed person's private notes),
  `agent_notes_forget_all_notes_requested`, `agent_notes_forget_all_pending_dropped_total`; accounts adds
  `accounts_member_removed_total{notes_cleanup=ok|partial|error|skipped_flag_off}` and a WARN `accounts.member_removed_cleanup_incomplete`. TTL use:
  `agent_notes_ttl_applied_total{source=explicit|default|none}` and the `default_ttl=none|set` label on `agent_notes_config_info`.
  Logs: one INFO `agent_notes.expire_tick` per tick, one INFO `agent_notes.expire_tenant` per tenant that expired something, WARN
  `agent_notes.expire_failed` (error class only), DEBUG per note; WARN `agent_notes.forget_all_denied` and `agent_notes.forget_all_failed`; the
  `agent_notes.write` forget-all line carries `via=http|mcp|member_removal`. There is no alert rule in this repo: alert on
  `agent_notes_expired_pending_count` growing and on a stale last-tick timestamp yourself. An expired note stays readable until the sweep deletes it, and is never
  deleted while the sweep is off. Migrations `0028_documents_expires_at` (indexing) and `0014_push_inbox_expires_at` (runtime) are additive.
- **Costing settings (plan-agent-memory.md Phase 4, always on).** The server exposes
  `/api/accounts/memory-costing`, the admin nav entry and the session field `observationsEnabled`.
  Settings live per tenant in `memory_costing_settings` (migration `0029_memory_costing_settings`, additive).
  The env `AGENT_NOTES_DEFAULT_TTL_DAYS` remains the fallback when a tenant has no TTL. Metrics (closed enums, no
  tenant label): `memory_budget_stop_total{job,reason}`,
  `memory_settings_changed_total{field}`. Audit: INFO `memory_costing.settings_changed` (tenant, user id, changed
  fields, before/after). Spend is read from the `llm-usage` ledger (call sites `observations_*`); there is no spend gauge.
- **Erasure is bounded.** After a forget, forget-all, expiry or member-removal purge has drained, the note is absent from
  every read path and has no chunk or embedding row. PostgreSQL keeps dead tuples (and their index entries) until
  autovacuum reclaims them, WAL and replicas keep the bytes for a while, and backups keep them until rotation. Only
  `just db-backup` (manual) exists, so rotation is the operator's job. An `org` note already exported to Confluence stays
  there. Do not tell a tenant a note is permanently erased. Not measured on this store.
- **No bulk purge or bulk key revoke product path exists in v1** (per-note `forget` needs the author's key; per-user
  revoke is in the admin screen; Q4 records the gap). Operator runbook, run on the dogfood database by hand: to delete
  every note for a tenant, `DELETE FROM documents WHERE tenant_id = $1 AND source = 'agent-notes'` (stored `source_id` values read `agent-notes:<author uuid>/<key>`) through the
  tenant-scoped role (a raw delete relies on the foreign-key cascades: afterwards run the zero-rows check from
  `pg-document-catalog.integration.test.ts` for chunks and embeddings, and the AGE mirror is not touched by it), then
  delete that tenant's `connector_push_inbox` rows where `source = 'agent-notes' AND container_ref = 'agent-notes'`. To revoke every agent key:
  `UPDATE identity.agent_key SET status = 'revoked' WHERE tenant_id = $1 AND status = 'active'`. Take a backup first;
  backups keep forgotten note content until the backup retention expires.
- **Stuck-drain check (quick form).** `SELECT count(*), min(received_at) FROM connector_push_inbox WHERE source = 'agent-notes'` as the
  elevated role: a handful of rows younger than 2 minutes is normal; older rows mean the drain is not running or rows are
  parked (see the gauges above). Parked rows purge themselves after 7 days.

## knowhow-axi installer (added 2026-12-25)

The skills listener (`SKILLS_HTTP_PORT`, default 3620, same catch-all route as the skill) also serves
`/install.sh`. `curl -fsSL https://<host>/install.sh | sh` installs `knowhow-axi` into
`~/.local/bin` (`KNOWHOW_AXI_INSTALL_DIR` overrides) after checking the binary's SHA-256 against the
release's `SHA256SUMS`. Set `SKILLS_AXI_BASE_URL` (directory holding `SHA256SUMS` and
`knowhow-axi-<os>-<arch>`, for example a published GitHub Release's download URL) to bake a default
into the served script; unset, users must pass `KNOWHOW_AXI_BASE_URL`. The pipe is only as safe as
the transport: front it with TLS.

## Installing the enterprise SSO plugin (added 2026-12-26)

The plugin is a private package, so it is packed by hand and baked into the image. Without it the image is password-only.

1. In `knowhow-enterprise`: `npm ci && npm run build && npm pack`. This gives `knowhow-enterprise-<version>.tgz`.
2. Deploy with `-e knowhow_sso_plugin_tarball=/path/to/knowhow-enterprise-<version>.tgz`. The `knowhow` role copies it to
   `knowhow_sso_plugin_dir` (default `/var/lib/knowhow/sso-plugin`, one file only), sets `KNOWHOW_SSO_PLUGIN_DIR` in the unit's
   environment file and restarts the unit, which rebuilds the image. Compose passes that directory to the build as the named
   context `sso-plugin` (`docker-compose.yml`); the `Dockerfile` installs the tarball beside the bundle.
3. In Doppler set `KNOWHOW_SSO_PLUGIN=@knowhow/enterprise`, `KNOWHOW_SSO_REDIRECT_BASE_URL`, `KNOWHOW_SSO_ENCRYPTION_KEY`
   (`openssl rand -base64 32`; back it up, losing it makes stored client secrets unreadable) and, on a host shared by tenants
   that do not trust each other, `KNOWHOW_SSO_REQUIRE_DOMAIN_PROOF=true`. Restart the unit.
4. Rollback: unset `KNOWHOW_SSO_PLUGIN` and restart (password-only at once). Dropping `knowhow_sso_plugin_tarball` from the next
   deploy also removes the plugin from the image.

The plugin's migrations create the `enterprise_sso` schema; the old `accounts.oidc_*` tables are not read or migrated, so an
install that used the removed built-in SSO must configure it again through the management API.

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

## Memory reflect (`knowhow_reflect`, built 2026-12-29, off for every tenant)

`docs/specs/spec-shared-memory.md` "Reflect decisions", `docs/plans/plan-memory-reflect.md`. **There is no env flag.** The tool is registered with the memory tools
(`AGENT_NOTES_ENABLED` plus the MCP write wiring); every call is refused (`reflect_disabled`, no retrieval, no model call) until a tenant admin turns on
`reflectEnabled` in the memory settings screen. Egress: a call sends the asking member's own private notes, group notes and shared notes (up to the top results)
to the configured chat model; with a hosted provider that is data leaving the host. The consent text in the admin screen says so. Enabling needs a reflect spend limit
(micro-USD per period, counted from call site `memory_reflect` only); the per-member rate defaults to 6 calls a minute (an hourly cap of 10 times that is fixed). Answers are
never stored. **Metrics** (closed labels, seeded at 0, no tenant, member, key, query or note label): `memory_reflect_calls_total{outcome}` (answered, abstained, no_results, denied, invalid,
rate_limited, budget_exhausted, disabled, error), `memory_reflect_abstained_total{reason}` (restricted_sources, insufficient_sources, synthesis_unavailable: a model outage reads apart from a content gap), `memory_reflect_duration_seconds{outcome}`, `memory_reflect_sources_used`, and `memory_budget_stop_total{job="reflect",reason}`.
Logs: INFO `mcp.reflect_call` (WARN when the reason is `budget_exhausted`; tenant and member ids, query length, status, reason, citation count; never text), WARN `mcp.reflect_failed` and WARN `memory.reflect_policy_failed` (tenant id and error class only). The per-member rate limit is in memory per process (N replicas allow N times the rate) and the budget is checked once before each call, so concurrent calls can overshoot it by the in-flight calls' cost (`spec-shared-memory.md` RF-D11).
**Enablement checklist (nothing is enabled automatically; the owner decides each step):**
1. The chat model for the instance is the one you accept the egress to (LM Studio on the host keeps it local).
2. An admin sets a reflect spend limit, then switches `reflectEnabled` on for the tenant; tell members (`docs/tenant-guides/agent-notes.md` "Reflect").
3. Watch `memory_reflect_calls_total` for `error` and `budget_exhausted`, and the usage screen for call site `memory_reflect`.
4. To stop: switch `reflectEnabled` off (effective on the next call, no restart).
**Measured:** one real-model run on a fixed 16-note set, `tools/bench/results/2026-12-29-memory-reflect/README.md` (positive on that set only; not real notes, not the real embedder).

## Non-goals

- **Customer self-hosted packaging/distribution** — `spec-self-hosted.md`.
- **CI/CD pipelines** beyond `just docker-push` (automated test-gated release trains can
  come later; nothing here precludes them).
- **High availability / multi-node scaling** — deliberately out of scope; the growth path
  in Decision 1 is the answer to "what when it outgrows one box."

- **Beliefs job (plan-agent-memory.md Phase 5; flags `OBSERVATIONS_JOB_ENABLED` and `OBSERVATIONS_ADMIN_ENABLED` removed 2026-12-28).** With `AGENT_NOTES_ENABLED=true` a scheduler starts and, per tenant with `observationsEnabled` on (default off, set in the admin panel), writes
  belief documents (source `agent-beliefs`, origin `agent_belief`) within the budget set there. With `AGENT_NOTES_ENABLED` off, no timer and no port exists.
  `OBSERVATIONS_JOB_INTERVAL_MS` sets the tick period; each tenant's own `minIntervalMinutes` still applies. Counters and histograms, closed labels, no tenant,
  owner or note label, seeded at 0: `memory_observations_runs_total{outcome}` (ok, stopped_budget, error, skipped_disabled, skipped_interval),
  `memory_observations_run_duration_seconds`, `memory_observations_run_tokens`,
  `memory_observations_llm_calls_total{call_site,outcome}` (call_site `observations_grouping`, `observations_belief`; outcome ok, error),
  `memory_observations_groups_total{result}` (written, skipped_unchanged, deleted, rejected),
  `memory_observations_evidence_dropped_total{reason}` (forgotten, disputed, expired, owner_gone), `memory_observations_rejected_total{reason}`
  (schema, secret, injection, size, evidence), `memory_observations_ticks_total{outcome}` (ok, skipped_overlap, list_failed),
  `memory_observations_tick_errors_total{where}` (list, tenant), gauges `memory_observations_last_tick_timestamp_seconds` and
  `memory_observations_scheduler_info{state}` (running, idle_listener_off). Observability follow-up:
  `memory_observations_run_duration_seconds{outcome}` (ok, stopped_budget, error; skipped runs are not recorded), `memory_observations_llm_calls_total` gains `tier`
  (general, indexing), `memory_observations_llm_call_duration_seconds{call_site,outcome}`, `memory_observations_tokens_total{call_site}` (estimated, about 4 chars per token; the ledger holds actuals),
  `memory_observations_corpus_notes` (size a run read), `memory_observations_stage_errors_total{stage}` (settings, corpus, beliefs_list, grouping, upsert, delete, recorder; a `recorder` failure means
  `lastRunAt` did not advance and the min-interval throttle is bypassed), `memory_observations_tick_duration_seconds`, `memory_observations_tenants_per_tick`, gauge
  `memory_observations_last_success_timestamp_seconds` (last run that completed; absent until the first one after a start, like the tick gauge and the expiry heartbeat, so alert on a stale value rather than 0; the tick gauge advances even when every tenant errors). `groups_total` gains `refused_visibility`
  (a model broke the visibility partition; should stay 0), `discarded` (cluster under two refs) and `truncated` (cut by clusterSizeCap); `evidence_dropped_total` gains `visibility_changed` and
  now counts one (belief, note) pair when the belief is removed (before, a note was re-counted every run). Logs: INFO `observations.run_summary` (DEBUG when a run wrote, deleted, rejected and
  failed nothing), WARN `observations.reply_rejected` (reason, callSite, visibility, groupSize; never the reply), WARN `observations.group_refused`, WARN `observations.llm_call_failed`
  (error class and tier only), WARN `observations.corpus_page_guard`, and `observations.run_failed` carries `stage`. Not built, on purpose: a per-tenant spend or tenants-enabled gauge
  (cost and cardinality, see the spec P4-D10), `memory_beliefs_count` and stale-age gauges (need a new indexing count port and sampled-gauge plumbing; a follow-up), a config-info gauge
  (`scheduler_info` and the startup log already carry the flags), and the `llm_errors_total` and `notes_processed_total` counters (removed 2026-12-28 as duplicates: use `llm_calls_total{outcome=error}` and the `corpus_notes` histogram; `run_summary` logs carry the per-run `llmErrors` and `notesProcessed`). Alert also on a stale
  `memory_observations_last_success_timestamp_seconds`. Budget stops use the Phase 4
  `memory_budget_stop_total{reason}`; spend by call site is read from the `llm-usage` ledger and the admin screen, not a counter. Logs: INFO
  `agent_notes.observations_config` at startup, INFO `agent_notes.observations_tick` per tick (tenants, written, deleted, budget-stopped tenants,
  duration), WARN `memory.observations_run_stopped` (tenantId, reason, notesProcessed). Alert on `memory_observations_runs_total{outcome="error"}`
  rising, a stale `memory_observations_last_tick_timestamp_seconds`, and `memory_observations_rejected_total` spikes (a model emitting secrets or injection text).
  Not run against a live Prometheus or a real model. A private belief of a removed member is deleted on the next run, not at removal. Enabling is the owner's call (the plan's Step A measurement). Rollback: unset the flag; existing beliefs stay searchable until deleted.
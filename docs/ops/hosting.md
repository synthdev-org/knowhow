# Hosting & Deployment — Ops Decisions

**Status: decided (2026-08-07).** This document fixes how *we* host knowhow — the dogfood
instance and our own shared, multi-tenant managed SaaS. It is the operational sibling of
`spec-self-hosted.md`, which deliberately scopes itself to what ships to a self-hosted
*customer*; nothing here changes what customers receive or how they run it. Licensing
enforcement is `spec-licensing.md`'s concern; this document only consumes its build variants
(the managed-mode image for our SaaS, per `spec-self-hosted.md` Decision 1's 2026-08-04
amendment).

## Problem

The system is fully implemented but runs nowhere except a developer's foreground
`just dev` loop. We want to (a) start dogfooding it as a resident service on a developer
machine, (b) stand up the shared multi-tenant managed instance at minimal cost, and
(c) manage both with configuration management instead of hand-applied host state.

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

Every environment is a single host running the same `docker-compose.yml` services
(`server` + custom `postgres` with pgvector/AGE), differing only in configuration:

| | **dogfood** | **managed (SaaS)** |
|---|---|---|
| Host | developer machine | one VPS (Hetzner CPX31/CX42-class, 4 vCPU / 8–16 GB, ≈ €8–15/mo) |
| Server image | built locally | pulled from GHCR, `-managed` variant tag only |
| Doppler config | `dev` (service token) | `prd` (service token) |
| LLM provider | LM Studio, local — zero enrichment cost | Bedrock, cheap model tier — pay-per-token |
| Ingress | `tailscale serve` (tailnet-only, free TLS, zero open ports) | Caddy, automatic Let's Encrypt |
| Backups | none (dogfood data is expendable, though the named volume below protects it day-to-day) | nightly `pg_dump` → B2/R2 object storage |

Baseline managed cost: **≈ €10–15/mo + LLM tokens.** Enrichment tokens are the only
usage-scaling cost, they are ingestion-driven (spiky, then quiet), and `llm-usage/`
(`spec-llm-observability.md`) reports them per-tenant from day one — so real dogfood usage
directly informs SaaS pricing.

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

- **Dogfood:** `tailscale serve` — tailnet-only exposure, TLS included, no public attack
  surface, no cost.
- **Managed:** Caddy — automatic Let's Encrypt, one Caddyfile.

Both MUST keep `/admin` and `/api/accounts` on one public origin: `packages/admin`'s
session cookie is `SameSite=Lax` and the same-origin premise is load-bearing
(`docs/rules/architecture.md`, worked example on extracting `packages/admin`). A future
cross-origin deployment must revisit that premise explicitly (bearer token, or
`SameSite=None` + CSRF defense) — it is a stated prerequisite, not a detail.

### 3. Configuration management — DECIDED: Ansible, one inventory covering both hosts

All host state lives in Ansible under `infra/ansible/` in this repo — the dev machine and
the VPS are two hosts in one inventory running the same roles with different variables:

```
infra/ansible/
  inventory.yml          # groups: dogfood (localhost), managed (vps)
  playbook.yml
  roles/
    docker/              # engine install + /etc/docker/daemon.json
    knowhow/             # compose file, systemd unit, Doppler service token, image pull/build
    ingress/             # tailscale serve (dogfood) vs caddy + TLS (managed)
    backup/              # pg_dump cron + object-storage upload (managed only)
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

### 4. Release flow — DECIDED: GHCR pull for managed; local build for dogfood

The dev machine builds images locally (as `just dev` does today). The VPS never builds —
it pulls the `-managed` variant from GHCR, published by `just docker-push` (whose
`docker login`/`docker push` stub must be completed: GHCR owner/org + credentials — the
one release-flow item still open). The mandatory `-managed`/`-self-hosted` tag component
discipline from the `justfile` carries over unchanged: the VPS pull configuration
references the `-managed` tag explicitly, never a bare/default tag. Deploying a new
version = push new image, bump the pinned tag in Ansible vars, re-run the playbook.

## Prerequisites — compose hardening (must land before dogfooding)

Three gaps in `docker-compose.yml` today, all required for resident use:

1. **Named Postgres data volume.** Data currently lands on an anonymous volume — one
   `docker compose down -v` away from losing the indexed knowledge base. Add
   `pgdata:/var/lib/postgresql/data`.
2. **Restart policies.** Nothing has one; add `restart: unless-stopped` to both services.
3. **Server port exposure.** The `server` service publishes no ports — MCP, wiki, and
   admin are unreachable from the host. Publish them (bound to loopback/tailnet as the
   ingress role dictates, never 0.0.0.0 on the VPS except via Caddy).

Non-interactive startup additionally needs a Doppler **service token** per environment
(`DOPPLER_TOKEN` in the systemd unit's environment) — `doppler login`'s interactive auth
is a dev-loop convenience, not a service pattern.

## Local backup (dogfood stopgap, decided 2026-09-07)

`infra/ansible/roles/backup/` (nightly `pg_dump` → age → object storage) only ever runs
against `hosts: managed` (see that role's README) — until this machine actually runs the
resident systemd deployment described above, it gets none of that. Real indexed data was
lost on this dev machine with no way to recover it, which is what prompted this.

Stopgap until dogfood is actually provisioned via Ansible: `just db-backup` /
`just db-restore <file>` (justfile) do a plain, unencrypted, disk-local `pg_dump`/`psql`
round-trip against the local compose stack. Run `db-backup` by hand before anything risky
(`just down`, a migration, a large reindex). `just db-status` prints tenant/migration/
connector-state row counts — run it after any stop/start cycle as a canary; a count that
unexpectedly drops to zero is the signal to stop and investigate immediately rather than
discover it days later.

This is explicitly **not** equivalent to `roles/backup`'s guarantees: the dump lives on
the same disk as the live data (no protection against disk failure, and `backups/` is
gitignored so it doesn't even leave the machine), and nothing runs it automatically. Once
this host is provisioned via `infra/ansible` as real dogfood (Rollout order below), fold
it into `roles/backup` (or a dogfood-scoped variant of it) instead of leaving this manual
step as the permanent answer.

`docker-compose.yml` also now pins `name: knowhow` explicitly, so the compose
project/volume identity (`knowhow_pgdata`, etc.) no longer depends on this checkout's
directory name — moving the repo to a differently-named directory can no longer silently
resolve to a different volume.

## Rollout order

1. Compose hardening (prerequisites above) — small PR, unblocks everything.
2. Ansible skeleton targeting `dogfood` (localhost) only → resident service + Tailscale
   serve ingress.
3. Dogfood for a few weeks; let `llm-usage/` establish real per-source enrichment cost.
4. Decide GHCR owner; complete the `docker-push` stub.
5. Provision the VPS, add to inventory as `managed`, go live.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Orchestration platform? | None — one host per environment, docker compose, same stack everywhere (Decision 1) |
| 2 | Where does the managed SaaS run? | Single Hetzner-class VPS, ≈ €8–15/mo, 8–16 GB RAM (Decision 1) |
| 3 | Managed Postgres? | Impossible (Apache AGE) and unnecessary — self-run custom image, nightly `pg_dump` to object storage (Constraints, Decision 1) |
| 4 | Dogfood host? | Developer machine, resident via systemd + Doppler service token, tailnet-only ingress (Decisions 1–2) |
| 5 | LLM provider per environment? | Dogfood: LM Studio (free, local). Managed: Bedrock cheap tier (pay-per-token, tracked by `llm-usage/`) (Decision 1) |
| 6 | Configuration management tool? | Ansible — one inventory, two groups, roles for docker/knowhow/ingress/backup, in-repo under `infra/ansible/` with an ADR when created (Decision 3) |
| 7 | How do images reach the VPS? | GHCR pull, `-managed` tag pinned in Ansible vars; VPS never builds (Decision 4) |

## Open questions

- **GHCR owner/org and credentials** — blocks Decision 4's un-stubbing; also listed as
  open by `spec-self-hosted.md` (registry distribution channel for the *customer* image is
  a separate, still-deferred choice).
- **Final VPS provider/size** — Hetzner-class is decided in kind; the exact provider,
  region, and size are picked at rollout step 5, informed by dogfood resource usage.
- **Backup target** — B2 vs R2 (both ≈ pennies/mo); picked when the `backup` role lands.

## Non-goals

- **Customer self-hosted packaging/distribution** — `spec-self-hosted.md`.
- **License verification/enforcement** — `spec-licensing.md`.
- **CI/CD pipelines** beyond `just docker-push` (automated test-gated release trains can
  come later; nothing here precludes them).
- **High availability / multi-node scaling** — deliberately out of scope; the growth path
  in Decision 1 is the answer to "what when it outgrows one box."

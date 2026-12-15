# Bare `just` lists available recipes instead of running the first one.
default:
    @just --list

# Every apps/* deployable, one word each. Amend this line when a new one is
# added under apps/ — nothing else in this file needs to change.
apps := "server"

doppler_project := "knowhow"

# Local dev: every container's environment comes from Doppler, never a
# checked-in .env file (see docker-compose.yml). Requires `doppler login`
# once per machine. `--profile dev` additionally starts the `proxy` service
# (docker-compose.yml, docker/dev-proxy/Caddyfile) — a local-dev-only
# reverse proxy unifying every *_HTTP_PORT surface on http://localhost:3660,
# gated behind this profile so the Ansible-managed `knowhow` systemd unit
# (a bare `docker compose up -d`, no `--profile`) never starts it on
# dogfood/managed hosts, which get their reverse proxy from
# infra/ansible/roles/ingress/ instead.
dev:
    doppler run --project {{doppler_project}} --config dev -- docker compose --profile dev up --build

# Stops and removes containers/networks for the local dev stack WITHOUT
# touching the pgdata volume (no -v) — the indexed knowledge base survives.
# `just dev` again brings everything back against the same data. Always
# takes a local db-backup first (see below) so a down/up cycle is never the
# thing that loses data even if something unrelated goes wrong with the
# volume in between. Never add -v/--volumes to this recipe; if you
# genuinely want to wipe local data, do it as an explicit, separate,
# deliberate command — not a default recipe.
down: db-backup
    doppler run --project {{doppler_project}} --config dev -- docker compose --profile dev down

# Local, plaintext, disk-resident Postgres dump for THIS dev machine only —
# not a substitute for infra/ansible/roles/backup's nightly age+rclone
# pipeline to object storage, which only runs on the `managed` host. There
# is currently no automated backup for this dogfood/local stack. Runs
# automatically as part of `just down`; also safe to run standalone before
# anything else risky (a migration, a big reindex). Skips itself (rather
# than failing) if postgres isn't actually running, so `just down` still
# works to clean up an already-stopped/crashed stack.
db-backup:
    #!/usr/bin/env bash
    set -euo pipefail
    running="$(doppler run --project {{doppler_project}} --config dev -- \
        docker compose --profile dev ps --status running --format '{{{{.Name}}}}' postgres 2>/dev/null || true)"
    if [ -z "${running}" ]; then
        echo "db-backup: postgres is not running, nothing to back up — skipping" >&2
        exit 0
    fi
    mkdir -p backups
    ts="$(date -u +%Y%m%dT%H%M%SZ)"
    out="backups/knowhow-${ts}.sql"
    doppler run --project {{doppler_project}} --config dev -- \
        docker compose --profile dev exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' \
        > "${out}"
    echo "wrote ${out} ($(du -h "${out}" | cut -f1))"

# Restores a dump written by `just db-backup` into the running local
# postgres container. Destructive to whatever is currently in the DB for
# any object that also exists in the dump — this is a restore, not a merge.
db-restore file:
    doppler run --project {{doppler_project}} --config dev -- \
        docker compose --profile dev exec -T postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"' \
        < "{{file}}"

# Quick sanity check of what's actually in the local DB — run this after
# any `just dev`/`down` cycle. A tenant/document count that unexpectedly
# drops to zero is the canary that would have caught today's incident
# immediately instead of a week later.
db-status:
    #!/usr/bin/env bash
    set -euo pipefail
    doppler run --project {{doppler_project}} --config dev -- \
        docker compose --profile dev exec -T postgres sh -c '\
            psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
                -c "SELECT count(*) AS tenants FROM tenancy.tenant" \
                -c "SELECT count(*) AS schema_migrations FROM schema_migrations" \
                -c "SELECT count(*) AS connector_sync_state FROM connector_sync_state"'

# Every test type this repo has, except Playwright/browser e2e (none exists
# yet — add it here the day one does). Runs in cheapest-first order so a
# broken story or a unit failure is reported before paying for the slower
# integration suite; `just` stops at the first recipe that fails.
test: test-storybook test-admin test-unit test-integration test-laws

# Builds every package's Storybook (catches broken stories/component
# imports) and then runs every story as a real test via @storybook/addon-vitest
# + Vitest browser mode (Playwright/Chromium) — this executes each story's
# `play:` interaction assertions, not just a render smoke check.
test-storybook:
    pnpm --filter @knowhow/ui run build-storybook
    pnpm --filter @knowhow/ui run test

# packages/admin has its own jsdom-backed vitest.config.ts (deliberately NOT
# folded into the root config — docs/plans/plan-management-plane.md WP7),
# so it needs its own gate here or its SPA tests never run in any `just`
# invocation.
test-admin:
    pnpm --filter @knowhow/admin run test

# vitest.config.ts's `packages/**/*.test.ts` glob — every packages/ui
# component test lives here too, nothing storybook-specific to add.
test-unit:
    pnpm run test:unit

# Needs the compose Postgres up (`just dev`, or `docker compose up postgres`
# on its own) and Doppler env. Overrides POSTGRES_DB to a dedicated
# `knowhow_test` database (docker/postgres-initdb/002-test-database.sql) —
# NEVER the real `knowhow` dev database. Integration/e2e suites run real
# migrations and real DROP SCHEMA/TABLE teardown (docs/rules/rule-testing.md
# rule 7), which destroyed real indexed data once already (2026-09-07) when
# this pointed at the shared dev DB. tools/assert-safe-test-postgres.ts is
# the backstop if this override is ever bypassed.
#
# The override is `env POSTGRES_DB=... <cmd>`, placed AFTER `doppler run --`,
# not a `POSTGRES_DB=... doppler run ...` prefix — Doppler's `dev` config
# already defines POSTGRES_DB=knowhow, and doppler run's own secret value
# wins over an inherited/ambient one by default (verified directly: a
# prefixed override here is silently discarded). `env` sets it for the
# actual test process, one layer downstream of doppler's own injection.
test-integration:
    doppler run --project {{doppler_project}} --config dev -- env POSTGRES_DB=knowhow_test pnpm run test:integration

# lexlegis laws (laws/): stateful property tests. Same dedicated-database
# override as test-integration (the DB-backed laws refuse anything but a "test"
# database and make lexlegis exit non-zero if they cannot run).
test-laws:
    doppler run --project {{doppler_project}} --config dev -- env POSTGRES_DB=knowhow_test pnpm run test:laws

# Syntax-checks infra/ansible/ (inventory, playbook, every role) without
# applying anything. No local `ansible-playbook` binary is assumed to exist
# on the host (confirmed absent during the 2026-08-07 hosting.md audit) —
# runs in a throwaway container instead, same "don't require host tooling"
# posture as the Python/PHP Docker rules. This is the CI-gated version of
# what docs/plans/plan-setup-hosting.md's per-phase "Tests" sections call an
# idempotency check's cheapest layer; it does not replace running the real
# `ansible-playbook --check` dry run against a target host before a real
# deploy.
infra-check:
    docker run --rm -v "{{justfile_directory()}}/infra/ansible":/ansible -w /ansible \
        --entrypoint sh python:3.12-slim -c ' \
            pip install --quiet ansible-core && \
            ansible-galaxy collection install -r requirements.yml && \
            ansible-playbook playbook.yml -i inventory.yml --syntax-check'

# Build every apps/* image with its environment pulled from Doppler, then
# push to GitHub Container Registry — once per BUILD_VARIANT ("managed" and,
# for apps that ship one, "self-hosted"; today only `server` has a
# self-hosted variant — see tools/build-bundle.mjs and spec-self-hosted.md
# Decision 1's 2026-08-04 amendment).
#
# Tag/channel separation (plan-deliver-licensing.md §2 Phase 0, §6 —
# resolved 2026-08-04): the two variants publish under a MANDATORY,
# non-omittable tag component (`-managed`/`-self-hosted`), never a shared
# default tag, so a self-hosted pull configuration can never silently
# resolve to the managed variant by a tag typo or fallback. This is
# necessary but not sufficient on its own — the actual security-relevant
# exclusion is `tools/build-bundle.mjs`'s module-graph + schema-string
# checks, run as part of `docker build` itself (Gate: this recipe fails
# loudly, before any push, if BUILD_VARIANT=self-hosted and either check
# finds managed-mode-only code reachable).
#
# STUB: the actual `docker login`/`docker push` to ghcr.io is commented out
# below until the GHCR owner/org and credentials are decided — see the
# TODO. Building (both variants, for `server`) already works end to end.
docker-push config="dev":
    #!/usr/bin/env bash
    set -euo pipefail
    rev="$(git rev-parse --short HEAD 2>/dev/null || echo dev)"
    for app in {{apps}}; do
        # `server` is the only apps/* deployable with a self-hosted variant
        # today (spec-self-hosted.md scopes self-hosted packaging to it) —
        # every other app in `apps :=` above only ever builds "managed".
        # Extend this list, not the loop shape, the day a second app needs
        # a self-hosted variant.
        if [ "${app}" = "server" ]; then
            variants="managed self-hosted"
        else
            variants="managed"
        fi
        for variant in ${variants}; do
            tag="ghcr.io/todo-owner/knowhow-${app}:${variant}-${rev}"
            echo "==> building ${tag} (BUILD_VARIANT=${variant})"
            doppler run --project {{doppler_project}} --config {{config}} -- \
                docker build --build-arg APP_NAME="${app}" --build-arg BUILD_VARIANT="${variant}" -t "${tag}" .
            echo "STUB: not pushing yet — ghcr.io owner/credentials not wired up."
            # doppler run --project {{doppler_project}} --config {{config}} -- \
            #     docker login ghcr.io -u "$GITHUB_ACTOR" -p "$GITHUB_TOKEN"
            # docker push "${tag}"
        done
    done

# Push the local ~/knowhow-mirrors to the dogfood VM, where the `code` connector
# reads them at /local-projects (see infra/ansible/roles/knowhow). Files are
# chowned to uid 1000, the container's user: git refuses repos owned by anyone
# else ("dubious ownership"). One-way:
# --delete makes the VM copy match; the VM never writes back.
mirrors_host := "knowhow.mystery.digital"
sync-mirrors:
    rsync -a --delete --chown=1000:1000 "$HOME/knowhow-mirrors/" "root@{{mirrors_host}}:/home/knowhow/knowhow-mirrors/"

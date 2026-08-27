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

# Every test type this repo has, except Playwright/browser e2e (none exists
# yet — add it here the day one does). Runs in cheapest-first order so a
# broken story or a unit failure is reported before paying for the slower
# integration suite; `just` stops at the first recipe that fails.
test: test-storybook test-admin test-unit test-integration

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
# on its own) and Doppler env — same DB the `dev` recipe's containers use.
test-integration:
    doppler run --project {{doppler_project}} --config dev -- pnpm run test:integration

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

# syntax=docker/dockerfile:1
#
# Builds any single apps/* deployable, selected via APP_NAME (must match both
# the apps/<APP_NAME> directory name and that package's "@knowhow/<APP_NAME>"
# name in package.json). Add a new apps/* deployable and this Dockerfile keeps
# working unchanged — just pass a different --build-arg APP_NAME.
#
# Ships bundled + minified first-party JS only: tools/build-bundle.mjs
# (esbuild) inlines apps/<APP_NAME> and every @knowhow/* workspace package it
# depends on into one file, leaving genuine third-party npm packages as real,
# installed node_modules. The runtime stage copies nothing from /repo except
# that bundle and its own pruned node_modules — no raw .ts source, no other
# package's src/, no tests, no docs.

# NODE_IMAGE default is glibc-based (not alpine): @xenova/transformers ships
# a prebuilt onnxruntime-node binary linked against glibc, which crashes
# under alpine's musl libc even with libc6-compat installed (dlopen
# succeeds, but onnxruntime itself throws `Ort::Exception` on init) —
# confirmed pre-existing, unrelated to this Dockerfile's bundling change;
# it would affect the old per-package-dist build the same way. Overridable
# via --build-arg NODE_IMAGE for apps that don't carry that dependency.
#
# BUILD_VARIANT ("managed" default, or "self-hosted") — plan-deliver-
# licensing.md §1/§2 Phase 0, spec-self-hosted.md Decision 1's 2026-08-04
# amendment. Passed straight through to tools/build-bundle.mjs, which is the
# ONE mechanism that actually excludes ManagedTenantSource/
# PostgresTenantLicenseStore/the licensing.tenant_state read path from a
# self-hosted image (bundler `define` + dead-code elimination + its own
# module-graph/schema-string verification — see that script's header
# comment). This Dockerfile does not itself know or care which variant it's
# building beyond selecting the matching runtime-root directory the script
# already emits under a distinct name per variant
# (dist/runtime-root vs. dist/runtime-root-self-hosted) — the same
# structural-unambiguity property the image tag/publish step also relies on
# (justfile's `docker-push`), so a self-hosted build can never be confused
# for a managed one at any stage from bundling through to publishing.
ARG APP_NAME=server
ARG BUILD_VARIANT=managed
ARG PNPM_VERSION=11.16.0
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
ARG APP_NAME
ARG BUILD_VARIANT
ARG PNPM_VERSION
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile

# Typecheck gate: esbuild bundling below strips types without checking them,
# so run the workspace's own `tsc -b` here — a type error fails the image
# build fast, before paying for the slower prebundle/bundle/install steps.
# (This restores the gate the old per-package `tsc` build step provided.)
RUN pnpm run typecheck

# App-declared pre-bundle step: an app that needs extra build output ready
# before bundling declares a `prebundle` script in its own package.json —
# e.g. apps/server's builds packages/marketing's Next.js static export
# (packages/marketing/out), a runtime asset served off disk by
# bootstrap/marketing-server.ts, not an importable @knowhow/* dependency
# (docs/adr/0002), so the bundling step below can't derive it from the
# dependency graph. Apps without a prebundle script skip this
# (--if-present), keeping this Dockerfile app-agnostic. tools/build-bundle.mjs
# exits non-zero if a required manifest asset (package.json
# "knowhow.bundleAssets") is missing, so a skipped/broken prebundle fails
# here at build time, never as a crash-loop at container startup.
RUN pnpm --filter "@knowhow/${APP_NAME}" run --if-present prebundle

# Bundles apps/${APP_NAME} + its first-party @knowhow/* dependency closure
# into apps/${APP_NAME}/dist/runtime-root/ (managed) or
# apps/${APP_NAME}/dist/runtime-root-self-hosted/ (self-hosted, ${BUILD_VARIANT}
# above) — a self-contained tree (bundle, third-party-only package.json with
# lockfile-resolved exact versions, and the handful of non-code runtime
# assets the app reads off disk: tools/module-graph.json, packages/*/migrations
# *.sql, and the app's own declared "knowhow.bundleAssets") ready to become
# the runtime image's filesystem as-is. For BUILD_VARIANT=self-hosted this
# step FAILS THE BUILD (non-zero exit) if either the module-graph or
# schema-string exclusion check finds managed-mode-only code reachable — see
# tools/build-bundle.mjs's own header comment.
RUN node tools/build-bundle.mjs "${APP_NAME}" "${BUILD_VARIANT}"

# Selects the variant-specific runtime-root directory name (see the bundling
# step's comment above) into one fixed path, so every step below this one —
# same as before this ARG existed — never needs to know which variant it's
# copying.
RUN case "${BUILD_VARIANT}" in \
      managed) ln -s "runtime-root" "apps/${APP_NAME}/dist/selected-runtime-root" ;; \
      self-hosted) ln -s "runtime-root-self-hosted" "apps/${APP_NAME}/dist/selected-runtime-root" ;; \
      *) echo "Dockerfile: unknown BUILD_VARIANT '${BUILD_VARIANT}' (expected 'managed' or 'self-hosted')" >&2; exit 1 ;; \
    esac

# Image-derived build identity (docs/plans/plan-workstream-7.md D16): writes
# dist/bundle/build-id = sha256 over every other bundle file, AFTER bundling
# and variant selection, so any change to bundled code changes the id. It
# stamps the ingest-dedup fingerprint; nothing is set by a human.
RUN node tools/write-build-id.mjs "apps/${APP_NAME}/dist/selected-runtime-root/apps/${APP_NAME}/dist/bundle"

# Installs only the third-party dependencies the bundle still imports
# (apps/${APP_NAME}/dist/runtime-root/package.json), producing a real,
# non-symlinked node_modules scoped to exactly that list — not the workspace
# node_modules, which is arranged per-package and doesn't have every
# transitively-bundled package's deps available from a single flat
# location. The direct dependencies in that package.json are pinned by
# tools/build-bundle.mjs to the EXACT versions the frozen-lockfile install
# above resolved (no lockfile is carried into this directory, so exact pins
# are what keeps this install on the versions CI tested); transitive
# dependencies are constrained by those pinned directs' own ranges.
# Postinstall scripts run only for packages on the onlyBuiltDependencies
# allow-list, carried from the workspace's pnpm-workspace.yaml into this
# directory's own pnpm-workspace.yaml by the bundling step above (which
# fails the build if that allow-list can't be extracted faithfully). There
# is deliberately NO `pnpm approve-builds --all` fallback: pnpm exits
# non-zero when a dependency's build scripts are ignored, so a new,
# un-vetted postinstall fails this build loudly — extend the workspace
# allow-list consciously instead of blanket-approving here.
WORKDIR /repo/apps/${APP_NAME}/dist/selected-runtime-root
RUN pnpm install --prod

FROM ${NODE_IMAGE} AS runtime
ARG APP_NAME
WORKDIR /app
# connectors/code shells out to the real system `git` binary
# (packages/connectors/code/src/adapters/git-cli.ts) — spec-connectors.md's
# own "Open decisions" named this as the connector's chosen SDK approach.
# Without it, every code/ container sync fails immediately with `spawn git
# ENOENT`, classified `permanent` (packages/connectors/code/src/domain/
# classify-error.ts) and quarantined on its very first attempt — silent
# unless someone happens to check connector_sync_state, since
# RunDueSyncs isolates and swallows per-container failures by design
# (packages/connectors/runtime/src/app/run-due-syncs.ts). Installed before
# switching to the unprivileged `node` user below.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /repo/apps/${APP_NAME}/dist/selected-runtime-root /app
ENV NODE_ENV=production
WORKDIR /app/apps/${APP_NAME}
USER node
CMD ["node", "dist/bundle/main.js"]

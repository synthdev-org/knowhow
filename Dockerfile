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
ARG APP_NAME=server
ARG PNPM_VERSION=11.16.0
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
ARG APP_NAME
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
# e.g. apps/server's builds its agent skill and admin build, runtime assets served off disk by
# bootstrap/marketing-server.ts, not an importable @knowhow/* dependency
# (docs/adr/0002), so the bundling step below can't derive it from the
# dependency graph. Apps without a prebundle script skip this
# (--if-present), keeping this Dockerfile app-agnostic. tools/build-bundle.mjs
# exits non-zero if a required manifest asset (package.json
# "knowhow.bundleAssets") is missing, so a skipped/broken prebundle fails
# here at build time, never as a crash-loop at container startup.
RUN pnpm --filter "@knowhow/${APP_NAME}" run --if-present prebundle

# Bundles apps/${APP_NAME} + its first-party @knowhow/* dependency closure into
# apps/${APP_NAME}/dist/runtime-root/: the bundle, a third-party-only
# package.json with exact versions, and the non-code runtime assets.
RUN node tools/build-bundle.mjs "${APP_NAME}"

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
WORKDIR /repo/apps/${APP_NAME}/dist/runtime-root
RUN pnpm install --prod

# Optional enterprise SSO plugin (docs/adr/0009). The plugin is a private package, so it never comes from a registry:
# the operator packs it (`npm pack` in knowhow-enterprise) and passes the directory holding that one .tgz as the named
# build context `sso-plugin` (docker-compose.yml, KNOWHOW_SSO_PLUGIN_DIR). With the default empty context nothing is
# installed and the server runs password-only. This stage never touches the app bundle above.
FROM scratch AS sso-plugin
FROM ${NODE_IMAGE} AS sso-plugin-install
COPY --from=sso-plugin / /in
WORKDIR /out
RUN set -e; \
    n=$(find /in -maxdepth 1 -name '*.tgz' | wc -l); \
    if [ "$n" -gt 1 ]; then echo "sso-plugin: expected at most one .tgz in the plugin context, found $n" >&2; exit 1; fi; \
    mkdir node_modules; \
    if [ "$n" -eq 1 ]; then npm init -y >/dev/null && npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock /in/*.tgz; fi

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
COPY --from=build --chown=node:node /repo/apps/${APP_NAME}/dist/runtime-root /app
# Next to the bundle, so `import("@knowhow/enterprise")` resolves from it; empty when no plugin was supplied.
COPY --from=sso-plugin-install --chown=node:node /out/node_modules /app/apps/${APP_NAME}/node_modules
ENV NODE_ENV=production
WORKDIR /app/apps/${APP_NAME}
USER node
CMD ["node", "dist/bundle/main.js"]

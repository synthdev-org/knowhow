# syntax=docker/dockerfile:1
#
# Postgres 16 carrying BOTH pgvector ("vector") and Apache AGE ("age") in one
# instance — spec-modules.md commits to one Postgres for the modular monolith,
# and plan-seams.md's seam K pins the platform-bootstrap migration to Postgres
# 16, so this image stays on 16 to match.
#
# No official image ships both extensions together, so this builds AGE from
# source on top of the official pgvector image (which already ships pgvector
# prebuilt for PG16 via the upstream PGDG package).
#
# Version pins (deliberately exact, not floating tags):
#   - Base:   pgvector/pgvector:0.8.6-pg16 (Debian bookworm/PGDG, Postgres 16.x).
#             pgvector is pinned to the 0.8.6 line that plan-workstream-5.md's
#             Phase 1 measured (tag verified to exist on Docker Hub, 2026-10-15;
#             the floating pg16 tag had already moved to 0.8.7). Iterative index
#             scans (hnsw.iterative_scan) need pgvector >= 0.8; INDEXING_HNSW_EF_SEARCH
#             needs only >= 0.5. Bump deliberately, re-running scale:dense-arm.
#   - AGE:    apache/age tag PG16/v1.6.0-rc0 — the latest release AGE has cut
#             specifically for the PG16 branch (confirmed via AGE's GitHub
#             releases; AGE tags each release per-Postgres-major, e.g.
#             PG16/v1.6.0-rc0, PG17/v1.6.0-rc0, ...).
# Both were built and smoke-tested together (CREATE EXTENSION vector; CREATE
# EXTENSION age; ag_catalog.create_graph(...)) before this file was written.
#
# No explicit USER instruction here (SonarQube docker:S6471 flags this file
# as "might run as root" — verified false positive, see below): the base
# image's inherited docker-entrypoint.sh must start as root so it can chown
# a fresh/mounted $PGDATA volume and run initdb, then re-execs itself as
# `gosu postgres` before ever starting the postgres server process (this is
# the exact "some official images already provide a non-root user — for
# example, postgresql" case the rule's own docs call out). Adding `USER
# postgres` here would skip that root-only chown/initdb step and break
# container startup against a fresh named volume (e.g. docker-compose.yml's
# `pgdata` volume on first boot).
FROM pgvector/pgvector:0.8.6-pg16

ARG AGE_TAG=PG16/v1.6.0-rc0

# Build AGE from source against the matching postgresql-server-dev-16 headers
# (already resolvable — the base image's PGDG apt source includes them), then
# strip the build toolchain back out so the final image only carries the
# compiled extension, not a compiler.
RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends \
        postgresql-server-dev-16 \
        build-essential \
        bison \
        flex \
        libreadline-dev \
        zlib1g-dev \
        git \
        ca-certificates \
    && git clone --branch "${AGE_TAG}" --depth 1 https://github.com/apache/age.git /tmp/age \
    && make -C /tmp/age PG_CONFIG=/usr/bin/pg_config -j"$(nproc)" \
    && make -C /tmp/age PG_CONFIG=/usr/bin/pg_config install \
    && rm -rf /tmp/age \
    && apt-get purge -y --auto-remove postgresql-server-dev-16 build-essential bison flex git \
    && rm -rf /var/lib/apt/lists/*

# AGE needs its shared library preloaded at server start (and per-session) to
# be fully usable — see age.apache.org's setup docs. CREATE EXTENSION itself
# works without this, but Phase 5's Cypher usage needs it, so it's set here
# rather than deferred. Postgres refuses to start if a preload library is
# missing, which makes this a build-time guarantee, not just a runtime hope.
CMD ["postgres", "-c", "shared_preload_libraries=age", "-c", "session_preload_libraries=age"]

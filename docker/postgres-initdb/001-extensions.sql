-- Runs once, on first container start, via docker-entrypoint-initdb.d.
-- Extensions are an instance-level prerequisite (docs/plans/plan-phase-0.md,
-- D4), not a module-owned table, so this lives outside any module's
-- migrations. The composition root's platform-bootstrap migration
-- (plan-phase-0.md D5/seam K) re-runs the same two statements against every
-- connection pool/instance for non-compose environments; this file is what
-- makes local `docker compose` dev carry both from a cold start.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS age;

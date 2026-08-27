-- licensing/ owns exactly this table for self-hosted deployment-wide state
-- (architecture rule 11 — one module, one data owner). Reproduced verbatim
-- from docs/spec-licensing.md's "Schema" section, self-hosted half only —
-- the managed-mode `licensing.tenant_state` table is a different engineer's
-- migration 0002, deliberately not added here.
--
-- Singleton-row trick: `id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id)` only
-- ever admits a single row where id = true (CHECK rejects id = false, and
-- the PRIMARY KEY rejects a second id = true row) — there is exactly one
-- deployment, so exactly one row of deployment-wide license state can ever
-- exist. The adapter's `write()` always UPSERTs on this fixed key rather
-- than issuing a bare INSERT, so the constraint is a backstop, never the
-- normal-path source of a duplicate-key error.

CREATE SCHEMA IF NOT EXISTS licensing;

CREATE TABLE IF NOT EXISTS licensing.deployment_state (
  id                      BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  license_token           TEXT,
  license_id              TEXT,
  instance_id             UUID NOT NULL,
  not_valid_since          TIMESTAMPTZ,
  not_valid_reason         TEXT CHECK (not_valid_reason IN
                              ('not_installed', 'invalid_signature', 'expired', 'revoked')),
  highest_observed_at      TIMESTAMPTZ NOT NULL,
  state_integrity_tag      TEXT NOT NULL,
  last_phone_home_at       TIMESTAMPTZ,
  last_phone_home_result   TEXT CHECK (last_phone_home_result IN ('active', 'revoked', 'unreachable')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

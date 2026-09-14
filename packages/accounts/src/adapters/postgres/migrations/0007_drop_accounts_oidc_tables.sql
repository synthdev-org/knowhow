-- REQUIRES-CONFIRMATION-ENV: TIER1_SSO_CONTRACT_STEP_CONFIRMED
--
-- plan-knowhow-phase-3.md Phase 5 "Contract step (drop old tables)" — the one deliberately
-- irreversible action in that plan. Drops accounts.oidc_config/oidc_identity/oidc_login_attempt
-- (0005_accounts_oidc_config.sql/0006_accounts_oidc_login.sql above) and their three now-unused
-- SECURITY DEFINER resolver functions (resolve_oidc_config_by_domain/
-- resolve_oidc_identity_by_subject/resolve_oidc_login_attempt, also 0006) once they are confirmed
-- unreferenced.
--
-- Confirmed unreferenced (grepped this repo before writing this file): Phase 4 already deleted
-- every in-repo caller of these tables/functions (HttpOidcClient/OidcClientSecretCipher/
-- PgOidcConfigRepository/PgOidcIdentityRepository/PgOidcLoginAttemptRepository and their own
-- integration tests are all gone — apps/server/src/main.ts's own comment: "these no longer depend
-- on any direct in-repo OIDC adapter... they depend on the SsoProvider port"). The only remaining
-- references anywhere in this repo are comments citing this schema as a naming/encryption-pattern
-- precedent (packages/connectors/webhook's domain/webhook-container.ts and
-- migrations/0003_webhook_container_signing.sql, docs/specs/spec-oidc-machine-credentials.md) —
-- tracked separately by plan-knowhow-phase-3.md's own "Documentation cleanup" bullet, out of this
-- migration's scope; this migration only touches the schema.
--
-- accounts.user.password_hash is left nullable (0006's own ALTER, not reverted here) — JIT-
-- provisioned SSO users created before this drop keep their real, permanent NULL password_hash;
-- SSO itself is unaffected by this drop (it now lives entirely in knowhow-enterprise's tier1_sso
-- schema, a separate physical set of tables this migration never touches).
--
-- ---------------------------------------------------------------------------------------------
-- ORDERING — mirrors tools/contract-step-gate.ts's own header comment; read that file's comment
-- for the full design.
-- ---------------------------------------------------------------------------------------------
-- CODE-ENFORCED (2026-09-09 plan-audit fix — this used to be a documented-only precondition,
-- corrected after review flagged that `apps/server/src/bootstrap/migrate.ts`'s runner would
-- otherwise apply ANY pending *.sql file it finds for a module unconditionally, in filename
-- order, the moment this file exists on disk — including against a real production database that
-- has never actually run Phase 4's cutover yet). The `REQUIRES-CONFIRMATION-ENV` marker comment
-- above means `runMigrations` SKIPS this file (does not apply it, does not record it as applied,
-- does not throw) unless the named env var is set to exactly `"true"` in the process running
-- `migrate:apply` — the runner's own header comment (`requiredConfirmationEnvVar`) documents the
-- generic mechanism. The actual gate is still `tools/contract-step-gate.ts`, a SEPARATE pre-flight
-- script an operator must run and see exit 0 first — this marker does not evaluate the gate's own
-- conditions itself, it only prevents this migration from being reachable at all until a human has
-- explicitly confirmed that gate passed. There is no rollback once this runs
-- (plan-knowhow-phase-3.md "Compatibility & rollout": "Phase 5's contract step is the one
-- irreversible step") — restoring from backup is the only recovery path past this point, which is
-- exactly what the gate script's own self-hosted-backup-confirmation condition exists to make sure
-- is actually available first.
--
-- Real deployment ordering:
--   1. Run tools/contract-step-gate.ts. It must exit 0.
--   2. Only then, in the SAME operator session, export
--      TIER1_SSO_CONTRACT_STEP_CONFIRMED=true and apply this migration (e.g. via `migrate:apply`).
--      Omitting step 2's env var leaves this migration harmlessly un-applied (a structured
--      `migration_confirmation_gate_not_met` warning is logged, and the rest of `migrate:apply`
--      still proceeds normally) — it is retried, and re-gated, on every subsequent run.

DROP FUNCTION IF EXISTS accounts.resolve_oidc_config_by_domain(accounts.citext);
DROP FUNCTION IF EXISTS accounts.resolve_oidc_identity_by_subject(UUID, TEXT);
DROP FUNCTION IF EXISTS accounts.resolve_oidc_login_attempt(BYTEA);

DROP TABLE IF EXISTS accounts.oidc_login_attempt;
DROP TABLE IF EXISTS accounts.oidc_identity;
DROP TABLE IF EXISTS accounts.oidc_config;

-- Supporting indexes for the accounts schema (0001 defined only the PKs and
-- UNIQUE constraints). Every management-path query runs under the forced
-- tenant_isolation RLS policy (`tenant_id = current_setting('app.tenant_id')`)
-- and every tenant-scoped statement filters on tenant_id explicitly — with no
-- tenant_id index, each of those is a full-table scan.
--
--   * accounts.session grows unboundedly (a row per login, never deleted) and
--     is hit by `revokeAllForUser`'s tenant_id + user_id UPDATE on every
--     `ResetPassword`/`RemoveMember` — the partial index below covers exactly
--     its predicate (`... AND revoked_at IS NULL`) while staying small: only
--     live sessions are indexed, the ever-growing revoked tail is not.
--   * accounts.user is read per-tenant by `ListMembers`
--     (findActiveByTenantId), the last-admin COUNT, and the RLS predicate.
--   * accounts.invitation / accounts.password_reset are smaller but carry the
--     same RLS predicate and tenant-scoped lookups.

CREATE INDEX idx_session_tenant_user_live ON accounts.session (tenant_id, user_id)
  WHERE revoked_at IS NULL;
CREATE INDEX idx_user_tenant           ON accounts.user (tenant_id);
CREATE INDEX idx_invitation_tenant     ON accounts.invitation (tenant_id);
CREATE INDEX idx_password_reset_tenant ON accounts.password_reset (tenant_id);

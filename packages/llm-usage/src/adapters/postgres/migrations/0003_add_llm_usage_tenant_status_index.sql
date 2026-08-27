-- Assumption A8 (docs/plans/plan-llm-usage-dashboard.md WP1): the summary/
-- KPI reads are covered by idx_llm_usage_tenant_time (tenant_id,
-- created_at DESC), but ListUsageEntries' `status`-filtered case (Decision 1)
-- has no covering index today — only _time/_model/_site exist
-- (0001_create_llm_usage_log.sql). A `status = 'error'` filter over a
-- 90-day range on a high-volume tenant could otherwise force scanning most
-- of the tenant's row volume before returning one page. Adding this index is
-- what lets `/llm-usage/entries` legitimately stay unrate-limited (Decision
-- 3's own "single bounded query" framing) rather than needing a new
-- rate-limit bucket for a route the PRD explicitly reasoned should not need
-- one. Additive only — no existing query changes shape or plan.

-- `id DESC` tie-breaks alongside `created_at DESC` because pg-usage-query.ts's
-- keyset pagination orders/filters by the composite `(created_at, id) DESC`
-- (code-review finding) — without it, a status-filtered page with multiple
-- rows sharing a `created_at` still needs a separate sort/filter step for the
-- `id` tie-break even though the index already covers `tenant_id`/`status`.
CREATE INDEX idx_llm_usage_tenant_status ON llm_usage_log (tenant_id, status, created_at DESC, id DESC);

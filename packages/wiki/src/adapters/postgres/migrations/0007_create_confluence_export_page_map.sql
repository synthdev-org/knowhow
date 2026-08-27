-- wiki/ owns this table exclusively (architecture rule 11 — one module, one
-- data owner). docs/plans/plan-complete-wiki.md Phase 5: tracks the
-- durable mapping from a wiki page to the Confluence page it was exported
-- to, one row per (tenant, wiki page) ever exported.
--
-- **Fixes a `plan-review` blocking finding.** The original design tracked a
-- `content_hash` of `PageContent.body` to skip unchanged pages, but
-- `GetPage` re-synthesizes live on every call with no determinism guarantee
-- across LLM calls (`get-page.ts`'s own header: "Renders on EVERY call,
-- never from a stored body... there is no 'regenerate' operation") — so
-- that hash would differ almost every run, and the "skip unchanged pages"
-- property the first draft's tests claimed to prove was never actually
-- guaranteed by the design. `confluence_version` instead tracks
-- Confluence's own optimistic-concurrency version number, which
-- `updatePage` needs to call regardless — free to track, and actually
-- reliable (used by a later phase's export walk to detect/skip a `409`
-- version conflict, not to decide whether to skip a page at all).
--
-- tenant_id: same application-level-reference convention as
-- wiki.tenant_config (0001's header comment) — no FK to tenancy.tenant.
-- wiki_page_id: same application-level-reference convention to wiki.page —
-- 0003_create_redirect.sql's own wiki.redirect table already establishes
-- that even a same-module, same-schema reference stays a plain column here,
-- not a DB FK (no precedent wiki.* table uses one).
--
-- (tenant_id, wiki_page_id) is the primary key — at most one Confluence
-- destination page tracked per wiki page per tenant, matching
-- ConfluenceExportPageMapStore's own (tenantId, wikiPageId)-keyed `get`/
-- `upsert` port shape.
--
-- Tenant-scoped: RLS reuses tenancy/'s canonical template EXACTLY, kept
-- byte-for-byte identical to `tenantIsolationRlsDdl("wiki.confluence_export_page_map")`
-- and asserted so by ../rls-ddl.test.ts — see 0001's header comment for the
-- full rationale (same convention, not repeated here).

CREATE TABLE wiki.confluence_export_page_map (
  tenant_id            UUID NOT NULL,        -- application-level reference to tenancy.tenant.id — see header comment
  wiki_page_id         UUID NOT NULL,        -- application-level reference to wiki.page.id — see header comment
  confluence_page_id   TEXT NOT NULL,
  confluence_version   INT NOT NULL,
  last_synced_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, wiki_page_id)
);

ALTER TABLE wiki.confluence_export_page_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE wiki.confluence_export_page_map FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wiki.confluence_export_page_map
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

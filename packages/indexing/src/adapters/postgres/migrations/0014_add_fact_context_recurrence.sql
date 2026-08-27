-- indexing/ owns this table (architecture rule 11). Decision D1
-- (2026-08-09, docs/plans/plan-context-intelligence.md; spec-fact-context.md
-- axis 2, revised) — annual recurring windows. DDL ONLY, no backfill
-- (Assumption A2): `fact_context` is FORCE ROW LEVEL SECURITY'd, so a
-- row-level UPDATE/backfill inside a migration would be this repo's first
-- and would silently assume a superuser migration runner; there is also
-- nothing deterministic to backfill — zero existing rows carry a recurrence
-- hint (ground truth, ExtractedContext never wrote one prior to this change).
-- Both `recurrence` (nullable) and the fallback hint (`extra.recurrence_hint`,
-- already-existing JSONB column, no schema change needed for the hint itself)
-- populate only as documents re-ingest through normal sweeps/upserts; until
-- then `recurrence IS NULL` is exactly today's plain fixed-window behavior.
--
-- `recurrence = 'annual'` turns `effective_from`/`effective_until` from "the
-- one period this fact is ever valid" into an ANCHOR window: both bounds
-- become required, `effective_until` must be strictly after `effective_from`,
-- and the span must be strictly under one year (a >=1-year "annual" window is
-- degenerate always-in-window and must be rejected at write time — the CHECK
-- below, not trusted to ranking/retrieval to catch). At query time the fact
-- is in-window whenever `as_of` falls inside the anchor's month-day span in
-- ANY year (year-boundary spans, e.g. Dec 20 -> Jan 5, included via
-- wrap-around ordinal comparison — see index-query-filters.ts's
-- `isWithinRecurringWindow`, Assumption A7).

ALTER TABLE fact_context
  ADD COLUMN recurrence TEXT CHECK (recurrence IN ('annual'));

ALTER TABLE fact_context
  ADD CONSTRAINT fact_context_recurrence_requires_anchor_window
  CHECK (
    recurrence IS NULL
    OR (
      effective_from IS NOT NULL
      AND effective_until IS NOT NULL
      AND effective_until > effective_from
      AND effective_until < effective_from + INTERVAL '1 year'
    )
  );

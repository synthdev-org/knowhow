-- indexing/ owns this table (architecture rule 11). Decision D2
-- (2026-08-09, docs/plans/plan-context-intelligence.md; spec-fact-context.md
-- axis 11) — the components[] axis. DDL ONLY, no backfill (Assumption A2):
-- same FORCE-ROW-LEVEL-SECURITY / "nothing deterministic to backfill" reasons
-- as 0014_add_fact_context_recurrence.sql's own header comment — zero
-- existing rows carry component tags (ground truth, ExtractedContext never
-- wrote any prior to this change). `components` populates only as documents
-- re-ingest through normal sweeps/upserts; until then `components = '{}'` is
-- neutral-by-construction (W_components stays 1.0 — spec-search.md "Ranking
-- model").
--
-- `NOT NULL DEFAULT '{}'` (unlike `recurrence`'s nullable column) — matches
-- spec-indexing.md's "Data model": the column itself defaults to an empty
-- array rather than allowing NULL, so every existing/absent-signal row reads
-- back as `[]`, never `NULL`.
--
-- Deliberately NO INDEX (ground truth: no SQL predicate ever touches this
-- column — `components` is a ranking-only signal; the overlap test runs in
-- JS, in `search/domain`'s `RankingPolicy`, over candidates `IndexQuery` has
-- already hard-filtered and pre-LIMIT-fetched — spec-fact-context.md axis
-- 11's "no-index decision"). A GIN index here would be premature
-- optimization with no read path to justify it.

ALTER TABLE fact_context
  ADD COLUMN components TEXT[] NOT NULL DEFAULT '{}';

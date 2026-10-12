-- indexing/ owns these tables (architecture rule 11). Hybrid retrieval's
-- lexical arm (docs/plans/plan-workstream-3.md Phase 3; spec-indexing.md
-- "Data model"). DDL ONLY, no backfill: both columns are GENERATED ALWAYS ...
-- STORED, so Postgres computes them itself for every existing row inside the
-- ADD COLUMN and for every later INSERT/UPDATE — no write-path change in
-- indexing/'s adapters and nothing for a migration to UPDATE (which, on
-- FORCE-ROW-LEVEL-SECURITY tables, would be this repo's first row-level
-- backfill inside a migration — see 0014's header for why that is avoided).
--
-- Inert until read: nothing queries `fts` until Phase 5's PgIndexQuery lexical
-- arm, which is itself default-off behind INDEXING_HYBRID_RETRIEVAL. A
-- rollback binary against the migrated schema works unchanged (old code never
-- names the column). Rollback of the schema itself is not needed unless the
-- whole workstream is abandoned.
--
-- Expression (decided by plan-workstream-3.md Phase 2's measurement, "Phase 2
-- results"):
--   * config `english` (not `simple`: stopword removal/stemming keeps
--     question-shaped queries intact under websearch_to_tsquery's AND
--     semantics; `simple` regressed aggregate MRR/NDCG on both corpora).
--   * chunks text source = content || Layer-1 metadata `summary` ||
--     `questions`. `metadata->>'questions'` is the JSON-array text; its quotes
--     and brackets are tokenizer separators, so it tokenizes cleanly.
--     `intent` was measured and adds nothing. A chunk with empty metadata
--     (degraded Layer 1, `{}`) falls back to content only via coalesce.
--   * propositions have no Layer-1 metadata: same config, `content` only. The
--     propositions arm was NOT measured in Phase 2 (no propositions existed in
--     the spike corpus) — the expression is by analogy to chunks.
--   * `content || ' ' || coalesce(...)`: `content` is NOT NULL on both tables,
--     so no coalesce is needed on it.
-- Query side (Phase 5, not this migration): websearch_to_tsquery(
-- 'english'::regconfig, $queryText), `fts @@ q`, ORDER BY ts_rank_cd(fts, q).
-- The regconfig is cast explicitly: only the regconfig-typed form of
-- to_tsvector is IMMUTABLE and therefore legal in a generated column (the
-- one-argument form uses default_text_search_config and is STABLE);
-- documents.fts in 0001 relies on the same form. Verified by applying this
-- file to a real database (measured below), not assumed.
--
-- GIN indexes: needed by the `fts @@ q` predicate Phase 5 adds; without them
-- every lexical query is a seq scan over the tenant's chunks.
--
-- Lock behavior: runs under the migration runner's one-transaction-per-file
-- BEGIN/COMMIT (apps/server/src/bootstrap/migrate.ts). ALTER TABLE ... ADD COLUMN
-- GENERATED STORED rewrites the whole table under ACCESS EXCLUSIVE, then each
-- CREATE INDEX takes SHARE (blocks writes, not reads — and reads are already
-- blocked by the ACCESS EXCLUSIVE held until COMMIT). Boot is therefore
-- blocked on this migration for the duration below and writers/readers on
-- other connections wait; there is no CONCURRENTLY form inside a transaction.
--
-- Measured cost (2026-10-12, scratch Postgres 16.15 from the knowhow-postgres
-- image, dedicated container, never the dogfood DB; 200,000 chunks of
-- golden-set-corpus text, each with Layer-1 summary/intent/questions
-- metadata, plus 200,000 propositions of <=160 chars; chunks table 281 MB,
-- propositions 52 MB before; rows made unique by a per-row token suffix, so
-- the lexicon is larger than real prose — an upper-ish bound):
--   ALTER TABLE chunks ADD COLUMN fts ..........  20.7 s (table rewrite)
--   CREATE INDEX idx_chunks_fts ................   2.0 s   index 27 MB
--   ALTER TABLE propositions ADD COLUMN fts ....   2.1 s
--   CREATE INDEX idx_propositions_fts ..........   0.3 s   index 6 MB
--   total, one transaction ...................... ~25 s
--   table size after: chunks 513 MB (+232 MB), propositions 99 MB (+47 MB)
-- i.e. roughly 0.1 ms per chunk of boot-time rewrite and ~1.2 MB of tsvector
-- per 1,000 chunks. A host with under ~10k chunks migrates in well under a
-- second; the managed host needs a maintenance note only if it holds on the
-- order of a million chunks (~100 s).

ALTER TABLE chunks
  ADD COLUMN fts tsvector GENERATED ALWAYS AS (
    to_tsvector('english'::regconfig,
      content || ' ' || coalesce(metadata->>'summary', '') || ' ' || coalesce(metadata->>'questions', ''))
  ) STORED;

CREATE INDEX idx_chunks_fts ON chunks USING GIN (fts);

ALTER TABLE propositions
  ADD COLUMN fts tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, content)) STORED;

CREATE INDEX idx_propositions_fts ON propositions USING GIN (fts);

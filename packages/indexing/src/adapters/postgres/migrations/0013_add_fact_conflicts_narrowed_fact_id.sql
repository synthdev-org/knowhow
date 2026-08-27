-- indexing/ owns this table (architecture rule 11), same as 0012's original
-- fact_conflicts creation. Implementation-necessity addition (2026-08-06
-- final verification pass, spec-reconciliation.md delivery): 0012's original
-- schema recorded previous_scopes (a split_scope resolution's pre-narrowing
-- snapshot) but never recorded WHICH of fact_a_id/fact_b_id it belonged to.
-- ConflictAdmin.revertResolution's split_scope branch (pg-conflict-admin.ts)
-- was disambiguating this by comparing each fact's CURRENT scopes against
-- previous_scopes and picking "whichever differs" — a heuristic that is
-- WRONG whenever the untouched peer fact's own current scopes also happen
-- to differ in shape from previous_scopes (the common case, since
-- previous_scopes is a snapshot specific to the narrowed fact alone, with no
-- relationship to the peer's own scopes) — verified failing directly via
-- pg-reconciliation-source.integration.test.ts's real narrow-then-revert
-- round trip, which restored the WRONG fact's scopes depending on incidental
-- row order from `WHERE id = ANY(...)`. `narrowed_fact_id` removes the
-- ambiguity outright: `NarrowFactScope`'s write records the fact it actually
-- narrowed; `revertResolution` reads it directly, no heuristic.
--
-- CHECK constraint mirrors the table's own `CHECK (fact_a_id < fact_b_id)`
-- convention: `narrowed_fact_id`, when present, must be one of the two
-- fact_conflicts row's own pair members (never an unrelated fact id).

ALTER TABLE fact_conflicts
  ADD COLUMN narrowed_fact_id UUID REFERENCES fact_context (id) ON DELETE CASCADE;

ALTER TABLE fact_conflicts
  ADD CONSTRAINT fact_conflicts_narrowed_fact_id_is_pair_member
  CHECK (narrowed_fact_id IS NULL OR narrowed_fact_id = fact_a_id OR narrowed_fact_id = fact_b_id);

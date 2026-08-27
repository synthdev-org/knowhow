// Shared in-text supersession resolve-and-write helper (Layer 2/4;
// spec-indexing.md "Population at enrichment (Layers 2/4)": "`supersedesRef`
// values are resolved to existing fact ids in a separate lookup step and
// written to `fact_supersessions`"). Extracted out of `pg-document-store.ts`
// (Layer 2's original, proposition-only copy) so Layer 4's
// `adapters/age/age-graph-store.ts` — which writes a RELATIONSHIP's
// fact_context row and therefore needs the exact same "resolve, then insert
// fact_supersessions" step for its own `supersedesRef` — reuses this ONE
// implementation rather than reimplementing the query/matching/insert
// sequence a second time (this stage's explicit brief: "REUSE Layer 2's
// narrowing helper function if one was extracted to a shared location, don't
// reimplement it" — the same reuse principle applied here to the
// supersession-write step, which had no shared location until this stage).
//
// Matching strategy is domain/supersession-resolution.ts's
// `resolveSupersessionTarget` (pure, DB-free) — this file only supplies the
// SQL: fetch candidates, then INSERT the resolved edge. Candidate pool is
// scoped to the tenant's EXISTING PROPOSITIONS only (the same scope Layer 2
// established) — links carry no free-text `content` field to match a
// `supersedesRef` phrase against, so widening the candidate pool to include
// links is not meaningful with today's schema; propositions are the only
// tenant-scoped fact-bearing free text besides chunks (and matching against
// chunk text was never the design either). Documented here as a judgment
// call this stage made explicitly, not a silent gap.
//
// EXTENDED (spec-reconciliation.md, decided/implemented): `fact_supersessions`
// has always had a `detected_by CHECK (detected_by IN ('in_text',
// 'reconciliation'))` column (migration 0006's header comment named
// 'reconciliation' as the future job's own writer from the start). This file
// now exports `insertSupersessionEdge` — the plain resolved-id INSERT step,
// parameterized on `detectedBy` — so `ReconciliationSource.recordSupersession`'s
// Postgres adapter (a later stage) can call it directly with
// `detectedBy: 'reconciliation'`, reusing this exact INSERT rather than
// reimplementing it a third time. `resolveAndInsertSupersession` (the in-text
// resolve-then-write helper both `pg-document-store.ts` and
// `age-graph-store.ts` already call) is refactored to call this new function
// with `'in_text'` after it resolves the target — its own behavior and both
// existing call sites are unchanged.

import { resolveSupersessionTarget } from "../../domain/supersession-resolution.js";
import type { PgConnection } from "./pg-pool.js";

const SELECT_SUPERSESSION_CANDIDATES_SQL = `
  SELECT fc.id AS fact_context_id, p.content
  FROM fact_context fc
  JOIN propositions p ON p.id = fc.subject_id
  WHERE fc.subject_type = 'proposition' AND fc.tenant_id = $1
  ORDER BY fc.created_at DESC
`;

const INSERT_FACT_SUPERSESSION_SQL = `
  INSERT INTO fact_supersessions (tenant_id, superseding_id, superseded_id, detected_by)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (superseding_id, superseded_id) DO NOTHING
`;

export type SupersessionDetectedBy = "in_text" | "reconciliation";

/**
 * Plain `fact_supersessions` INSERT, parameterized on `detectedBy` — the
 * shared write step behind both writers named in `fact_supersessions`' own
 * `detected_by` CHECK constraint: Layer 2/4's in-text resolution
 * (`'in_text'`, via `resolveAndInsertSupersession` below) and
 * `reconciliation/`'s sweep (`'reconciliation'`, via
 * `ReconciliationSource.recordSupersession`'s adapter). `ON CONFLICT DO
 * NOTHING` makes redelivery/re-runs idempotent — a duplicate
 * `(supersedingId, supersededId)` pair is a silent no-op, never an error.
 */
export async function insertSupersessionEdge(
  client: PgConnection,
  tenantID: string,
  supersedingId: string,
  supersededId: string,
  detectedBy: SupersessionDetectedBy,
): Promise<void> {
  await client.query(INSERT_FACT_SUPERSESSION_SQL, [tenantID, supersedingId, supersededId, detectedBy]);
}

/**
 * Resolves an in-text `supersedesRef` phrase to an existing proposition's
 * `fact_context` id (`domain/supersession-resolution.ts`'s matching
 * strategy) and writes the `fact_supersessions` edge
 * (`superseding_id = supersedingFactContextId`), `detected_by = 'in_text'`.
 * When no candidate matches, skips — logs and moves on, never fails the
 * caller's ingest and never invents a dangling FK (spec-indexing.md
 * "Population at enrichment (Layers 2/4)").
 */
export async function resolveAndInsertSupersession(
  client: PgConnection,
  tenantID: string,
  supersedingFactContextId: string,
  supersedesRef: string,
): Promise<void> {
  const { rows } = await client.query<{ fact_context_id: string; content: string }>(
    SELECT_SUPERSESSION_CANDIDATES_SQL,
    [tenantID],
  );
  const candidates = rows
    .filter((row) => row.fact_context_id !== supersedingFactContextId)
    .map((row) => ({ factContextId: row.fact_context_id, content: row.content }));

  const targetId = resolveSupersessionTarget(supersedesRef, candidates);
  if (targetId === null) {
    // eslint-disable-next-line no-console
    console.warn(
      `indexing/: in-text supersession reference "${supersedesRef}" did not match any existing fact — skipping (tenant=${tenantID})`,
    );
    return;
  }

  await insertSupersessionEdge(client, tenantID, supersedingFactContextId, targetId, "in_text");
}

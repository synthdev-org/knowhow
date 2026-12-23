// Postgres-backed `ReconciliationSource` implementation (architecture rule 3
// — domain defines `ReconciliationSource`, this adapter package provides
// `PgReconciliationSource`). indexing's THIRD public port
// (spec-reconciliation.md, decided/implemented; domain/ports.ts's own header
// comment on `ReconciliationSource`) — consumed only by `reconciliation/app`,
// never by `search/`/`accounts/` (which get `IndexQuery`/`ConflictAdmin`
// instead, deliberately separate ports per architecture rule 14).
//
// Same (pools, tenantResolver) constructor + `withTenantScopedConnection`
// resolve-then-acquire pattern every other Postgres adapter in this package
// uses (see pg-community-store.ts) — no new pattern introduced here.
//
// JUDGMENT CALL — `fanIn` (spec-reconciliation.md decision 2's pre-filter
// signal, "fan-in ... from the GraphRAG graph Layer 4 already built"): the
// `links` table's `from_type`/`to_type` columns are, as of today's one
// producer (`extractEntities`, migrations/0009's own header comment), ALWAYS
// `'entity'` on both sides — links never reference a chunk/proposition
// subject directly. Computing a real "how many graph links touch this fact's
// subject" count would therefore require walking chunk/proposition -> its
// extracted entities -> those entities' links, machinery this package does
// not expose behind any existing port (`GraphStore.traverse` starts FROM an
// entity id, not from a chunk/proposition id). Per this stage's own brief
// ("a reasonable simplification is fine ... 0 is a safe degrade"),
// `findConflictCandidates` always returns `fanIn: 0` — the pre-filter
// (`reconciliation/domain`, a later stage) still gets a real `similarity`
// signal to rank on, just not a real fan-in signal yet. A future stage that
// wants a real fan-in count needs either a new indexing/ port method built on
// top of `GraphStore.traverse`, or a schema change letting `links` reference
// chunk/proposition subjects directly — out of this stage's scope.
//
// RESOLVED (2026-08-06 final verification pass) — `narrowFactScope` now DOES
// write a `fact_conflicts` row. `domain/ports.ts`'s signature was widened
// with a `peerFactId` field precisely so this method can pair `factId` with
// the other fact of the judged pair and satisfy migrations/0012's
// `CHECK (fact_a_id < fact_b_id)` (both columns NOT NULL — a single fact id
// alone can never legally populate that row). See `domain/ports.ts`'s own
// comment on `peerFactId` for the full history: an earlier build stage
// implemented this method against a single-fact-id signature that could
// update `fact_context.scopes` but could never log the row
// `ConflictAdmin.revertResolution`'s split_scope branch needs to revert a
// resolution — silently breaking Delivery phase 5 / acceptance criterion 11
// for every split_scope write the sweep ever produced. `peerFactId` closes
// that gap.

import type { TenantResolver } from "@knowhow/tenancy";

import { validateScopeNarrowing } from "../../domain/conflict-scope-narrowing.js";
import type { FactContext, FactWithContent, Recurrence } from "../../domain/dtos.js";
import type { ReconciliationSource } from "../../domain/ports.js";
import type { PgConnection, TenantPoolMap } from "./pg-pool.js";
import { insertSupersessionEdge } from "./supersession-write.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

// -----------------------------------------------------------------------
// listFactIds — keyset-paginated enumeration of this tenant's fact_context
// ids, most-recently-asserted first (domain/ports.ts's own doc comment: "so a
// bounded per-run page naturally prioritizes fresher facts"). Distinct from
// pg-index-query.ts's `list*` inventory arm's `id ASC`-only keyset
// (index-query-filters.ts's `encodeListCursor`/`decodeListCursor`/
// `paginateRows`) — that scheme sorts on a single column (`id`) and cannot
// express "most-recently-asserted first", so this file defines its own
// two-column (`asserted_at`, `id`) keyset cursor rather than reusing that
// one-column helper for a shape it wasn't built for. Same "opaque base64,
// not a security boundary" framing as that sibling scheme, just JSON-encoding
// two fields instead of one.
// -----------------------------------------------------------------------

// Container indexing policy (docs/plans/plan-container-indexing-policy.md
// Phase 3): a fact whose chunk/proposition document is stamped
// `llm_enrichment = false` is invisible to the sweep — never listed, never a
// candidate, never returned with content — so `ConflictJudge` can never be
// shown it. `link` facts resolve to no document and stay visible (they carry
// no free text; getFactWithContent already maps them to null). The
// reconciliation/ package is not edited: the exclusion lives at this port.
const POLICY_JOINS_SQL = `
  LEFT JOIN chunks pc ON fc.subject_type = 'chunk' AND pc.id = fc.subject_id AND pc.tenant_id = fc.tenant_id
  LEFT JOIN propositions pp ON fc.subject_type = 'proposition' AND pp.id = fc.subject_id AND pp.tenant_id = fc.tenant_id
  LEFT JOIN documents pd ON pd.id = COALESCE(pc.document_id, pp.document_id) AND pd.tenant_id = fc.tenant_id
`;
const NOT_POLICY_FLAGGED_SQL = `(fc.subject_type NOT IN ('chunk', 'proposition') OR COALESCE(pd.llm_enrichment, false))`;

const LIST_FACT_IDS_SQL = `
  SELECT fc.id, fc.asserted_at
  FROM fact_context fc
  ${POLICY_JOINS_SQL}
  WHERE fc.tenant_id = $1
    AND ($2::timestamptz IS NULL OR (fc.asserted_at, fc.id) < ($2::timestamptz, $3::uuid))
    AND ${NOT_POLICY_FLAGGED_SQL}
  ORDER BY fc.asserted_at DESC, fc.id DESC
  LIMIT $4
`;

// Log-line count only (first page of a sweep), see `listFactIds`. Starts from the (small) set of
// llm_enrichment = false documents (partial index idx_documents_llm_disabled) and joins outward, so cost
// scales with flagged documents rather than the whole corpus (review pass 4 #10). Equivalent to counting
// the facts `NOT_POLICY_FLAGGED_SQL` hides.
const COUNT_POLICY_EXCLUDED_FACTS_SQL = `
  SELECT (
    (SELECT count(*) FROM documents d
       JOIN chunks c ON c.document_id = d.id AND c.tenant_id = d.tenant_id
       JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.llm_enrichment = false)
    +
    (SELECT count(*) FROM documents d
       JOIN propositions p ON p.document_id = d.id AND p.tenant_id = d.tenant_id
       JOIN fact_context fc ON fc.subject_type = 'proposition' AND fc.subject_id = p.id AND fc.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.llm_enrichment = false)
  )::int AS excluded
`;

interface FactIdsCursor {
  assertedAt: string;
  id: string;
}

function encodeFactIdsCursor(cursor: FactIdsCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64");
}

function decodeFactIdsCursor(cursor: string): FactIdsCursor {
  return JSON.parse(Buffer.from(cursor, "base64").toString("utf8")) as FactIdsCursor;
}

// `node-pg` returns `timestamptz` columns as `Date` by default; normalize to
// ISO 8601 either way — same helper pg-index-query.ts keeps privately, copied
// here rather than imported (that file exports no such helper, and reaching
// into another adapter file's unexported internals would be a deep import —
// architecture rule 14).
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

interface FactContextRow {
  scopes: string[];
  asserted_at: string | Date;
  effective_from: string | Date | null;
  effective_until: string | Date | null;
  recurrence: Recurrence | null;
  epistemic_status: FactContext["epistemicStatus"];
  trust_tier: 1 | 2 | 3;
  sensitivity: FactContext["sensitivity"];
  environment: string | null;
  region: string | null;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11) — NOT NULL DEFAULT '{}' at the DB, so
  // always a real (possibly empty) array here, never null.
  components: string[];
}

function mapFactContextRow(row: FactContextRow): FactContext {
  return {
    scopes: row.scopes,
    assertedAt: toIso(row.asserted_at),
    effectiveFrom: toIsoOrNull(row.effective_from),
    effectiveUntil: toIsoOrNull(row.effective_until),
    recurrence: row.recurrence,
    epistemicStatus: row.epistemic_status,
    trustTier: row.trust_tier,
    sensitivity: row.sensitivity,
    environment: row.environment,
    region: row.region,
    components: row.components,
  };
}

// -----------------------------------------------------------------------
// findConflictCandidates — vector-similarity lookup (spec-reconciliation.md
// decision 1: "reuse existing embeddings, no new dependency"). `target` finds
// the given fact's own embedding by joining its fact_context row to
// `embeddings` on (source_type = subject_type, source_id = subject_id) — the
// same polymorphic-join shape SEARCH_CANDIDATES_SQL (pg-index-query.ts) uses
// per source type, just generalized to whichever `subject_type` this fact
// happens to carry. A `link`-subject fact has no `embeddings` row (links are
// never an `EmbeddingSourceType` — embedding-row.ts) and a fact with no
// stored embedding at all degrades to an empty `target` CTE, which the CROSS
// JOIN below naturally turns into zero candidate rows — never an error.
// -----------------------------------------------------------------------

const FIND_CONFLICT_CANDIDATES_SQL = `
  WITH target AS (
    SELECT e.embedding
    FROM fact_context fc
    JOIN embeddings e
      ON e.tenant_id = fc.tenant_id
     AND e.source_type = fc.subject_type
     AND e.source_id = fc.subject_id
    ${POLICY_JOINS_SQL}
    WHERE fc.id = $1 AND fc.tenant_id = $2
      AND ${NOT_POLICY_FLAGGED_SQL}
  )
  SELECT fc.id AS fact_id, (1 - (e.embedding <=> target.embedding)) AS similarity
  FROM fact_context fc
  JOIN embeddings e
    ON e.tenant_id = fc.tenant_id
   AND e.source_type = fc.subject_type
   AND e.source_id = fc.subject_id
  CROSS JOIN target
  ${POLICY_JOINS_SQL}
  WHERE fc.tenant_id = $2
    AND fc.id <> $1
    AND ${NOT_POLICY_FLAGGED_SQL}
  ORDER BY e.embedding <=> target.embedding ASC
  LIMIT $3
`;

interface ConflictCandidateRow {
  fact_id: string;
  similarity: number | string;
}

// -----------------------------------------------------------------------
// getFactWithContent — joins fact_context to whichever of chunks/propositions
// actually carries its content, mirroring pg-index-query.ts's
// SELECT_CHUNK_DETAIL_SQL/SELECT_PROPOSITION_DETAIL_SQL join shape (JOIN on
// subject_type/subject_id + tenant_id) but as one query covering both arms
// via LEFT JOIN + COALESCE, since the caller only has a bare fact id (not a
// pre-known ref type the way IndexQuery.getDetail's caller does). A
// `link`-subject fact_context row (no free-text content of its own — the
// same "links carry no free-text content field" fact supersession-write.ts's
// own header comment already documents) joins to neither arm, so `content`
// comes back NULL and this adapter maps that to `null` — "not found" for
// this port's purposes, same as an absent row, never a thrown error.
// -----------------------------------------------------------------------

const GET_FACT_WITH_CONTENT_SQL = `
  SELECT fc.id, COALESCE(c.content, p.content) AS content,
         fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
         fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components
  FROM fact_context fc
  LEFT JOIN chunks c ON fc.subject_type = 'chunk' AND c.id = fc.subject_id AND c.tenant_id = fc.tenant_id
  LEFT JOIN propositions p ON fc.subject_type = 'proposition' AND p.id = fc.subject_id AND p.tenant_id = fc.tenant_id
  LEFT JOIN documents pd ON pd.id = COALESCE(c.document_id, p.document_id) AND pd.tenant_id = fc.tenant_id
  WHERE fc.id = $1 AND fc.tenant_id = $2
    AND ${NOT_POLICY_FLAGGED_SQL}
`;

interface FactWithContentRow extends FactContextRow {
  id: string;
  content: string | null;
}

// -----------------------------------------------------------------------
// recordSupersession / narrowFactScope / flagConflict — the three write
// paths (spec-reconciliation.md decision 4). Every `fact_conflicts` write
// orders the pair via `LEAST`/`GREATEST` in SQL, never assumes the caller's
// argument order already satisfies the table's `CHECK (fact_a_id <
// fact_b_id)` (migrations/0012) — the port's own callers (reconciliation/app)
// have no reason to know or care about that storage-level canonical
// ordering.
// -----------------------------------------------------------------------

// `WHERE NOT EXISTS` guard — same idempotency mechanism FLAG_CONFLICT_SQL
// below already uses, applied here too (2026-08-06 final verification
// pass): without it, a pair judged 'supersede' from BOTH directions in one
// sweep (listFactIds seeds every fact, so a two-fact pair is naturally
// discovered twice — once with each fact as the seed) — or a later sweep
// re-discovering a pair `insertSupersessionEdge`'s own `ON CONFLICT DO
// NOTHING` already treats as a no-op — would insert a SECOND active
// `fact_conflicts` row for the identical canonical pair, since this INSERT
// had no uniqueness guard of its own (only `flagConflict`'s did). That
// breaks acceptance criterion 6 ("re-running a sweep against unchanged data
// does not duplicate fact_conflicts rows") for this disposition exactly the
// way it was already prevented for 'unresolved'.
// The guard is per-disposition: an active 'unresolved' flag on the pair must not swallow the audit row of a later
// resolution, or the edge/scope change would have no row to revert (found by laws/reconciliation-safety).
const INSERT_SUPERSEDE_CONFLICT_SQL = `
  INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning)
  SELECT $1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'supersede', 'active', $4
  WHERE NOT EXISTS (
    SELECT 1 FROM fact_conflicts
    WHERE tenant_id = $1
      AND fact_a_id = LEAST($2::uuid, $3::uuid)
      AND fact_b_id = GREATEST($2::uuid, $3::uuid)
      AND status = 'active'
      AND disposition = 'supersede'
  )
`;

const SELECT_FACT_SCOPES_FOR_UPDATE_SQL = `
  SELECT scopes FROM fact_context WHERE id = $1 AND tenant_id = $2 FOR UPDATE
`;

const UPDATE_FACT_SCOPES_SQL = `
  UPDATE fact_context SET scopes = $1 WHERE id = $2 AND tenant_id = $3
`;

// previous_scopes is JSONB (migrations/0012) — the JS array is passed
// straight through as the $5 param and cast `::jsonb` in SQL, same
// convention narrowFactScope's own $1 array param already uses for
// `text[]` above (node-pg serializes a JS array appropriately for either
// cast). Same `WHERE NOT EXISTS` idempotency guard as
// INSERT_SUPERSEDE_CONFLICT_SQL above, for the identical reason (a
// two-direction discovery within one sweep, or a later re-discovery, must
// not duplicate the active row for this pair). `narrowed_fact_id` (=$2,
// migrations/0013, added in the same 2026-08-06 final verification pass)
// records WHICH of the pair this call actually narrowed — without it,
// `ConflictAdmin.revertResolution`'s split_scope branch had no reliable way
// to know which fact `previous_scopes` belonged to (see migrations/0013's
// own header comment for the concrete failure this closes).
const INSERT_SPLIT_SCOPE_CONFLICT_SQL = `
  INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning, previous_scopes, narrowed_fact_id)
  SELECT $1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'split_scope', 'active', $4, $5::jsonb, $2::uuid
  WHERE NOT EXISTS (
    SELECT 1 FROM fact_conflicts
    WHERE tenant_id = $1
      AND fact_a_id = LEAST($2::uuid, $3::uuid)
      AND fact_b_id = GREATEST($2::uuid, $3::uuid)
      AND status = 'active'
      AND disposition = 'split_scope'
  )
`;

// `WHERE NOT EXISTS` is this method's idempotency mechanism (domain/ports.ts:
// "Idempotent on (factAId, factBId) — a re-run ... does not create a
// duplicate active row") — the table has no UNIQUE constraint on the pair
// besides its own surrogate primary key (migrations/0012's own comment: "the
// schema has no UNIQUE constraint for this pair besides the primary key"),
// so this guard is the only thing preventing a duplicate active row.
//
// FIXED (2026-08-06, acceptance criterion 6 verification pass): the guard
// used to check only `status = 'active'`, so a pair an admin had already
// DISMISSED could be rediscovered by a later sweep and get a brand-new
// active row — directly violating decision 7's "a dismissed row ... won't be
// re-flagged on unchanged evidence." Widening the guard to
// `status IN ('active', 'dismissed')` makes a dismissed pair permanently
// idempotent against this disposition too, not just an active one — the
// only way to make the pair judgeable again is `ConflictAdmin.revertResolution`-
// style human action, which this disposition doesn't currently expose (an
// unresolved-disposition row only ever moves active -> dismissed, decision
// 7), so "permanently" is the correct semantics here, not a gap.
const FLAG_CONFLICT_SQL = `
  INSERT INTO fact_conflicts (tenant_id, fact_a_id, fact_b_id, disposition, status, reasoning)
  SELECT $1, LEAST($2::uuid, $3::uuid), GREATEST($2::uuid, $3::uuid), 'unresolved', 'active', $4
  WHERE NOT EXISTS (
    SELECT 1 FROM fact_conflicts
    WHERE tenant_id = $1
      AND fact_a_id = LEAST($2::uuid, $3::uuid)
      AND fact_b_id = GREATEST($2::uuid, $3::uuid)
      AND status IN ('active', 'dismissed')
  )
`;

// hasPriorConflictFlag — decision 2's "prior unresolved-conflict flag"
// pre-filter signal (domain/ports.ts's own doc comment on this method).
// Deliberately narrower than FLAG_CONFLICT_SQL's own idempotency guard
// above: this only counts an ACTIVE unresolved row (a dismissed one must
// NOT re-boost the pre-filter score decision 7 excludes it from).
const HAS_PRIOR_CONFLICT_FLAG_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM fact_conflicts
    WHERE tenant_id = $1
      AND fact_a_id = LEAST($2::uuid, $3::uuid)
      AND fact_b_id = GREATEST($2::uuid, $3::uuid)
      AND disposition = 'unresolved'
      AND status = 'active'
  ) AS has_flag
`;

// First page of a sweep only (cursor-less call = once per sweep) — counts (never content) so an
// operator can see the filter working; a failing count never blocks the sweep. The client is
// inside BEGIN, where a failed statement aborts the whole transaction, so the count runs under a
// SAVEPOINT that is rolled back on error (review pass 3 #3) and later statements keep working.
async function logExcludedByPolicy(
  client: PgConnection,
  tenantId: string,
): Promise<void> {
  await client.query("SAVEPOINT excluded_by_policy_count");
  try {
    const { rows } = await client.query<{ excluded: number }>(COUNT_POLICY_EXCLUDED_FACTS_SQL, [tenantId]);
    await client.query("RELEASE SAVEPOINT excluded_by_policy_count");
    const facts = Number(rows[0]?.excluded ?? 0);
    if (facts > 0) {
      // eslint-disable-next-line no-console
      console.log("indexing: reconciliation excludedByPolicy", { tenantId, facts });
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn("indexing: reconciliation could not count policy-excluded facts", error);
    await client.query("ROLLBACK TO SAVEPOINT excluded_by_policy_count").catch(() => undefined);
  }
}

export class PgReconciliationSource implements ReconciliationSource {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async listFactIds(req: {
    tenantId: string;
    limit: number;
    cursor?: string;
  }): Promise<{ items: string[]; nextCursor?: string }> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const after = req.cursor ? decodeFactIdsCursor(req.cursor) : null;
      const { rows } = await client.query<{ id: string; asserted_at: string | Date }>(LIST_FACT_IDS_SQL, [
        req.tenantId,
        after?.assertedAt ?? null,
        after?.id ?? null,
        req.limit + 1,
      ]);

      if (after === null) {
        await logExcludedByPolicy(client, req.tenantId);
      }

      const hasMore = rows.length > req.limit;
      const pageRows = hasMore ? rows.slice(0, req.limit) : rows;
      const result: { items: string[]; nextCursor?: string } = { items: pageRows.map((row) => row.id) };
      if (hasMore) {
        const last = pageRows[pageRows.length - 1]!;
        result.nextCursor = encodeFactIdsCursor({ assertedAt: toIso(last.asserted_at), id: last.id });
      }
      return result;
    });
  }

  async findConflictCandidates(req: {
    tenantId: string;
    factId: string;
    limit: number;
  }): Promise<Array<{ factId: string; similarity: number; fanIn: number }>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<ConflictCandidateRow>(FIND_CONFLICT_CANDIDATES_SQL, [
        req.factId,
        req.tenantId,
        req.limit,
      ]);

      // fanIn is always 0 — see this file's header "JUDGMENT CALL" comment
      // on why a real graph fan-in count isn't available through any
      // existing port yet.
      return rows.map((row) => ({ factId: row.fact_id, similarity: Number(row.similarity), fanIn: 0 }));
    });
  }

  async getFactWithContent(req: { tenantId: string; factId: string }): Promise<FactWithContent | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<FactWithContentRow>(GET_FACT_WITH_CONTENT_SQL, [req.factId, req.tenantId]);
      const row = rows[0];
      if (!row || row.content === null) {
        // Absent row, or a subject type (e.g. `link`) with no free-text
        // content to return — both indistinguishable "not found" for this
        // port's contract (never throws).
        return null;
      }

      return {
        id: row.id,
        content: row.content,
        context: mapFactContextRow(row),
      };
    });
  }

  async hasPriorConflictFlag(req: { tenantId: string; factAId: string; factBId: string }): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<{ has_flag: boolean }>(HAS_PRIOR_CONFLICT_FLAG_SQL, [
        req.tenantId,
        req.factAId,
        req.factBId,
      ]);
      return rows[0]?.has_flag ?? false;
    });
  }

  async recordSupersession(req: {
    tenantId: string;
    supersedingId: string;
    supersededId: string;
    reasoning: string;
  }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      await insertSupersessionEdge(client, req.tenantId, req.supersedingId, req.supersededId, "reconciliation");
      await client.query(INSERT_SUPERSEDE_CONFLICT_SQL, [
        req.tenantId,
        req.supersedingId,
        req.supersededId,
        req.reasoning,
      ]);
    });
  }

  async narrowFactScope(req: {
    tenantId: string;
    factId: string;
    peerFactId: string;
    newScopes: string[];
    reasoning: string;
  }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<{ scopes: string[] }>(SELECT_FACT_SCOPES_FOR_UPDATE_SQL, [
        req.factId,
        req.tenantId,
      ]);
      const current = rows[0];
      if (!current) {
        throw new Error(`cannot narrow scope: fact "${req.factId}" not found for tenant "${req.tenantId}"`);
      }

      const validation = validateScopeNarrowing(current.scopes, req.newScopes);
      if (!validation.ok) {
        throw new Error(`cannot narrow scope for fact "${req.factId}": ${validation.reason}`);
      }

      await client.query(UPDATE_FACT_SCOPES_SQL, [req.newScopes, req.factId, req.tenantId]);
      // Log the resolution so ConflictAdmin.revertResolution has a row to
      // act on (decision 7) — previous_scopes is the pre-narrowing snapshot
      // just read above, not req.newScopes.
      await client.query(INSERT_SPLIT_SCOPE_CONFLICT_SQL, [
        req.tenantId,
        req.factId,
        req.peerFactId,
        req.reasoning,
        JSON.stringify(current.scopes),
      ]);
    });
  }

  async flagConflict(req: {
    tenantId: string;
    factAId: string;
    factBId: string;
    reasoning: string;
  }): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      await client.query(FLAG_CONFLICT_SQL, [req.tenantId, req.factAId, req.factBId, req.reasoning]);
    });
  }
}

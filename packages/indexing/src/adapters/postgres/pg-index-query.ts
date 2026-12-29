// Postgres-backed `IndexQuery` implementation (architecture rule 3 — domain
// defines `IndexQuery`, this adapter package provides `PgIndexQuery`).
// indexing's SECOND public port (freeze #4, docs/plans/plan-phase-4.md) — a
// distinct connection/txn path from `PgDocumentStore`/`PgVectorStore` above,
// but reusing the SAME resolve-then-acquire helper (`tenant-scoped.ts`)
// rather than a second copy, per this phase's brief.
//
// Scope AS OF Phase 6's inventory-arm implementation (plan-phase-6.md "1.
// IndexQuery inventory arm"; before that, plan-phase-5.md "Search-side arm
// unlocked — P3"; originally scoped in plan-phase-4.md, seam issue 1):
// `documents`/`chunks`/`embeddings`/`fact_context` (Phase 2), additively
// `propositions`/`fact_supersessions` (Layer 2), `summaries` (Layer 3), and
// `entities`/`links`/`communities` (Layer 4) all have real backing data —
// `resolveEntity`/`neighbors`/`relatedEntitiesFor` query them directly
// (`neighbors`' depth > 1 arm delegates to the injected `GraphStore`/AGE
// adapter instead — see that method's own comment), and the five `list*`
// inventory-arm methods (this stage) enumerate them directly — see the block
// comment above `LIST_DOCUMENTS_SQL` for their own filter rationale. Nothing
// in this file's scope remains typed-empty/deferred-error.
//
// Lexical fusion (docs/plans/plan-workstream-3.md; was "JUDGMENT CALL — no
// FTS/RRF this phase", superseded): spec-search.md's `IndexQuery` contract
// accepts `queryText` "for the lexical arm, IF indexing fuses one" and
// requires only that `baseScore` be monotone. Migration 0019 gave
// `chunks`/`propositions` a generated, GIN-indexed `fts` column (english
// config; chunk text = content + Layer-1 summary/questions), and this
// adapter now has a SECOND, flag-gated arm: with `options.hybridRetrieval`
// (INDEXING_HYBRID_RETRIEVAL, default OFF) `searchCandidates` runs the dense
// query unchanged, then `LEXICAL_CANDIDATES_SQL` (`websearch_to_tsquery`,
// `ts_rank_cd`) sequentially on the same tenant-scoped connection, and fuses
// the two ranked lists with reciprocal-rank fusion (domain/
// reciprocal-rank-fusion.ts). Both arms compose the SAME sensitivity /
// supersession / temporal-window / conflict-join SQL fragments, so the
// lexical arm cannot surface a row the dense arm hides. A lexical-arm error
// degrades to the dense list (architecture rule 12) and is reported via
// `options.onLexicalArmOutcome`; a dense error propagates as before. Under
// fusion `baseScore` is an opaque normalized rank-fusion value in (0, 1],
// NOT a cosine similarity (still monotone — the contract). Flag off ⇒ the
// dense-only path, `baseScore = 1 - cosine_distance` via pgvector's `<=>`,
// exactly as before; `queryText` is then unused (documented no-op). The
// `summary`/`community` arms have no lexical column and stay dense-only
// (they keep working inside the fused list, with no lexical rank).
//
// `conflictFlag` — REAL `fact_conflicts` join (spec-reconciliation.md
// decision 6; spec-search.md's `IndexQuery` contract comment: "conflictFlag —
// populated from a fact_conflicts row joined by indexing/'s adapter"), wired
// as this build's own "Wire conflictFlag through search/ and mcp-server/"
// stage. Implemented as a `LEFT JOIN LATERAL ... LIMIT 1` against
// `fact_conflicts` (status = 'active' AND disposition = 'unresolved'), keyed
// off the row's own `fact_context.id` (`fc.id`) matching either
// `fact_a_id`/`fact_b_id` — LATERAL + `LIMIT 1` (ordered by `detected_at
// DESC`, i.e. most-recently-detected) rather than a plain LEFT JOIN, because
// one fact can legally have MULTIPLE distinct active-unresolved conflict
// partners (one `fact_conflicts` row per unordered pair — the table's own
// `CHECK (fact_a_id < fact_b_id)` — but nothing caps how many pairs a single
// fact participates in), while `ConflictFlag.conflictsWith` is singular by
// contract; a plain join would silently fan out `CandidateHit`s. A second
// `LEFT JOIN fact_context` resolves the OTHER side's `subject_type`/
// `subject_id` (`chunk` or `proposition` — never `link`, since `link`-subject
// facts are never surfaced as top-level search/detail refs) so the flag can
// render `conflictsWith: { type, id }` without indexing/'s adapter guessing.
// The `summary`/`community` arms have no `fact_context` join at all (Layer
// 3's "scope/temporal/epistemic are meaningless over a mixed cluster"
// reasoning applies equally to conflicts — a summary aggregates many facts,
// so "this summary conflicts with fact X" has no single well-defined
// referent) — `conflictFlag` is bound to `NULL` there, same convention as
// their other fact-context columns. A `document` ref is never a member of
// `conflictFlag.conflictsWith`'s own `'proposition' | 'chunk'` type union
// (spec-reconciliation.md decision 6; `DocumentDetail` has no `fact_context`
// of its own either — see this file's next "JUDGMENT CALL" below), so
// `getDetail`'s `document` arm keeps `conflictFlag: null` unconditionally.
//
// RESOLVED (2026-08-06 final verification pass, spec-reconciliation.md
// delivery) — supersession EXCLUSION now has a real code path. This was
// documented for a long time as an out-of-scope gap ("Layer 2's exit
// criteria are 'in-text supersession resolved', not 'the ranking/retrieval
// path consumes it yet'"), a deferral that was fine while `fact_supersessions`
// had only one, low-volume writer (in-text resolution). It stopped being fine
// the moment `reconciliation/`'s sweep became a second, automated writer:
// spec-reconciliation.md's own acceptance criterion 3 ("the superseded fact
// is subsequently excluded from default search results per the existing
// supersession hard filter") and criterion 10 (an admin's revert makes a
// previously-superseded fact "retrievable again") both assert this filter is
// real — and `spec-search.md`'s own Non-goals section already claimed
// "`search/` only *honors* `fact_supersessions` via `IndexQuery`'s hard
// filters" as an already-true fact. Both specs were describing a filter that,
// until this pass, only existed in a request DTO field nobody read. Applied
// exactly as this comment's own prior text proposed: a `NOT EXISTS`
// anti-join against `fact_supersessions` (superseded_id = the candidate's own
// fact_context id), gated on `includeSuperseded` — `searchCandidates`' chunk/
// proposition arms apply it in SQL (an excluded row never leaves the
// database); `getDetail`'s chunk/proposition arms compute an `is_superseded`
// boolean column instead and gate it into the SAME `passesHardFilters` JS
// check its sensitivity/temporal predicates already go through (this file's
// established "hard filters computed HERE, applied identically at both
// granularities" convention, restated a few paragraphs below). The `summary`
// arm/ref type is untouched — a summary has no `fact_context` row of its own
// to be a `fact_supersessions` endpoint (same reasoning `conflictFlag`
// already applies to it above).
//
// JUDGMENT CALL — a `document` ref carries no `factContext` of its own:
// `fact_context.subject_type` is `'proposition' | 'link' | 'chunk'` only
// (spec-indexing.md's schema) and `DocumentDetail` has no `factContext`
// field (spec-search.md's DTO). So the only hard filter meaningful at the
// `document` ref type is tenant isolation plus the max-chunk sensitivity gate
// (`documentSensitivityGateSql`, added 2026-10-16) — no temporal check.
//
// Hard filters + base relevance are computed HERE, inside indexing, and
// NOWHERE in search/ (the scoring-split boundary). `searchCandidates`
// filters in SQL, pre-LIMIT — the LIMIT must apply to the truly-eligible
// set, not to a pre-filter candidate pool (filtering after LIMIT would
// silently under-fill search/'s overfetch budget). `getDetail` is a single-
// ref lookup with no LIMIT to protect, so it fetches by id (tenant-scoped)
// and applies the SAME filter semantics in JS via `index-query-filters.ts`,
// immediately after the fetch — both paths implement identical semantics,
// just at different granularities.
//
// Every tenant-scoped query below ALSO carries an explicit `tenant_id = $N`
// predicate, in addition to RLS — the same defense-in-depth convention
// `PgDocumentStore`'s queries already use in this same package (e.g.
// `SELECT_STORED_DOCUMENT_SQL`), since the connection role used against the
// local compose Postgres is a superuser (RLS-exempt) and the explicit
// predicate is what actually protects tenant isolation in that environment;
// production's non-superuser role gets both layers.

import type { TenantResolver } from "@knowhow/tenancy";

import type {
  CandidateHit,
  ChunkDetail,
  CommunitySummary,
  ConflictFlag,
  DocumentDetail,
  DocumentSummary,
  EmbeddableSourceType,
  EntitySummary,
  FactContext,
  GetAggregateDetailRequest,
  GetDetailRequest,
  LinkSummary,
  ListReq,
  NeighborsRequest,
  Page,
  PropositionDetail,
  Recurrence,
  RelatedEdge,
  RelatedEntitiesForRequest,
  RelatedEntitiesForResult,
  ResolveEntityRequest,
  ResolvedEntity,
  SearchCandidatesRequest,
  Sensitivity,
  SummaryArtifactSummary,
  SummaryDetail,
} from "../../domain/dtos.js";
import {
  decodeListCursor,
  filterEntitiesBySensitivity,
  isSensitivityWithinAccess,
  isWithinTemporalWindow,
  monthDayOrdinal,
  paginateRows,
  readSummary,
  selectSupportedSourceTypes,
  sensitivityRank,
} from "../../domain/index-query-filters.js";
import { parseIterativeScan, resolveEfSearch, type IterativeScanMode } from "../../domain/ann-settings.js";
import type { GraphStore, IndexQuery } from "../../domain/ports.js";
import { FALLBACK_SENSITIVITY } from "../../domain/raptor-sensitivity.js";
import { gatherHybridCandidates, guardLexicalQueryText } from "../../domain/reciprocal-rank-fusion.js";
import type { LexicalOutcome } from "../../domain/reciprocal-rank-fusion.js";
import { groupRelatedEntitiesForResult, mapGraphNodeToRelatedEdge } from "../../domain/related-mapping.js";
import { pgVectorLiteral } from "./embedding-row.js";
import { SOURCE_FILTER_SQL, VIEWER_FILTER_SQL, viewerFilterSql, viewerGroupsParam } from "./viewer-filter.js";
import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

/**
 * `chunk` (Phase 2), `proposition` (Layer 2), `summary` (Layer 3), and,
 * additively, `community` (Layer 4, this stage) have backing data. Widening
 * this constant is deliberate independent of whether `search/`'s own v1
 * config currently requests `'community'` (`plan-phase-5.md` "Layer 3 —
 * RAPTOR summaries": "the port should be able to serve what exists,
 * independent of whether search/ currently requests it" — the same
 * reasoning applies to Layer 4's `communities` table) — `search/`'s
 * `DEFAULT_SEARCH_SOURCE_TYPES` deliberately stays `['chunk', 'proposition']`
 * (communities as top-level `Search` candidates remain Post-v1 —
 * plan-phase-5.md "Search-side arm unlocked — P3"), so this widening is
 * exercised only by a caller that explicitly asks for `'community'` (this
 * stage's own integration suite), not by `search/`'s default request. NOTE
 * (community-detection stage, Layer 4c): this is the ONLY edit this stage
 * made to this file — a single-line constant widening, deliberately isolated
 * per this stage's brief since pg-index-query.ts's `resolveEntity`/
 * `neighbors`/`relatedEntitiesFor` bodies are a sibling agent's exclusive
 * work in the same parallel build stage.
 */
const SUPPORTED_SOURCE_TYPES: readonly EmbeddableSourceType[] = ["chunk", "proposition", "summary", "community"];

// A single UNION ALL of three arms, each independently gated by
// `$7 = ANY(sourceTypes)` — simpler than dynamically assembling SQL per
// requested combination, at the cost of always scanning every arm (each is
// tenant+source_type-indexed, so this is cheap at MVP scale; Layer 4 may
// revisit if this becomes a real cost). `ref_type`/`ref_id` replace the old
// chunk-only `chunk_id` column so one row shape serves every arm.
//
// The `summary` arm (Layer 3, this stage) differs from the other two: a
// summary carries NO `fact_context` row of its own (it aggregates many
// facts — spec-indexing.md "Retrieval interplay": "scope/temporal/epistemic
// are meaningless over a mixed cluster and are deliberately not
// aggregated"), so there is no `fact_context` JOIN for it — every
// fact-context column is bound to `NULL` in this arm, and the ONLY hard
// filter applied is sensitivity, read straight from
// `summaries.metadata->>'sensitivity'` (the max-member-sensitivity
// `BuildRaptorTree` recorded — app/build-raptor-tree.ts). The temporal-
// window predicate is a no-op for this arm (summaries carry no
// effective_from/until to filter on) — always true.
// `conflict.other_fact_id`/`conflict.detected_at` come from the LATERAL
// subquery (capped to at most one row — see this file's header "conflictFlag"
// comment); `conflict_fc` resolves that other fact's own subject_type/
// subject_id so the outer SELECT can render `conflictsWith: { type, id }`.
const CONFLICT_LATERAL_JOIN = `
    LEFT JOIN LATERAL (
      SELECT
        CASE WHEN fcf.fact_a_id = fc.id THEN fcf.fact_b_id ELSE fcf.fact_a_id END AS other_fact_id,
        fcf.detected_at
      FROM fact_conflicts fcf
      WHERE fcf.tenant_id = fc.tenant_id
        AND fcf.status = 'active' AND fcf.disposition = 'unresolved'
        AND (fcf.fact_a_id = fc.id OR fcf.fact_b_id = fc.id)
      ORDER BY fcf.detected_at DESC
      LIMIT 1
    ) conflict ON TRUE
    LEFT JOIN fact_context conflict_fc
      ON conflict_fc.id = conflict.other_fact_id AND conflict_fc.tenant_id = fc.tenant_id
`;

// Container-policy stamp lookup (plan-container-indexing-policy.md Phase 5):
// one batched statement per result page, run AFTER the candidate LIMIT so it
// costs at most `limit` ids, never a per-row subplan inside the pre-LIMIT scan.
// FAIL CLOSED by construction: a missing source document (LEFT JOIN miss) is
// `false`; a summary is `true` only if it has >= 1 member chunk AND every
// member chunk resolves to a document with `llm_enrichment = true` (the most
// restrictive stamp of its members, same rule as sensitivity -- `chunk_ids`
// is the union of all descendant chunks at every RAPTOR level). A (type, id)
// absent from the result set is also treated as `false` by `stampFor`.
// $1 = tenant, $2 = chunk ids, $3 = proposition ids, $4 = summary ids.
const SELECT_LLM_STAMPS_SQL = `
  SELECT 'chunk'::text AS ref_type, c.id AS ref_id, COALESCE(d.llm_enrichment, false) AS llm_enrichment
  FROM chunks c
  LEFT JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
  WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[])
  UNION ALL
  SELECT 'proposition'::text, p.id, COALESCE(d.llm_enrichment, false)
  FROM propositions p
  LEFT JOIN documents d ON d.id = p.document_id AND d.tenant_id = p.tenant_id
  WHERE p.tenant_id = $1 AND p.id = ANY($3::uuid[])
  UNION ALL
  SELECT 'summary'::text, s.id,
    (cardinality(s.chunk_ids) > 0 AND NOT EXISTS (
      SELECT 1
      FROM unnest(s.chunk_ids) AS m(chunk_id)
      LEFT JOIN chunks mc ON mc.id = m.chunk_id AND mc.tenant_id = s.tenant_id
      LEFT JOIN documents md ON md.id = mc.document_id AND md.tenant_id = s.tenant_id
      WHERE md.id IS NULL OR md.llm_enrichment IS NOT TRUE
    ))
  FROM summaries s
  WHERE s.tenant_id = $1 AND s.id = ANY($4::uuid[])
`;

interface LlmStampRow {
  ref_type: string;
  ref_id: string;
  llm_enrichment: boolean;
}

/** Stamps for the given refs, keyed `type:id`. Document refs are not looked up
 * here (they read `documents.llm_enrichment` directly). */
async function loadLlmStamps(
  client: PgPoolClient,
  tenantId: string,
  refs: ReadonlyArray<{ type: string; id: string }>,
): Promise<Map<string, boolean>> {
  const idsOf = (type: string): string[] => [...new Set(refs.filter((ref) => ref.type === type).map((ref) => ref.id))];
  const chunks = idsOf("chunk");
  const propositions = idsOf("proposition");
  const summaries = idsOf("summary");
  const stamps = new Map<string, boolean>();
  if (chunks.length + propositions.length + summaries.length === 0) {
    return stamps;
  }
  const { rows } = await client.query<LlmStampRow>(SELECT_LLM_STAMPS_SQL, [tenantId, chunks, propositions, summaries]);
  for (const row of rows) {
    stamps.set(`${row.ref_type}:${row.ref_id}`, row.llm_enrichment === true);
  }
  return stamps;
}

/** Single-ref convenience over `loadLlmStamps` (detail reads). */
async function loadLlmStamp(client: PgPoolClient, tenantId: string, ref: { type: string; id: string }): Promise<boolean> {
  return stampFor(await loadLlmStamps(client, tenantId, [ref]), ref);
}

/** Unresolved (absent) => `false`: privacy fails closed. */
function stampFor(stamps: Map<string, boolean>, ref: { type: string; id: string }): boolean {
  return stamps.get(`${ref.type}:${ref.id}`) ?? false;
}

// A7 (leap-day-safe, no make_date; docs/plans/plan-context-intelligence.md):
// SQL twin of index-query-filters.ts's isWithinRecurringWindow +
// isWithinTemporalWindow's flag-gated recurrence delegation. Ordinal =
// month*100+day, computed in UTC (`AT TIME ZONE 'UTC'`) to match the JS
// side's getUTCMonth()/getUTCDate() exactly — both sides read month/day OFF
// an already-valid stored timestamp, never construct one from parts (the
// `make_date` hazard this exists to avoid: `make_date(<non-leap year>, 2,
// 29)` raises, which would abort every candidate query in the tenant — a
// document-triggered search DoS from one bad Feb-29 anchor).
function monthDayOrdinalSql(expr: string): string {
  return `(EXTRACT(MONTH FROM (${expr} AT TIME ZONE 'UTC'))::int * 100 + EXTRACT(DAY FROM (${expr} AT TIME ZONE 'UTC'))::int)`;
}

/**
 * Builds the temporal hard-filter predicate — `includeExpiredExpr` is either
 * a bound param placeholder (`searchCandidates`) or the SQL literal `FALSE`
 * (the inventory arm's `ListReq` carries no `includeExpired` field, per this
 * file's own established "just filter by asOf as given" convention).
 * `recurringEnabledExpr` is always a bound param — A9's kill switch, threaded
 * to this adapter's CONSTRUCTOR (never read from env in this file itself,
 * architecture rule 13: config is resolved once at the composition root).
 * Off ⇒ every row falls back to the plain fixed-window branch below,
 * reproducing pre-D1 behavior exactly, even for rows that DO carry
 * `recurrence = 'annual'` (matches `isWithinTemporalWindow`'s own "caller
 * decides whether to pass recurrence or null" contract).
 *
 * `asOfOrdExpr` — a bound param placeholder for `asOf`'s month-day ordinal,
 * PRECOMPUTED IN JS (`index-query-filters.ts`'s `monthDayOrdinal`, the exact
 * same function `isWithinRecurringWindow` uses) and passed in by the caller,
 * rather than re-derived here via `monthDayOrdinalSql` on every scanned row.
 * Unlike `fc.effective_from`/`fc.effective_until` (genuinely per-row, still
 * computed in SQL below), `asOf` is constant for the whole query — computing
 * its ordinal once in JS and binding it as a plain integer avoids asking
 * Postgres to repeat the same `EXTRACT`+timezone-conversion pair on every
 * row of a pre-LIMIT candidate scan.
 *
 * `includePastExpiredExpr` (Decision D3, 2026-08-09,
 * docs/plans/plan-context-intelligence.md; Assumption A8.1) — same
 * either-bound-param-or-literal-FALSE convention as `includeExpiredExpr`
 * (the inventory arm never widens this way either). SQL twin of
 * `index-query-filters.ts`'s `isWithinTemporalWindow`'s own
 * `includePastExpired` branch: admits a row whose window has already ended
 * relative to `asOf` (or, for a recurring row, out-of-season either
 * direction — recurring has no future/past direction) but NEVER a row that
 * isn't yet effective (`fc.effective_from > asOf` on a NON-recurring row).
 * OR'd onto the existing predicate exactly like `includeExpiredExpr` is —
 * safe, because a row already admitted by an earlier branch (in-window,
 * `include_expired`) is unaffected by this one ever being reachable too.
 */
function temporalWindowPredicateSql(
  includeExpiredExpr: string,
  asOfExpr: string,
  asOfOrdExpr: string,
  recurringEnabledExpr: string,
  includePastExpiredExpr: string,
): string {
  const fromOrd = monthDayOrdinalSql("fc.effective_from");
  const untilOrd = monthDayOrdinalSql("fc.effective_until");
  const asOfOrd = asOfOrdExpr;
  // `IS NOT DISTINCT FROM` (NULL-safe equality), NOT `=` — `fc.recurrence`
  // is NULL for every non-recurring row, and plain `=` against NULL yields
  // SQL NULL (not FALSE), which three-valued logic then propagates through
  // every OR/AND/NOT below, turning the WHOLE predicate NULL for a
  // non-recurring row — and a WHERE clause treats NULL exactly like FALSE,
  // silently excluding every ordinary row. Caught by this file's own
  // integration suite (every existing hard-filter test failed until this
  // was NULL-safe).
  const isRecurringActive = `(${recurringEnabledExpr}::boolean AND fc.recurrence IS NOT DISTINCT FROM 'annual')`;
  // "Not yet effective" — the ONE case includePastExpired must never admit,
  // mirroring isWithinTemporalWindow's `notYetEffective` JS branch exactly
  // (a recurring row is never "not yet effective": out-of-season is
  // symmetric, no future/past direction).
  const notYetEffective = `(NOT ${isRecurringActive} AND fc.effective_from IS NOT NULL AND fc.effective_from > ${asOfExpr}::timestamptz)`;

  return `(
    ${includeExpiredExpr}
    OR (
      ${isRecurringActive} AND (
        (${fromOrd} <= ${untilOrd} AND ${asOfOrd} BETWEEN ${fromOrd} AND ${untilOrd})
        OR (${fromOrd} > ${untilOrd} AND (${asOfOrd} >= ${fromOrd} OR ${asOfOrd} <= ${untilOrd}))
      )
    )
    OR (
      NOT ${isRecurringActive} AND (
        (fc.effective_from IS NULL OR fc.effective_from <= ${asOfExpr}::timestamptz)
        AND (fc.effective_until IS NULL OR fc.effective_until >= ${asOfExpr}::timestamptz)
      )
    )
    OR (${includePastExpiredExpr}::boolean AND NOT ${notYetEffective})
  )`;
}

// searchCandidates' temporal predicate: $3 = includeExpired, $4 = asOf,
// $9 = recurringWindowsEnabled (A9, this adapter's own constructor field),
// $10 = includePastExpired (Decision D3, Assumption A8.1), $11 = asOf's
// JS-precomputed month-day ordinal (appended last so it never renumbers the
// params every other query/predicate in this file already relies on).
const SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL = temporalWindowPredicateSql("$3", "$4", "$11", "$9", "$10");

// Hard-filter + projection fragments SHARED by the dense (SEARCH_CANDIDATES_SQL)
// and lexical (LEXICAL_CANDIDATES_SQL) chunk/proposition arms
// (docs/plans/plan-workstream-3.md Phase 5: "a copy is how a lexical arm
// silently leaks a row the dense arm hides"). Each is written against the
// arm's own `fc` alias and the SAME bound-param numbering both queries use
// ($2 = accessLevel rank, $8 = includeSuperseded; the temporal window and
// conflict join are the constants above). Editing one edits both arms.
const SENSITIVITY_FILTER_SQL = `(
        CASE fc.sensitivity
          WHEN 'public' THEN 0 WHEN 'internal' THEN 1
          WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
        END
      ) <= $2`;

// plan-rag-gaps-2026-12.md Phase 2 (INV-S5): opt-in strict scope mode, a PRE-LIMIT hard filter on every chunk/proposition
// arm (dense, ANN-ordered, lexical; multi-query arms are separate `searchCandidates` calls and carry it too). $12 is the
// caller's tag set as a bound `text[]`, or NULL when not strict (then the predicate is vacuously true, so default requests
// return exactly what they did). SQL twin of `qualifiesForStrictScope`: untagged qualifies; a hit with any `note:` tag
// qualifies only via a caller-held non-reserved `note:` tag; otherwise `global` or a caller-held `project:`/`group:` tag.
// The `summary` arm has no fact_context and no scope tags (it aggregates chunks of any scope), so strict mode EXCLUDES summaries.
const STRICT_SCOPE_FILTER_SQL = `($12::text[] IS NULL OR cardinality(COALESCE(fc.scopes, '{}'::text[])) = 0 OR (
        CASE WHEN EXISTS (SELECT 1 FROM unnest(fc.scopes) AS t(tag) WHERE starts_with(t.tag, 'note:'))
          THEN EXISTS (
            SELECT 1 FROM unnest(fc.scopes) AS t(tag)
            WHERE starts_with(t.tag, 'note:') AND t.tag <> 'note:_' AND t.tag = ANY($12::text[])
          )
          ELSE ('global' = ANY(fc.scopes) OR EXISTS (
            SELECT 1 FROM unnest(fc.scopes) AS t(tag)
            WHERE (starts_with(t.tag, 'project:') OR starts_with(t.tag, 'group:')) AND t.tag = ANY($12::text[])
          ))
        END
      ))`;

const SUPERSESSION_FILTER_SQL = `($8 OR NOT EXISTS (
        SELECT 1 FROM fact_supersessions fs WHERE fs.tenant_id = fc.tenant_id AND fs.superseded_id = fc.id
      ))`;

const FACT_CONTEXT_AND_CONFLICT_COLUMNS_SQL = `fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
      fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components,
      conflict_fc.subject_type AS conflict_subject_type,
      conflict_fc.subject_id AS conflict_subject_id,
      conflict.detected_at AS conflict_detected_at`;

// A summary's sensitivity (docs/plans/plan-workstream-4.md A4): a MISSING
// `metadata.sensitivity` key resolves to FALLBACK_SENSITIVITY (most
// restrictive, what the RAPTOR store would have written); an unknown or
// empty-string value reaches the rank CASE, yields NULL and is hidden. Shared
// by the search arm and `getAggregateDetail`. (`LIST_SUMMARIES_SQL`/
// `LIST_COMMUNITIES_SQL` stay on `internal`: wiki-only readers, a tracked
// doc debt, spec-multi-altitude-retrieval.md.)
const SUMMARY_SENSITIVITY_EXPR_SQL = `COALESCE(s.metadata->>'sensitivity', '${FALLBACK_SENSITIVITY}')`;

// The three dense arms, shared verbatim by both statement shapes below.
const DENSE_CHUNK_ARM_SQL = `    SELECT
      'chunk'::text AS ref_type,
      c.id AS ref_id,
      c.content,
      c.metadata,
      (1 - (e.embedding <=> $1::vector)) AS base_score,
      ${FACT_CONTEXT_AND_CONFLICT_COLUMNS_SQL}
    FROM embeddings e
    JOIN chunks c ON c.id = e.source_id AND c.tenant_id = e.tenant_id
    JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
    JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = e.tenant_id
    ${CONFLICT_LATERAL_JOIN}
    WHERE e.tenant_id = $6
      AND e.source_type = 'chunk'
      AND 'chunk' = ANY($7::text[])
      AND ${SENSITIVITY_FILTER_SQL}
      AND ${SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL}
      AND ${SUPERSESSION_FILTER_SQL}
      AND ${STRICT_SCOPE_FILTER_SQL}
      AND ${VIEWER_FILTER_SQL}
      AND ${SOURCE_FILTER_SQL}`;

const DENSE_PROPOSITION_ARM_SQL = `    SELECT
      'proposition'::text AS ref_type,
      p.id AS ref_id,
      p.content,
      NULL::jsonb AS metadata,
      (1 - (e.embedding <=> $1::vector)) AS base_score,
      ${FACT_CONTEXT_AND_CONFLICT_COLUMNS_SQL}
    FROM embeddings e
    JOIN propositions p ON p.id = e.source_id AND p.tenant_id = e.tenant_id
    JOIN documents d ON d.id = p.document_id AND d.tenant_id = p.tenant_id
    JOIN fact_context fc ON fc.subject_type = 'proposition' AND fc.subject_id = p.id AND fc.tenant_id = e.tenant_id
    ${CONFLICT_LATERAL_JOIN}
    WHERE e.tenant_id = $6
      AND e.source_type = 'proposition'
      AND 'proposition' = ANY($7::text[])
      AND ${SENSITIVITY_FILTER_SQL}
      AND ${SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL}
      AND ${SUPERSESSION_FILTER_SQL}
      AND ${STRICT_SCOPE_FILTER_SQL}
      AND ${VIEWER_FILTER_SQL}
      AND ${SOURCE_FILTER_SQL}`;

const DENSE_SUMMARY_ARM_SQL = `    SELECT
      'summary'::text AS ref_type,
      s.id AS ref_id,
      s.content,
      NULL::jsonb AS metadata,
      (1 - (e.embedding <=> $1::vector)) AS base_score,
      NULL::text[] AS scopes,
      NULL::timestamptz AS asserted_at,
      NULL::timestamptz AS effective_from,
      NULL::timestamptz AS effective_until,
      NULL::text AS recurrence,
      NULL::text AS epistemic_status,
      NULL::smallint AS trust_tier,
      ${SUMMARY_SENSITIVITY_EXPR_SQL} AS sensitivity,
      NULL::text AS environment,
      NULL::text AS region,
      NULL::text[] AS components,
      -- No fact_context of its own (a summary aggregates many facts) -- see
      -- this file's header "conflictFlag" comment -- so no conflict to join.
      NULL::text AS conflict_subject_type,
      NULL::uuid AS conflict_subject_id,
      NULL::timestamptz AS conflict_detected_at
    FROM embeddings e
    JOIN summaries s ON s.id = e.source_id AND s.tenant_id = e.tenant_id
    -- No viewer predicate by design (spec-shared-memory.md finding 10, option (a)): a summary is built only from
    -- org documents (pg-raptor-store excludes private ones), so it carries no private content to gate.
    WHERE e.tenant_id = $6
      AND e.source_type = 'summary'
      AND 'summary' = ANY($7::text[])
      -- Strict scope (INV-S5): a summary carries no scope tags and aggregates chunks of any scope, so strict mode excludes it.
      AND $12::text[] IS NULL
      -- A source allowlist ($15, internal) excludes summaries: they carry no document source.
      AND $15::text[] IS NULL
      AND (
        CASE ${SUMMARY_SENSITIVITY_EXPR_SQL}
          WHEN 'public' THEN 0 WHEN 'internal' THEN 1
          WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
        END
      ) <= $2`;

function denseCandidatesSql(wrapArm: (armSql: string) => string): string {
  const arms = [DENSE_CHUNK_ARM_SQL, DENSE_PROPOSITION_ARM_SQL, DENSE_SUMMARY_ARM_SQL]
    .map(wrapArm)
    .join("\n\n    UNION ALL\n\n");
  return `
  SELECT ref_type, ref_id, content, metadata, base_score,
         scopes, asserted_at, effective_from, effective_until, recurrence,
         epistemic_status, trust_tier, sensitivity, environment, region, components,
         conflict_subject_type, conflict_subject_id, conflict_detected_at
  FROM (
${arms}
  ) candidates
  ORDER BY base_score DESC, ref_type ASC, ref_id ASC
  LIMIT $5
`;
}

// Exported (file only, not the package barrel — plan-workstream-5.md A4) for
// the plan-shape regression test. Today's statement, byte-for-byte: with the
// HNSW knobs unset this is what runs.
export const SEARCH_CANDIDATES_SQL = denseCandidatesSql((arm) => arm);

// ANN-ordered shape (plan-workstream-5.md Phase 3), used only when
// INDEXING_HNSW_EF_SEARCH / INDEXING_HNSW_ITERATIVE_SCAN is set. Each arm is
// the SAME join + filter text as above, additionally ordered by the bare
// distance operator on `e.embedding` and capped at `LIMIT $5` INSIDE the arm,
// so the planner can drive each arm from `idx_embeddings_hnsw` (a nested loop
// off the ordered index scan) instead of sorting the whole tenant. Every
// hard filter still sits in the arm's WHERE/JOINs: a row failing one is
// never returned, it only makes the scan fetch more (iterative scan) or the
// arm come back short (ef_search only). Top-$5 of each arm's distance order
// contains the global top-$5 by `base_score`, so the unchanged outer
// ORDER BY/LIMIT is exact over the candidates the index surfaces. The arm
// ORDER BY deliberately has NO secondary key: `ref_id` lives on a joined
// table, and any non-`e` sort key makes the planner sort the whole tenant
// instead of walking the index (measured, 63k rows: seq scan + sort 38 ms vs
// index scan 6 ms). Under `hnsw.iterative_scan = relaxed_order` pgvector may
// emit rows slightly out of distance order, so the in-arm LIMIT can drop a
// marginally closer late row; inherent to relaxed_order (use strict_order for
// exactness) and the outer sort restores final order. Cost: rows at exactly equal distance straddling the
// per-arm cut may differ run to run; the final order stays deterministic.
export const SEARCH_CANDIDATES_ANN_SQL = denseCandidatesSql(
  (arm) => `    (
${arm}
      ORDER BY e.embedding <=> $1::vector ASC
      LIMIT $5
    )`,
);

// Lexical arm (docs/plans/plan-workstream-3.md Phase 5; A1/A5/A6): chunk +
// proposition only (summary/community have no `fts` column — out of scope).
// Reuses the dense query's EXACT param numbering so every shared fragment
// above binds unchanged: $1 is the raw query TEXT here (a bound parameter to
// `websearch_to_tsquery` — never concatenated; the parser accepts arbitrary
// text without raising) instead of the dense arm's vector literal. `english`
// is the Phase 2-decided config and must match migration 0019's generated
// column expression. A stopword-only/empty tsquery matches nothing, so the
// arm simply returns zero rows. Ordered by `ts_rank_cd` desc with a
// `(ref_type, ref_id)` tiebreak so the ranked list handed to fusion is
// deterministic; the sensitivity/supersession/temporal filters apply
// pre-LIMIT, same as the dense arms.
export const LEXICAL_CANDIDATES_SQL = `
  SELECT ref_type, ref_id, content, metadata, base_score,
         scopes, asserted_at, effective_from, effective_until, recurrence,
         epistemic_status, trust_tier, sensitivity, environment, region, components,
         conflict_subject_type, conflict_subject_id, conflict_detected_at
  FROM (
    SELECT
      'chunk'::text AS ref_type,
      c.id AS ref_id,
      c.content,
      c.metadata,
      ts_rank_cd(c.fts, q.tsq) AS base_score,
      ${FACT_CONTEXT_AND_CONFLICT_COLUMNS_SQL}
    FROM chunks c
    CROSS JOIN (SELECT websearch_to_tsquery('english'::regconfig, $1) AS tsq) q
    JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
    JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
    ${CONFLICT_LATERAL_JOIN}
    WHERE c.tenant_id = $6
      AND 'chunk' = ANY($7::text[])
      AND c.fts @@ q.tsq
      AND ${SENSITIVITY_FILTER_SQL}
      AND ${SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL}
      AND ${SUPERSESSION_FILTER_SQL}
      AND ${STRICT_SCOPE_FILTER_SQL}
      AND ${VIEWER_FILTER_SQL}
      AND ${SOURCE_FILTER_SQL}

    UNION ALL

    SELECT
      'proposition'::text AS ref_type,
      p.id AS ref_id,
      p.content,
      NULL::jsonb AS metadata,
      ts_rank_cd(p.fts, q.tsq) AS base_score,
      ${FACT_CONTEXT_AND_CONFLICT_COLUMNS_SQL}
    FROM propositions p
    CROSS JOIN (SELECT websearch_to_tsquery('english'::regconfig, $1) AS tsq) q
    JOIN documents d ON d.id = p.document_id AND d.tenant_id = p.tenant_id
    JOIN fact_context fc ON fc.subject_type = 'proposition' AND fc.subject_id = p.id AND fc.tenant_id = p.tenant_id
    ${CONFLICT_LATERAL_JOIN}
    WHERE p.tenant_id = $6
      AND 'proposition' = ANY($7::text[])
      AND p.fts @@ q.tsq
      AND ${SENSITIVITY_FILTER_SQL}
      AND ${SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL}
      AND ${SUPERSESSION_FILTER_SQL}
      AND ${STRICT_SCOPE_FILTER_SQL}
      AND ${VIEWER_FILTER_SQL}
      AND ${SOURCE_FILTER_SQL}
  ) lexical_candidates
  ORDER BY base_score DESC, ref_type ASC, ref_id ASC
  LIMIT $5
`;

// Aggregate fetch (docs/plans/plan-workstream-4.md A1/A7/A8); uses the
// SUMMARY_SENSITIVITY_EXPR_SQL fragment hoisted above SEARCH_CANDIDATES_SQL.
const SELECT_SUMMARY_DETAIL_SQL = `
  SELECT s.id, s.level, s.content, s.chunk_ids
  FROM summaries s
  WHERE s.id = $1 AND s.tenant_id = $2
    AND (
      CASE ${SUMMARY_SENSITIVITY_EXPR_SQL}
        WHEN 'public' THEN 0 WHEN 'internal' THEN 1
        WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
      END
    ) <= $3
`;

// Visible member chunks of one summary, in ONE batch query (never per-id).
// Composes the SAME hard-filter fragments the search chunk arm uses
// (SENSITIVITY/SUPERSESSION/temporal) with their own slot numbers — this
// query binds exactly $1..$11 with every slot referenced ($7 is the
// fact_context subject_type, so no untyped unreferenced parameter exists).
// Inner joins: a deleted/cross-tenant id emits nothing; a chunk with no
// fact_context row is excluded (fail closed). JS twin for single refs:
// PgIndexQuery.passesHardFilters — SQL here only because LIMIT must push
// down over tens of thousands of ids.
export const SELECT_SUMMARY_MEMBER_CHUNKS_SQL = `
  SELECT DISTINCT c.id
  FROM chunks c
  JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
  JOIN fact_context fc ON fc.subject_type = $7::text AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
  WHERE c.tenant_id = $6
    AND c.id = ANY($1::uuid[])
    AND ${viewerFilterSql("d", "$12", "$13")}
    AND ${SENSITIVITY_FILTER_SQL}
    AND ${SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL}
    AND ${SUPERSESSION_FILTER_SQL}
  ORDER BY c.id ASC
  LIMIT $5
`;

// A7: silent cap, no truncation flag (a flag is an oracle for hidden
// members). The number is stated in knowhow_fetch's tool description.
const AGGREGATE_MEMBER_REF_CAP = 200;

// A document carries no fact_context row of its own, so its effective
// sensitivity is the MAX over its chunks' fact_context (same max-member
// convention as summaries). Fail closed: a chunk with no fact_context row or
// an unknown value counts as confidential (rank 3), and a document with no
// chunks at all defaults to confidential. A denied row is simply not returned
// (same null as an absent id: no existence oracle). $3 = accessLevel rank.
export const documentSensitivityGateSql = (rankParam: string): string => `
    AND COALESCE((
      SELECT MAX(CASE fc.sensitivity
        WHEN 'public' THEN 0 WHEN 'internal' THEN 1
        WHEN 'restricted' THEN 2 ELSE 3
      END)
      FROM chunks c
      LEFT JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
      WHERE c.document_id = d.id AND c.tenant_id = d.tenant_id
    ), 3) <= ${rankParam}`;

// The MAX deliberately ignores temporal/supersession state (fail closed: a
// superseded confidential chunk keeps its document confidential-only).
export const SELECT_DOCUMENT_DETAIL_SQL = `
  SELECT d.id, d.source, d.source_url, d.title, d.content, d.updated_at, d.llm_enrichment
  FROM documents d
  WHERE d.id = $1 AND d.tenant_id = $2 AND ${viewerFilterSql("d", "$4", "$5")}${documentSensitivityGateSql("$3")}
`;

export const SELECT_CHUNK_DETAIL_SQL = `
  SELECT c.id, c.document_id, c.content, c.metadata,
         fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
         fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components,
         conflict_fc.subject_type AS conflict_subject_type,
         conflict_fc.subject_id AS conflict_subject_id,
         conflict.detected_at AS conflict_detected_at,
         EXISTS (
           SELECT 1 FROM fact_supersessions fs WHERE fs.tenant_id = fc.tenant_id AND fs.superseded_id = fc.id
         ) AS is_superseded
  FROM chunks c
  JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
  JOIN fact_context fc ON fc.subject_type = 'chunk' AND fc.subject_id = c.id AND fc.tenant_id = c.tenant_id
  ${CONFLICT_LATERAL_JOIN}
  WHERE c.id = $1 AND c.tenant_id = $2 AND ${viewerFilterSql("d", "$3", "$4")}
`;

// Layer 2, this stage: real query replacing the previous hardcoded `return
// null` — same hard-filter pattern (sensitivity/temporal, applied in JS
// below) as the chunk/document arms above.
export const SELECT_PROPOSITION_DETAIL_SQL = `
  SELECT p.id, p.chunk_id, p.document_id, p.content,
         fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
         fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components,
         conflict_fc.subject_type AS conflict_subject_type,
         conflict_fc.subject_id AS conflict_subject_id,
         conflict.detected_at AS conflict_detected_at,
         EXISTS (
           SELECT 1 FROM fact_supersessions fs WHERE fs.tenant_id = fc.tenant_id AND fs.superseded_id = fc.id
         ) AS is_superseded
  FROM propositions p
  JOIN documents d ON d.id = p.document_id AND d.tenant_id = p.tenant_id
  JOIN fact_context fc ON fc.subject_type = 'proposition' AND fc.subject_id = p.id AND fc.tenant_id = p.tenant_id
  ${CONFLICT_LATERAL_JOIN}
  WHERE p.id = $1 AND p.tenant_id = $2 AND ${viewerFilterSql("d", "$3", "$4")}
`;

// -----------------------------------------------------------------------
// Layer 4, this stage: resolveEntity/neighbors(depth 1)/relatedEntitiesFor —
// real queries replacing the previous hardcoded typed-empty stubs
// (plan-phase-5.md "Search-side arm unlocked — P3"). `entities`/`links`
// (migrations 0008/0009) are indexing's own tables (rule 11); `neighbors`
// depth > 1 delegates to the INJECTED `GraphStore` (the AGE adapter, wired at
// the composition root — architecture rule 5) rather than querying here, so
// this file never imports AGE cypher itself (rule 14 containment,
// adapters/age/age-graph-store.ts's own header comment).
// -----------------------------------------------------------------------

// `{ id }` selector — exact-match lookup, tenant-scoped. 0/1 rows only
// (entities.id is a PRIMARY KEY). `metadata` — added
// (docs/plans/plan-code-ast-analysis.md Phase 3, "Entity sensitivity
// enforcement"): feeds `resolveEntity`'s JS-side
// `filterEntitiesBySensitivity` post-filter below; this SQL itself applies
// no sensitivity predicate (unlike `SEARCH_CANDIDATES_SQL`'s fact_context
// join, `entities` carries no fact_context row of its own to filter in SQL).
const RESOLVE_ENTITY_BY_ID_SQL = `
  SELECT id, name, type, metadata FROM entities WHERE tenant_id = $1 AND id = $2
`;

// `{ name, type? }` selector — bare-name lookup, tenant-scoped. Returns
// every match: 0, 1, or several (a name can recur across `entities.type`,
// e.g. a `person` and a `concept` sharing a name — the `UNIQUE (tenant_id,
// type, name)` constraint permits this). When `type` IS supplied, that
// uniqueness constraint caps the result at exactly 0 or 1 row. Ambiguity
// (>1) is never resolved here — search/app's GetRelated already maps it to
// AmbiguousReference{candidates} (spec-search.md; plan-phase-5.md "0 -> NotFound,
// >1 (ambiguous bare name) -> return all matches"). `metadata` — same
// addition/reasoning as RESOLVE_ENTITY_BY_ID_SQL above.
const RESOLVE_ENTITY_BY_NAME_SQL = `
  SELECT id, name, type, metadata FROM entities
  WHERE tenant_id = $1 AND name = $2 AND ($3::text IS NULL OR type = $3)
`;

// depth-1 neighbors — a PLAIN RELATIONAL lookup, no graph engine involved
// (plan-phase-5.md: "depth 1 is a relational entities/links lookup that
// needs no graph engine at all"). `links` is undirected for traversal
// purposes (idx_links_from/idx_links_to both back this — 0009's own header
// comment) — matches `entityID` on EITHER side and returns the OTHER side's
// entity. Restricted to `from_type = to_type = 'entity'` (the only shape
// Layer 4's one producer, `extractEntities`, writes today — 0009's header
// comment) so this never accidentally joins `entities` against an unrelated
// row that happens to share a UUID. `fact_context` is INNER JOINed, not LEFT
// — every `links` row is guaranteed exactly one `fact_context` row by
// construction (a link IS a claim; adapters/age/age-graph-store.ts's
// `upsertEntities` always writes both in the same transaction), the same
// guarantee `SEARCH_CANDIDATES_SQL`'s chunk/proposition arms already rely on
// for their own INNER JOINs.
const NEIGHBORS_DEPTH1_SQL = `
  SELECT e.id AS entity_id, e.name AS entity_name, e.type AS entity_type,
         l.rel, l.weight,
         fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
         fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components
  FROM links l
  JOIN fact_context fc ON fc.subject_type = 'link' AND fc.subject_id = l.id AND fc.tenant_id = l.tenant_id
  JOIN entities e ON e.tenant_id = l.tenant_id AND (
    (l.from_id = $2 AND l.from_type = 'entity' AND e.id = l.to_id AND l.to_type = 'entity') OR
    (l.to_id = $2 AND l.to_type = 'entity' AND e.id = l.from_id AND l.from_type = 'entity')
  )
  WHERE l.tenant_id = $1
    AND l.from_type = 'entity' AND l.to_type = 'entity'
    AND (l.from_id = $2 OR l.to_id = $2)
    AND ($3::text[] IS NULL OR l.rel = ANY($3::text[]))
`;

// relatedEntitiesFor — ONE batched query covering every requested ref
// (rule 12; spec-search.md stage 5 "never N per-hit calls"), via a
// `unnest(...)`-backed CTE rather than N separate per-ref queries. Same
// entity-side restriction as NEIGHBORS_DEPTH1_SQL (only the 'entity' side of
// a link is ever an EntitySummary-shaped result). Sensitivity is the only
// hard filter `RelatedEntitiesForRequest` carries (no `asOf`/`includeExpired`
// on that DTO — spec-search.md's shape) — applied here against the link's
// own `fact_context`, same narrow-only rule as every other hard filter in
// this file.
export const RELATED_ENTITIES_FOR_SQL = `
  -- A guessed private chunk/proposition ref drops out of refs here, so it yields no entity (spec-shared-memory.md
  -- finding 1). The inner join also drops a ref whose document cannot be resolved (fail closed).
  WITH refs AS (
    SELECT t.ref_id, t.ref_type
    FROM unnest($2::uuid[], $3::text[]) AS t(ref_id, ref_type)
    LEFT JOIN chunks rc ON t.ref_type = 'chunk' AND rc.id = t.ref_id AND rc.tenant_id = $1
    LEFT JOIN propositions rp ON t.ref_type = 'proposition' AND rp.id = t.ref_id AND rp.tenant_id = $1
    JOIN documents d ON d.tenant_id = $1 AND d.id = CASE t.ref_type WHEN 'chunk' THEN rc.document_id ELSE rp.document_id END
    WHERE ${viewerFilterSql("d", "$5", "$6")}
  )
  SELECT r.ref_id::text AS ref_id, e.id AS entity_id, e.name AS entity_name, e.type AS entity_type, l.rel
  FROM refs r
  JOIN links l ON l.tenant_id = $1 AND (
    (l.from_id = r.ref_id AND l.from_type = r.ref_type) OR
    (l.to_id = r.ref_id AND l.to_type = r.ref_type)
  )
  JOIN entities e ON e.tenant_id = $1 AND (
    (l.from_id = r.ref_id AND l.from_type = r.ref_type AND e.id = l.to_id AND l.to_type = 'entity') OR
    (l.to_id = r.ref_id AND l.to_type = r.ref_type AND e.id = l.from_id AND l.from_type = 'entity')
  )
  JOIN fact_context fc ON fc.subject_type = 'link' AND fc.subject_id = l.id AND fc.tenant_id = $1
  WHERE (
    CASE fc.sensitivity
      WHEN 'public' THEN 0 WHEN 'internal' THEN 1
      WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
    END
  ) <= $4
`;

// -----------------------------------------------------------------------
// Inventory arm (Phase 6) — five paged, hard-filtered, UNRANKED enumeration
// queries (spec-search.md "Inventory arm"; plan-phase-6.md "1. IndexQuery
// inventory arm"). Each fetches `limit + 1` rows ordered by `id ASC` (the
// keyset-pagination scheme `index-query-filters.ts#paginateRows` documents)
// so the overfetch → trim → mint-nextCursor trick lives in exactly one place.
//
// JUDGMENT CALL — which hard filters apply to which table, and why (mirrors
// this file's own established precedent, not a new policy):
//   - `documents`: NO fact_context row of its own; gated by the same
//     max-chunk-sensitivity predicate as getDetail's `document` arm
//     (`documentSensitivityGateSql`), so titles of documents `doc:` fetch
//     denies are not enumerable. `asOf` is an accepted no-op here.
//   - `entities`: also carry NO fact_context row of their own
//     (0008_create_entities.sql: "An entity is a REFERENT, not a claim... it
//     gets NO fact_context row" — the mirror image of `links`). Same
//     tenant-isolation-only treatment as `documents`.
//   - `summaries`/`communities`: no per-row fact_context either (they
//     aggregate many facts — spec-indexing.md "Retrieval interplay"), but DO
//     carry a `metadata.sensitivity` hard-filter signal (the max-member
//     sensitivity `BuildRaptorTree`/`DetectCommunities` computed) — filtered
//     with `COALESCE(metadata->>'sensitivity', 'internal')` here (wiki-only
//     readers; `SEARCH_CANDIDATES_SQL`'s `summary` arm and aggregate fetch
//     now default a missing key to `confidential` instead — A4, a tracked
//     doc-debt inconsistency), reused verbatim for
//     `communities` since 0010's own header comment states the identical
//     convention ("metadata MUST still record the max member sensitivity").
//     No temporal window (no effective_from/until to filter on).
//   - `links`: the ONE inventory table with a real `fact_context` row of its
//     own (a link IS a claim) — gets the FULL hard filter: sensitivity
//     (narrow-only) AND the temporal window vs. `asOf`. `ListReq` carries no
//     `includeExpired` field (unlike `SearchCandidatesRequest`/
//     `GetDetailRequest`/`NeighborsRequest`) — per this stage's brief,
//     "just filter by asOf as given", i.e. `includeExpired = false` always
//     (`isWithinTemporalWindow`'s existing JS helper, reused here exactly as
//     `getDetail`/`neighbors` already do). Supersession: `ListReq` likewise
//     carries no `includeSuperseded` field, so — same documented no-op this
//     file already applies to `searchCandidates`/`getDetail` pending a future
//     `fact_supersessions` anti-join — no supersession exclusion is applied
//     here either.
//   - `updatedSince`: `documents` is the only inventory table with a real
//     `updated_at` column; `entities`/`summaries`/`communities`/`links` are
//     insert-or-upsert-in-place tables with no updated_at tracking at all
//     (grep confirms: no migration in this package adds one). JUDGMENT CALL:
//     `created_at` is the closest available proxy for those four tables —
//     documented here rather than silently treating `updatedSince` as a
//     no-op for them, since a value IS a real (if imperfect) filter, not
//     nothing. A future stage that wants exact "date last upserted" semantics
//     for entities/links needs a new migration adding a real updated_at
//     column; out of this stage's scope (no new indexing/ migration files
//     this stage — this is a query-only change against the existing schema).
// -----------------------------------------------------------------------

export const LIST_DOCUMENTS_SQL = `
  SELECT d.id, d.title, d.source, d.updated_at
  FROM documents d
  WHERE d.tenant_id = $1
    AND ($2::timestamptz IS NULL OR d.updated_at >= $2)
    AND ($3::uuid IS NULL OR d.id > $3)
    AND ${viewerFilterSql("d", "$6", "$7")}${documentSensitivityGateSql("$5")}
  ORDER BY d.id ASC
  LIMIT $4
`;

const LIST_ENTITIES_SQL = `
  SELECT id, name, type
  FROM entities
  WHERE tenant_id = $1
    AND ($2::timestamptz IS NULL OR created_at >= $2)
    AND ($3::uuid IS NULL OR id > $3)
  ORDER BY id ASC
  LIMIT $4
`;

const LIST_SUMMARIES_SQL = `
  SELECT id, level, content, chunk_ids
  FROM summaries
  WHERE tenant_id = $1
    AND (
      CASE COALESCE(metadata->>'sensitivity', 'internal')
        WHEN 'public' THEN 0 WHEN 'internal' THEN 1
        WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
      END
    ) <= $2
    AND ($3::timestamptz IS NULL OR created_at >= $3)
    AND ($4::uuid IS NULL OR id > $4)
  ORDER BY id ASC
  LIMIT $5
`;

const LIST_COMMUNITIES_SQL = `
  SELECT id, level, title, content, entity_ids
  FROM communities
  WHERE tenant_id = $1
    AND (
      CASE COALESCE(metadata->>'sensitivity', 'internal')
        WHEN 'public' THEN 0 WHEN 'internal' THEN 1
        WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
      END
    ) <= $2
    AND ($3::timestamptz IS NULL OR created_at >= $3)
    AND ($4::uuid IS NULL OR id > $4)
  ORDER BY id ASC
  LIMIT $5
`;

// The one inventory table with a real fact_context row (a link IS a claim) —
// full sensitivity + temporal-window hard filter, `includeExpired` fixed to
// the SQL literal `FALSE` (ListReq carries no such field — see this
// section's header comment); recurrence-aware per A9's flag ($7), same
// `temporalWindowPredicateSql` this file's other queries reuse, so a link
// fact tagged `recurrence = 'annual'` behaves identically here as it does in
// searchCandidates/getDetail/neighbors — not silently "expired forever"
// outside its anchor's one specific year. $8 = asOf's JS-precomputed
// month-day ordinal (appended last, same reasoning as searchCandidates'
// own $11 above).
const LIST_LINKS_TEMPORAL_WINDOW_SQL = temporalWindowPredicateSql("FALSE", "$3", "$8", "$7", "FALSE");

const LIST_LINKS_SQL = `
  SELECT l.id, l.from_type, l.from_id, l.to_type, l.to_id, l.rel, l.weight,
         fc.scopes, fc.asserted_at, fc.effective_from, fc.effective_until, fc.recurrence,
         fc.epistemic_status, fc.trust_tier, fc.sensitivity, fc.environment, fc.region, fc.components
  FROM links l
  JOIN fact_context fc ON fc.subject_type = 'link' AND fc.subject_id = l.id AND fc.tenant_id = l.tenant_id
  WHERE l.tenant_id = $1
    AND (
      CASE fc.sensitivity
        WHEN 'public' THEN 0 WHEN 'internal' THEN 1
        WHEN 'restricted' THEN 2 WHEN 'confidential' THEN 3
      END
    ) <= $2
    AND ${LIST_LINKS_TEMPORAL_WINDOW_SQL}
    AND ($4::timestamptz IS NULL OR l.created_at >= $4)
    AND ($5::uuid IS NULL OR l.id > $5)
  ORDER BY l.id ASC
  LIMIT $6
`;

interface NeighborRow extends FactContextRow {
  entity_id: string;
  entity_name: string;
  entity_type: string;
  rel: string;
  weight: number | string;
}

interface RelatedEntityRow {
  ref_id: string;
  entity_id: string;
  entity_name: string;
  entity_type: string;
  rel: string;
}

interface FactContextRow {
  scopes: string[];
  asserted_at: string | Date;
  effective_from: string | Date | null;
  effective_until: string | Date | null;
  recurrence: Recurrence | null;
  epistemic_status: FactContext["epistemicStatus"];
  trust_tier: 1 | 2 | 3;
  sensitivity: Sensitivity;
  environment: string | null;
  region: string | null;
  // Decision D2 (2026-08-09) — NOT NULL DEFAULT '{}' at the DB, so always a
  // real (possibly empty) array here, never null.
  components: string[];
}

// The `CONFLICT_LATERAL_JOIN`'s three projected columns — present (and all
// three simultaneously non-null, or all three null) on every row a query
// using that join produces: chunk/proposition arms of `SEARCH_CANDIDATES_SQL`
// and both `SELECT_CHUNK_DETAIL_SQL`/`SELECT_PROPOSITION_DETAIL_SQL`.
interface ConflictFlagRow {
  conflict_subject_type: "chunk" | "proposition" | null;
  conflict_subject_id: string | null;
  conflict_detected_at: string | Date | null;
}

// `searchCandidates`'s row shape is DISTINCT from `FactContextRow` above
// (used by the chunk/proposition arms AND the getDetail queries, which never
// carry a null fact-context field): the `summary` arm (Layer 3) binds every
// fact-context column to `NULL` (summaries carry no fact_context row of
// their own — spec-indexing.md "Retrieval interplay") EXCEPT `sensitivity`,
// which that arm always populates from `summaries.metadata` (see
// SEARCH_CANDIDATES_SQL's own comment). `mapFactContextRow` below is never
// called for a `summary` row — its `CandidateHit.factContext` is `null` by
// construction (see the mapping in `searchCandidates`).
interface CandidateRow extends ConflictFlagRow {
  ref_type: "chunk" | "proposition" | "summary";
  ref_id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  base_score: number | string;
  scopes: string[] | null;
  asserted_at: string | Date | null;
  effective_from: string | Date | null;
  effective_until: string | Date | null;
  recurrence: Recurrence | null;
  epistemic_status: FactContext["epistemicStatus"] | null;
  trust_tier: (1 | 2 | 3) | null;
  sensitivity: Sensitivity;
  environment: string | null;
  region: string | null;
  // Decision D2 (2026-08-09) — null only for the `summary` arm (no
  // fact_context row of its own, same treatment as scopes/recurrence above).
  components: string[] | null;
}

interface ChunkDetailRow extends FactContextRow, ConflictFlagRow {
  id: string;
  document_id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  is_superseded: boolean;
}

interface PropositionDetailRow extends FactContextRow, ConflictFlagRow {
  id: string;
  chunk_id: string;
  document_id: string;
  content: string;
  is_superseded: boolean;
}

interface DocumentDetailRow {
  id: string;
  source: string;
  source_url: string | null;
  title: string | null;
  content: string;
  updated_at: string | Date;
  llm_enrichment: boolean;
}

// Inventory arm (Phase 6) row shapes — each carries `id` (satisfying
// `paginateRows`'s `Row extends { id: string }` bound) plus exactly the
// columns its own SELECT above projects.

interface DocumentListRow {
  id: string;
  title: string | null;
  source: string;
  updated_at: string | Date;
}

interface EntityListRow {
  id: string;
  name: string;
  type: string;
}

interface SummaryListRow {
  id: string;
  level: number;
  content: string;
  chunk_ids: string[];
}

interface CommunityListRow {
  id: string;
  level: number;
  title: string | null;
  content: string;
  entity_ids: string[];
}

interface LinkListRow extends FactContextRow {
  id: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  rel: string;
  weight: number | string;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way. */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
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

// Mirrors `mapFactContextRow` above — `CONFLICT_LATERAL_JOIN`'s three
// columns are NULL together (no active-unresolved conflict, the common case)
// or non-null together (an active-unresolved `fact_conflicts` row exists),
// never a partial mix, since `LEFT JOIN fact_context conflict_fc` only
// matches when the LATERAL subquery already produced an `other_fact_id`.
function mapConflictFlagRow(row: ConflictFlagRow): ConflictFlag | null {
  if (row.conflict_subject_type === null || row.conflict_subject_id === null || row.conflict_detected_at === null) {
    return null;
  }
  return {
    conflictsWith: { type: row.conflict_subject_type, id: row.conflict_subject_id },
    detectedAt: toIso(row.conflict_detected_at),
  };
}

/** Maps one `SEARCH_CANDIDATES_SQL`/`LEXICAL_CANDIDATES_SQL` row (identical
 * column shape by construction) to a `CandidateHit`. */
function mapCandidateRow(row: CandidateRow): CandidateHit {
  return {
    ref: { type: row.ref_type, id: row.ref_id },
    content: row.content,
    baseScore: Number(row.base_score),
    // A `summary` candidate (Layer 3) has NO fact_context row of its own —
    // its sensitivity was still the SQL's hard filter (see
    // SEARCH_CANDIDATES_SQL's `summary` arm), but there is no per-fact
    // context to return (spec-indexing.md "Retrieval interplay":
    // scope/temporal/epistemic are meaningless over a mixed cluster and are
    // deliberately not aggregated).
    factContext:
      row.ref_type === "summary"
        ? null
        : mapFactContextRow({
            scopes: row.scopes!,
            asserted_at: row.asserted_at!,
            effective_from: row.effective_from,
            effective_until: row.effective_until,
            recurrence: row.recurrence,
            epistemic_status: row.epistemic_status!,
            trust_tier: row.trust_tier!,
            sensitivity: row.sensitivity,
            environment: row.environment,
            region: row.region,
            components: row.components!,
          }),
    // Layer 1's summary only exists for chunks — propositions/summaries have
    // no prefix of their own (spec-search.md's PropositionDetail note;
    // summaries are LLM-generated content in full, not a prefix).
    summary: row.ref_type === "chunk" ? readSummary(row.metadata) : null,
    matchedExcerpt: null, // best-effort excerpt computation is not done this phase
    // A `summary` candidate has no fact_context row of its own, so it is
    // never a member of a `fact_conflicts` pair either — same reasoning as
    // the `factContext: null` branch just above.
    conflictFlag: row.ref_type === "summary" ? null : mapConflictFlagRow(row),
  };
}

/** Trailing constructor options (plan-workstream-3.md Phase 5). */
export interface PgIndexQueryOptions {
  /** INDEXING_HYBRID_RETRIEVAL — fuse a Postgres-FTS lexical arm with the
   * dense arm for chunk/proposition candidates. Default `false`: the dense
   * path below runs exactly as before. */
  hybridRetrieval?: boolean;
  /** Called once per hybrid query whose lexical arm actually ran (not when
   * the flag is off, the query text is guard-rejected, or no
   * chunk/proposition type was requested). A plain callback so `indexing/`
   * imports no OTel (W2's convention); a throwing callback is swallowed. */
  onLexicalArmOutcome?: (outcome: LexicalOutcome) => void;
  /** INDEXING_HNSW_EF_SEARCH — plan-workstream-5.md Phase 3. Applied
   * transaction-locally (`set_config(..., true)`) before the dense statement,
   * clamped to the request's `limit`. Unset ⇒ no extra statement, pgvector's
   * default (40) applies, SQL byte-identical to before. */
  efSearch?: number;
  /** INDEXING_HNSW_ITERATIVE_SCAN — plan-workstream-5.md Phase 3 (pgvector
   * >= 0.8): `relaxed_order|strict_order` applied like `efSearch`. `off` /
   * unset is inert. Only a non-`off` value switches the dense arm to
   * `SEARCH_CANDIDATES_ANN_SQL`; `efSearch` alone just tunes the GUC on
   * today's statement (ef-only ANN starves small tenants). */
  iterativeScan?: IterativeScanMode;
  /** Called once per dense statement with rows returned vs the requested
   * limit (a cheap short-fill proxy; no extra query). Same plain-callback
   * convention as `onLexicalArmOutcome`; a throwing callback is swallowed. */
  onDenseArmOutcome?: (outcome: DenseArmOutcome) => void;
  /** Called when a per-query `set_config` for an HNSW GUC is rejected and the
   * query degrades (e.g. a `db_target` pool on pgvector < 0.8, which the boot
   * probe of the default pool cannot see). Plain callback, throw-swallowed. */
  onGucFallback?: (guc: "ef_search" | "iterative_scan") => void;
}

export interface DenseArmOutcome {
  rows: number;
  limit: number;
  /** Which statement ran: `ann` = SEARCH_CANDIDATES_ANN_SQL, `default` = today's, `strict` = today's under scope_mode strict
   * (always the exact scan), kept apart so strict traffic never skews the `default` latency/short-fill series. */
  shape: "ann" | "default" | "strict";
  /** Wall-clock of the dense statement alone (set_config excluded). */
  durationMs: number;
}

export class PgIndexQuery implements IndexQuery {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
    // Layer 4, this stage — `neighbors`' depth > 1 arm delegates to this
    // INJECTED port, never AGE cypher itself (rule 14 containment). The
    // composition root decides which concrete GraphStore backs it (the AGE
    // adapter today — architecture rule 5, "wire dependencies at the edge").
    private readonly graphStore: GraphStore,
    // A9 (docs/plans/plan-context-intelligence.md; INDEXING_RECURRING_WINDOWS,
    // enabledUnlessLiterallyFalse default-on) — the recurring-window filter's
    // runtime kill switch, threaded here at the composition root (rule 13:
    // config is resolved once, outside this adapter). Defaults `true` so the
    // many existing call sites that construct `PgIndexQuery` directly (tests,
    // tooling, e2e suites) keep today's behavior without an intrusive mass
    // edit — only `main.ts` passes the real configured value. Off ⇒ every
    // `recurrence` value is treated as absent (index-query-filters.ts's
    // `isWithinTemporalWindow` "caller decides whether to pass recurrence or
    // null" contract), restoring pre-D1 fixed-window semantics exactly.
    private readonly recurringWindowsEnabled: boolean = true,
    // docs/plans/plan-workstream-3.md Phase 5 — ONE trailing options object
    // rather than further positional booleans (two adjacent booleans next to
    // `recurringWindowsEnabled` is a swap waiting to happen; the trailing
    // position keeps every existing caller compiling). Resolved once at the
    // composition root (rule 13) — never read from env here.
    private readonly options: PgIndexQueryOptions = {},
  ) {}

  private async applyEfSearch(client: PgPoolClient, limit: number): Promise<void> {
    if (this.options.efSearch === undefined) return;
    // Parameterized, validated integer (A2) — never concatenated. Savepointed
    // like iterative_scan: a db_target pool without pgvector rejects
    // the GUC and the failure would abort the whole transaction.
    await client.query("SAVEPOINT ef_search_guc");
    try {
      await client.query("SELECT set_config('hnsw.ef_search', $1, true)", [
        String(resolveEfSearch(this.options.efSearch, limit)),
      ]);
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT ef_search_guc");
      this.notifyGucFallback("ef_search");
    }
  }

  /** Returns the effective iterative-scan mode (undefined when unset or the GUC was rejected). */
  private async applyIterativeScan(client: PgPoolClient): Promise<string | undefined> {
    const iterativeScan = this.options.iterativeScan;
    if (iterativeScan === undefined || iterativeScan === "off") return iterativeScan;
    // The boot probe only covers the default pool; a db_target pool on
    // pgvector < 0.8 rejects this GUC and the failed statement would
    // abort the transaction. Savepoint, then degrade to the unset shape.
    const mode = parseIterativeScan(iterativeScan); // invalid config still throws
    await client.query("SAVEPOINT iterative_scan_guc");
    try {
      await client.query("SELECT set_config('hnsw.iterative_scan', $1, true)", [mode]);
      return iterativeScan;
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT iterative_scan_guc");
      this.notifyGucFallback("iterative_scan");
      return undefined;
    }
  }

  private notifyGucFallback(guc: "ef_search" | "iterative_scan"): void {
    try {
      this.options.onGucFallback?.(guc);
    } catch {
      // Observability must never fail a working query.
    }
  }

  async searchCandidates(req: SearchCandidatesRequest): Promise<CandidateHit[]> {
    if (req.scopeMode === "strict" && (req.scopes === undefined || req.scopes.length === 0)) {
      // Fail closed at the port (INV-S11): strict with nothing to match has no meaning and must never run unscoped.
      throw new Error("searchCandidates: scopeMode 'strict' requires a non-empty scopes set");
    }

    const effectiveSourceTypes = selectSupportedSourceTypes(req.sourceTypes, SUPPORTED_SOURCE_TYPES);
    if (effectiveSourceTypes.length === 0) {
      // Not an error — the caller asked only for types this phase's schema
      // has no backing data for yet (seam F). No connection is even
      // acquired.
      return [];
    }

    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const params = [
        // $1 — the dense arm's vector literal (the lexical arm binds the
        // query TEXT here instead; every other position is shared).
        pgVectorLiteral(req.vector),
        sensitivityRank(req.accessLevel),
        req.includeExpired,
        req.asOf,
        req.limit,
        req.tenantId,
        effectiveSourceTypes,
        req.includeSuperseded,
        this.recurringWindowsEnabled,
        // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
        // Assumption A8.1) — $10. Defaults false so every existing caller
        // that never sets this field keeps today's exact behavior; only
        // search/app's query-context-inference merge ever sets it true.
        req.includePastExpired ?? false,
        // $11 — asOf's month-day ordinal, precomputed once in JS instead of
        // re-derived via SQL EXTRACT on every scanned row (this file's
        // `temporalWindowPredicateSql` doc comment).
        monthDayOrdinal(req.asOf),
        // $12 — plan-rag-gaps-2026-12.md Phase 2: the strict-scope tag set (bound `text[]`), NULL when not strict.
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- strict mode is rejected upstream unless `scopes` is non-empty (INV-S11).
        req.scopeMode === "strict" ? [...req.scopes!] : null,
        req.viewer,
        viewerGroupsParam(req.viewer, req.viewerGroups),
        // $15 — INTERNAL source allowlist (bound `text[]`), NULL = unrestricted.
        req.sources === undefined ? null : [...req.sources],
      ];

      const dense = async (): Promise<CandidateHit[]> => {
        await this.applyEfSearch(client, req.limit);
        const iterativeScan = await this.applyIterativeScan(client);
        // ANN-first only with iterative scan: ef_search alone filters after a
        // fixed-size ANN pass, which starves a small tenant behind a denser
        // one (proven in the WS5 audit: 0 rows). efSearch alone only tunes
        // the GUC on today's statement.
        // Strict scope (review round 3) is the exception: its selective filter can starve under hnsw.max_scan_tuples even with iterative
        // scan, so strict always takes the exact-scan statement. Tradeoff: slower on large tenants (spec-search.md).
        const annFirst = req.scopeMode !== "strict" && iterativeScan !== undefined && iterativeScan !== "off";
        const startedAt = performance.now();
        const { rows } = await client.query<CandidateRow>(
          annFirst ? SEARCH_CANDIDATES_ANN_SQL : SEARCH_CANDIDATES_SQL,
          params,
        );
        const durationMs = performance.now() - startedAt;
        try {
          this.options.onDenseArmOutcome?.({
            rows: rows.length,
            limit: req.limit,
            shape: req.scopeMode === "strict" ? "strict" : annFirst ? "ann" : "default",
            durationMs,
          });
        } catch {
          // Observability must never fail a working query.
        }
        return rows.map(mapCandidateRow);
      };

      const withStamps = async (hits: CandidateHit[]): Promise<CandidateHit[]> => {
        const stamps = await loadLlmStamps(client, req.tenantId, hits.map((hit) => hit.ref));
        return hits.map((hit) => ({ ...hit, llmEnrichment: stampFor(stamps, hit.ref) }));
      };

      if (!this.options.hybridRetrieval) {
        return withStamps(await dense());
      }

      // Hybrid (plan-workstream-3.md Phase 5): dense then lexical,
      // SEQUENTIALLY on this one tenant-scoped connection (A1), fused by RRF
      // in `gatherHybridCandidates`. Every hybrid-mode result carries the
      // fused (rank-based) `baseScore` scale — including when the lexical arm
      // is skipped/empty/failed — so a deployment never mixes cosine and
      // fused scales query-to-query. Skipped = guard-rejected text, or no
      // chunk/proposition type requested; the thunk then returns [] without
      // issuing SQL.
      const lexicalText = guardLexicalQueryText(req.queryText);
      const lexicalApplicable =
        lexicalText !== null && effectiveSourceTypes.some((type) => type === "chunk" || type === "proposition");

      const lexical = async (): Promise<CandidateHit[]> => {
        if (!lexicalApplicable) {
          return [];
        }
        // A SQL error aborts the surrounding transaction until rolled back, so
        // the lexical statement runs in a savepoint: on failure we roll back
        // to it (leaving the tenant-scoped transaction healthy for the
        // helper's COMMIT) and rethrow for `gatherHybridCandidates` to swallow.
        await client.query("SAVEPOINT lexical_arm");
        try {
          const { rows } = await client.query<CandidateRow>(LEXICAL_CANDIDATES_SQL, [lexicalText, ...params.slice(1)]);
          return rows.map(mapCandidateRow);
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT lexical_arm");
          throw error;
        }
      };

      const { fused, lexicalOutcome } = await gatherHybridCandidates({ dense, lexical, limit: req.limit });
      if (lexicalApplicable) {
        try {
          this.options.onLexicalArmOutcome?.(lexicalOutcome);
        } catch {
          // Observability must never fail a working query.
        }
      }
      return withStamps(fused.map(({ item, score }): CandidateHit => ({ ...item, baseScore: score })));
    });
  }

  async getDetail(req: GetDetailRequest): Promise<DocumentDetail | ChunkDetail | PropositionDetail | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      if (req.ref.type === "document") {
        return this.getDocumentDetail(client, req, req.ref.id);
      }
      if (req.ref.type === "chunk") {
        return this.getChunkDetail(client, req, req.ref.id);
      }
      return this.getPropositionDetail(client, req, req.ref.id);
    });
  }

  private async getDocumentDetail(client: PgPoolClient, req: GetDetailRequest, id: string): Promise<DocumentDetail | null> {
    const { rows } = await client.query<DocumentDetailRow>(SELECT_DOCUMENT_DETAIL_SQL, [
      id,
      req.tenantId,
      sensitivityRank(req.accessLevel),
      req.viewer,
      viewerGroupsParam(req.viewer, req.viewerGroups),
    ]);
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0]!;
    return {
      ref: { type: "document", id: row.id },
      title: row.title,
      source: row.source,
      sourceURL: row.source_url,
      content: row.content,
      updatedAt: toIso(row.updated_at),
      // A `document` ref carries no `fact_context` row of its own
      // (document-level facts aren't a thing in this schema — see this
      // file's earlier "document ref carries no factContext" JUDGMENT
      // CALL), so it can never be a `fact_conflicts` pair member either
      // — unconditionally null, not a join result.
      conflictFlag: null,
      llmEnrichment: row.llm_enrichment === true,
    };
  }

  private async getChunkDetail(client: PgPoolClient, req: GetDetailRequest, id: string): Promise<ChunkDetail | null> {
    const { rows } = await client.query<ChunkDetailRow>(SELECT_CHUNK_DETAIL_SQL, [id, req.tenantId, req.viewer, viewerGroupsParam(req.viewer, req.viewerGroups)]);
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0]!;
    const factContext = mapFactContextRow(row);

    if (!this.passesHardFilters(factContext, req, row.is_superseded)) {
      // A row failing a hard filter is indistinguishable from absent —
      // the NOT_FOUND conflation is enforced here, at the data owner, so
      // search/ cannot leak existence even by bug.
      return null;
    }

    return {
      ref: { type: "chunk", id: row.id },
      documentRef: { type: "document", id: row.document_id },
      content: row.content,
      factContext,
      summary: readSummary(row.metadata),
      conflictFlag: mapConflictFlagRow(row),
      llmEnrichment: await loadLlmStamp(client, req.tenantId, { type: "chunk", id: row.id }),
    };
  }

  // Layer 2, this stage: real query — propositions have no Layer 1
  // summary field (they carry no prefix of their own).
  private async getPropositionDetail(client: PgPoolClient, req: GetDetailRequest, id: string): Promise<PropositionDetail | null> {
    const { rows } = await client.query<PropositionDetailRow>(SELECT_PROPOSITION_DETAIL_SQL, [
      id,
      req.tenantId,
      req.viewer,
      viewerGroupsParam(req.viewer, req.viewerGroups),
    ]);
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0]!;
    const factContext = mapFactContextRow(row);

    if (!this.passesHardFilters(factContext, req, row.is_superseded)) {
      return null;
    }

    return {
      ref: { type: "proposition", id: row.id },
      chunkRef: { type: "chunk", id: row.chunk_id },
      documentRef: { type: "document", id: row.document_id },
      content: row.content,
      factContext,
      conflictFlag: mapConflictFlagRow(row),
      llmEnrichment: await loadLlmStamp(client, req.tenantId, { type: "proposition", id: row.id }),
    };
  }

  async getAggregateDetail(req: GetAggregateDetailRequest): Promise<SummaryDetail | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<SummaryListRow>(SELECT_SUMMARY_DETAIL_SQL, [
        req.ref.id,
        req.tenantId,
        sensitivityRank(req.accessLevel),
      ]);
      if (rows.length === 0) {
        return null;
      }
      const row = rows[0]!;

      let memberRefs: SummaryDetail["memberRefs"] = [];
      if (row.chunk_ids.length > 0) {
        // Filter context pinned to what knowhow_fetch uses for a chunk:
        // asOf = now, includeExpired = false, includeSuperseded = false.
        const asOf = new Date().toISOString();
        const members = await client.query<{ id: string }>(SELECT_SUMMARY_MEMBER_CHUNKS_SQL, [
          row.chunk_ids,
          sensitivityRank(req.accessLevel),
          false,
          asOf,
          AGGREGATE_MEMBER_REF_CAP,
          req.tenantId,
          "chunk",
          false,
          this.recurringWindowsEnabled,
          false,
          monthDayOrdinal(asOf),
          req.viewer,
          viewerGroupsParam(req.viewer, req.viewerGroups),
        ]);
        memberRefs = members.rows.map((member) => ({ type: "chunk", id: member.id }));
      }

      const llmEnrichment = await loadLlmStamp(client, req.tenantId, { type: "summary", id: row.id });
      return { ref: { type: "summary", id: row.id }, level: row.level, content: row.content, memberRefs, llmEnrichment };
    });
  }

  /** Shared sensitivity + temporal + supersession hard-filter check —
   * `getDetail`'s chunk/proposition arms (`isSuperseded` from their own
   * `is_superseded` computed column) and `neighbors`' depth-1 arm (`links`
   * rows are never a `fact_supersessions` endpoint, so `isSuperseded`
   * defaults `false` there — same "not applicable to this ref type"
   * treatment `conflictFlag` already gets for non-chunk/proposition rows). */
  private passesHardFilters(
    factContext: FactContext,
    req: Pick<GetDetailRequest, "accessLevel" | "asOf" | "includeExpired" | "includeSuperseded">,
    isSuperseded: boolean = false,
  ): boolean {
    return (
      isSensitivityWithinAccess(factContext.sensitivity, req.accessLevel) &&
      isWithinTemporalWindow(
        req.asOf,
        factContext.effectiveFrom,
        factContext.effectiveUntil,
        req.includeExpired,
        // A9's flag-off fallback: pass `null` (never the row's real
        // `recurrence`) so isWithinTemporalWindow reproduces pre-D1
        // fixed-window semantics exactly, matching searchCandidates' SQL
        // twin's own flag-gating.
        this.recurringWindowsEnabled ? factContext.recurrence : null,
      ) &&
      (req.includeSuperseded || !isSuperseded)
    );
  }

  // Layer 4, this stage: real bare-name/uuid lookup against `entities`,
  // scoped to (tenant_id, type?, name) per the request's selector — see
  // RESOLVE_ENTITY_BY_ID_SQL/RESOLVE_ENTITY_BY_NAME_SQL's own comments for
  // the 0/1/many contract. Only the resolved `entities.id` is meant to cross
  // further into indexing's own internals (spec-mcp-server.md) — this method
  // itself never receives anything but the caller-supplied selector.
  //
  // `req.accessLevel` — added (docs/plans/plan-code-ast-analysis.md Phase 3,
  // "Entity sensitivity enforcement"): the SQL above applies no sensitivity
  // predicate (entities carry no fact_context row), so the hard filter runs
  // in JS, post-query, via `filterEntitiesBySensitivity` — same "narrow-only,
  // backward-compatible-by-construction" semantics as every other hard
  // filter in this file, applied here to close the direct-entity-ref
  // sensitivity bypass this plan's Security review names.
  async resolveEntity(req: ResolveEntityRequest): Promise<ResolvedEntity[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      if ("id" in req.selector) {
        const { rows } = await client.query<ResolvedEntity>(RESOLVE_ENTITY_BY_ID_SQL, [
          req.tenantId,
          req.selector.id,
        ]);
        return filterEntitiesBySensitivity(rows, req.accessLevel);
      }

      const { rows } = await client.query<ResolvedEntity>(RESOLVE_ENTITY_BY_NAME_SQL, [
        req.tenantId,
        req.selector.name,
        req.selector.type ?? null,
      ]);
      return filterEntitiesBySensitivity(rows, req.accessLevel);
    });
  }

  // Layer 4, this stage: depth 1 is a PLAIN RELATIONAL entities/links lookup
  // (no GraphStore/AGE involved at all — plan-phase-5.md, this method's own
  // header comment above NEIGHBORS_DEPTH1_SQL). depth > 1 delegates entirely
  // to the injected GraphStore — this adapter never touches its own `pools`/
  // `tenantResolver` for that arm, mirroring how depth 1 never touches
  // GraphStore (each arm owns a disjoint code path, proven by
  // pg-index-query.test.ts's poisoned-dependency unit tests).
  async neighbors(req: NeighborsRequest): Promise<RelatedEdge[]> {
    if (req.depth > 1) {
      // asOf/includeExpired/recurringWindowsEnabled — closes the "temporal
      // hard-filtering at depth > 1" gap (age-graph-store.ts's `traverse`
      // own "TEMPORAL HARD FILTER" note): without these, depth>1 ignored
      // req.asOf/req.includeExpired entirely, unlike this same method's
      // depth-1 arm below (`passesHardFilters`).
      const nodes = await this.graphStore.traverse(
        req.entityID,
        req.depth,
        req.relFilter,
        req.accessLevel,
        req.asOf,
        req.includeExpired,
        this.recurringWindowsEnabled,
      );
      return nodes.map(mapGraphNodeToRelatedEdge);
    }

    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<NeighborRow>(NEIGHBORS_DEPTH1_SQL, [
        req.tenantId,
        req.entityID,
        req.relFilter && req.relFilter.length > 0 ? req.relFilter : null,
      ]);

      const edges: RelatedEdge[] = [];
      for (const row of rows) {
        const factContext = mapFactContextRow(row);
        if (!this.passesHardFilters(factContext, req)) {
          continue;
        }
        edges.push({
          entity: { id: row.entity_id, name: row.entity_name, type: row.entity_type },
          rel: row.rel,
          weight: Number(row.weight),
          pathDepth: 1,
          factContext,
        });
      }
      return edges;
    });
  }

  // Layer 4, this stage: real BATCHED lookup for `req.refs` in ONE call
  // (rule 12; RELATED_ENTITIES_FOR_SQL's own comment) — never N separate
  // queries for N refs. Empty `refs` short-circuits before acquiring a
  // connection, same convention as `searchCandidates`' source-type
  // short-circuit above.
  async relatedEntitiesFor(req: RelatedEntitiesForRequest): Promise<RelatedEntitiesForResult> {
    if (req.refs.length === 0) {
      return {};
    }

    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const { rows } = await client.query<RelatedEntityRow>(RELATED_ENTITIES_FOR_SQL, [
        req.tenantId,
        req.refs.map((ref) => ref.id),
        req.refs.map((ref) => ref.type),
        sensitivityRank(req.accessLevel),
        req.viewer,
        viewerGroupsParam(req.viewer, req.viewerGroups),
      ]);

      return groupRelatedEntitiesForResult(
        req.refs,
        rows.map((row) => ({
          refId: row.ref_id,
          entity: { id: row.entity_id, name: row.entity_name, type: row.entity_type },
          rel: row.rel,
        })),
      );
    });
  }

  // Inventory arm (Phase 6) — declared at freeze #4 (seam M), implemented
  // here. Real, paged, hard-filtered, UNRANKED enumeration queries — see the
  // block comment above LIST_DOCUMENTS_SQL for the per-table filter
  // rationale and the shared overfetch-by-one keyset scheme
  // (index-query-filters.ts#paginateRows).
  async listDocuments(req: ListReq): Promise<Page<DocumentSummary>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const afterID = req.cursor ? decodeListCursor(req.cursor) : null;
      const { rows } = await client.query<DocumentListRow>(LIST_DOCUMENTS_SQL, [
        req.tenantId,
        req.updatedSince ?? null,
        afterID,
        req.limit + 1,
        sensitivityRank(req.accessLevel),
        req.viewer,
        viewerGroupsParam(req.viewer, req.viewerGroups),
      ]);

      return paginateRows(rows, req.limit, (row) => ({
        id: row.id,
        title: row.title,
        source: row.source,
        updatedAt: toIso(row.updated_at),
      }));
    });
  }

  async listEntities(req: ListReq): Promise<Page<EntitySummary>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const afterID = req.cursor ? decodeListCursor(req.cursor) : null;
      const { rows } = await client.query<EntityListRow>(LIST_ENTITIES_SQL, [
        req.tenantId,
        req.updatedSince ?? null,
        afterID,
        req.limit + 1,
      ]);

      return paginateRows(rows, req.limit, (row) => ({ id: row.id, name: row.name, type: row.type }));
    });
  }

  async listSummaries(req: ListReq): Promise<Page<SummaryArtifactSummary>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const afterID = req.cursor ? decodeListCursor(req.cursor) : null;
      const { rows } = await client.query<SummaryListRow>(LIST_SUMMARIES_SQL, [
        req.tenantId,
        sensitivityRank(req.accessLevel),
        req.updatedSince ?? null,
        afterID,
        req.limit + 1,
      ]);

      return paginateRows(rows, req.limit, (row) => ({
        id: row.id,
        level: row.level,
        content: row.content,
        chunkIDs: row.chunk_ids,
      }));
    });
  }

  async listCommunities(req: ListReq): Promise<Page<CommunitySummary>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const afterID = req.cursor ? decodeListCursor(req.cursor) : null;
      const { rows } = await client.query<CommunityListRow>(LIST_COMMUNITIES_SQL, [
        req.tenantId,
        sensitivityRank(req.accessLevel),
        req.updatedSince ?? null,
        afterID,
        req.limit + 1,
      ]);

      return paginateRows(rows, req.limit, (row) => ({
        id: row.id,
        level: row.level,
        title: row.title,
        content: row.content,
        entityIDs: row.entity_ids,
      }));
    });
  }

  async listLinks(req: ListReq): Promise<Page<LinkSummary>> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, req.tenantId, async (client) => {
      const afterID = req.cursor ? decodeListCursor(req.cursor) : null;
      const { rows } = await client.query<LinkListRow>(LIST_LINKS_SQL, [
        req.tenantId,
        sensitivityRank(req.accessLevel),
        req.asOf,
        req.updatedSince ?? null,
        afterID,
        req.limit + 1,
        this.recurringWindowsEnabled,
        // $8 — asOf's month-day ordinal, precomputed once in JS (same
        // reasoning as searchCandidates' own $11).
        monthDayOrdinal(req.asOf),
      ]);

      return paginateRows(rows, req.limit, (row) => ({
        id: row.id,
        fromRef: { type: row.from_type, id: row.from_id },
        toRef: { type: row.to_type, id: row.to_id },
        rel: row.rel,
        weight: Number(row.weight),
        factContext: mapFactContextRow(row),
      }));
    });
  }
}

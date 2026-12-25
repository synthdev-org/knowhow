// Pure hard-filter/scoring logic backing IndexQuery's Postgres adapter
// (docs/plans/plan-phase-4.md "IndexQuery — indexing's read port": "hard
// filters applied here and only here"). Kept as plain, DB-free functions so
// each is unit-testable in isolation (rule-testing rule 1 — "new logic
// requires a unit test in the same change"; rule 4 — types indexing owns
// outright are exercised directly, not faked).
//
// `pg-index-query.ts` uses these two ways: `searchCandidates` re-expresses
// `sensitivityRank`'s ordering as an inline SQL CASE (a batched, pre-LIMIT
// filter has to run in SQL — see that file's doc comment for why), while
// `getDetail` calls `isSensitivityWithinAccess`/`isWithinTemporalWindow`
// directly in JS, since a single-ref lookup has no LIMIT budget to protect.
// Both paths implement the identical semantics documented here.

import type { EmbeddableSourceType, Page, Recurrence, ResolvedEntity, Sensitivity } from "./dtos.js";

const SENSITIVITY_RANK: Record<Sensitivity, number> = {
  public: 0,
  internal: 1,
  restricted: 2,
  confidential: 3,
};

/**
 * plan-rag-gaps-2026-12.md Phase 2 (INV-S5; spec-search.md 2026-12-25 amendment): the strict-scope qualifying rule, the JS
 * twin of the SQL predicate in `pg-index-query.ts` (`STRICT_SCOPE_FILTER_SQL`) and the oracle every `IndexQuery`
 * implementation is checked against. Equals "scopeMatch is not `other`" (search/domain/scope-match.ts, INV-S3/S4):
 * untagged (null or empty) qualifies; a hit with any `note:` tag qualifies only through a caller-held non-reserved
 * `note:` tag (never falls through to project tiers); otherwise `global`, or a caller-held `project:`/`group:` tag.
 */
export function qualifiesForStrictScope(hitScopes: readonly string[] | null, callerScopes: readonly string[]): boolean {
  if (hitScopes === null || hitScopes.length === 0) return true;
  if (hitScopes.some((tag) => tag.startsWith("note:"))) {
    return hitScopes.some((tag) => tag.startsWith("note:") && tag !== "note:_" && callerScopes.includes(tag));
  }
  return (
    hitScopes.includes("global") ||
    hitScopes.some((tag) => (tag.startsWith("project:") || tag.startsWith("group:")) && callerScopes.includes(tag))
  );
}

/** Higher = more restrictive (spec-fact-context.md axis 6's enum ordering). */
export function sensitivityRank(level: Sensitivity): number {
  return SENSITIVITY_RANK[level];
}

/**
 * Narrow-only hard filter (spec-fact-context.md axis 6; spec-search.md's
 * scoring-split table): a row is visible only when its sensitivity is no
 * MORE restrictive than the caller's accessLevel. Always enforced — no flag
 * disables it.
 */
export function isSensitivityWithinAccess(sensitivity: Sensitivity, accessLevel: Sensitivity): boolean {
  return sensitivityRank(sensitivity) <= sensitivityRank(accessLevel);
}

/**
 * Direct-entity-ref sensitivity hard filter (docs/plans/plan-code-ast-
 * analysis.md Phase 3, "Entity sensitivity enforcement"; this plan's own
 * Security review, "Sensitivity/access-level bypass via direct entity
 * resolution"). `entities` rows carry no `fact_context` row of their own
 * (0008_create_entities.sql), so unlike every other hard filter in this
 * file, this one reads a JSONB metadata KEY (`sourceSensitivity`,
 * `EntityExtractionEntityWrite.metadata`/`AgeGraphStore.upsertEntityRow`'s
 * merge) rather than a real `fact_context.sensitivity` column.
 *
 * Narrow-only, same semantics as `isSensitivityWithinAccess` above — but
 * BACKWARD-COMPATIBLE BY CONSTRUCTION: an entity whose metadata has no
 * `sourceSensitivity` key (every entity written before this phase, or one
 * from a non-AST source) is NEVER filtered, since there is nothing to
 * compare against. This is not a special-cased branch bolted on top of the
 * filter — it falls out of only ever narrowing when a real value is present.
 */
export function passesEntitySensitivity(entity: ResolvedEntity, accessLevel: Sensitivity): boolean {
  const sourceSensitivity = entity.metadata["sourceSensitivity"];
  if (typeof sourceSensitivity !== "string") {
    return true;
  }
  return isSensitivityWithinAccess(sourceSensitivity as Sensitivity, accessLevel);
}

/** Applies `passesEntitySensitivity` across a whole `resolveEntity` result
 * array — the JS-side half of the fix (the SQL-side half is the widened
 * `SELECT metadata` in `RESOLVE_ENTITY_BY_ID_SQL`/`RESOLVE_ENTITY_BY_NAME_SQL`,
 * pg-index-query.ts). Kept here, pure and DB-free, so it is unit-testable
 * against a fake `ResolvedEntity[]` fixture without a real Postgres call
 * (rule-testing rule 1). */
export function filterEntitiesBySensitivity(entities: readonly ResolvedEntity[], accessLevel: Sensitivity): ResolvedEntity[] {
  return entities.filter((entity) => passesEntitySensitivity(entity, accessLevel));
}

/**
 * Month-day ordinal (`month * 100 + day`), computed in UTC — Assumption A7
 * (docs/plans/plan-context-intelligence.md): leap-day-safe and parity-safe
 * BY CONSTRUCTION, since it never constructs a `Date` from (year, month,
 * day) parts (JS `Date` silently wraps a non-leap Feb 29 -> Mar 1; the SQL
 * twin's equivalent hazard is `make_date`, which THROWS for a non-leap Feb
 * 29 — a document-triggered search DoS). Both hazards are avoided by only
 * ever reading month/day OFF an already-valid parsed timestamp, never
 * building one. Feb 29 itself ordinal-compares fine (229) with no year
 * involved at all. UTC (not local time) so this matches the SQL twin's
 * `AT TIME ZONE 'UTC'` extraction exactly (pg-index-query.ts).
 *
 * Exported so `pg-index-query.ts` can also call this directly for its own
 * `asOf` value — computed ONCE in JS per query call and bound as a plain
 * integer parameter, rather than asking Postgres to re-derive the same
 * query-constant ordinal via `EXTRACT(...)` on every scanned row
 * (`fc.effective_from`/`fc.effective_until` still get their own per-row SQL
 * `EXTRACT`, since those genuinely vary per row — only `asOf` is
 * query-constant).
 */
export function monthDayOrdinal(iso: string): number {
  const d = new Date(iso);
  return (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/**
 * Annual recurring window (Decision D1, 2026-08-09,
 * docs/plans/plan-context-intelligence.md; spec-fact-context.md axis 2,
 * revised; Assumption A7): `effectiveFrom`/`effectiveUntil` are the ANCHOR
 * window (a specific year, but only its month-day span matters) — `asOf` is
 * in-window whenever its month-day ordinal falls inside the anchor's
 * month-day span in ANY year, wrap-around included for year-boundary spans
 * (e.g. Dec 20 -> Jan 5). The SQL twin (`pg-index-query.ts`) re-expresses
 * this identical ordinal-comparison logic; the JS/SQL parity integration
 * test is generated from one shared fixture table (A7) so an edit to either
 * side fails CI together.
 */
export function isWithinRecurringWindow(asOf: string, effectiveFrom: string, effectiveUntil: string): boolean {
  const asOfOrd = monthDayOrdinal(asOf);
  const fromOrd = monthDayOrdinal(effectiveFrom);
  const untilOrd = monthDayOrdinal(effectiveUntil);

  if (fromOrd <= untilOrd) {
    return asOfOrd >= fromOrd && asOfOrd <= untilOrd;
  }
  // Wrap-around span (e.g. Dec 20 -> Jan 5): in-window on either side of the
  // year boundary.
  return asOfOrd >= fromOrd || asOfOrd <= untilOrd;
}

/** Plain (non-recurring) fixed-window check — pre-D1 semantics, unchanged. */
function isWithinFixedWindow(asOfMs: number, effectiveFrom: string | null, effectiveUntil: string | null): boolean {
  if (effectiveFrom !== null && Date.parse(effectiveFrom) > asOfMs) {
    return false;
  }
  if (effectiveUntil !== null && Date.parse(effectiveUntil) < asOfMs) {
    return false;
  }
  return true;
}

/**
 * Temporal hard filter (spec-fact-context.md "Retrieval requirements"): a
 * fact whose `[effectiveFrom, effectiveUntil]` window excludes `asOf` is
 * excluded unless `includeExpired` (history questions — "what was the
 * December policy?"). Null bounds mean "no known start/end" — unbounded on
 * that side.
 *
 * `recurrence` (Decision D1): when `'annual'` AND both bounds are present,
 * delegates to `isWithinRecurringWindow` instead of the plain fixed-window
 * check — out-of-season is excluded exactly like expired, in every year.
 * A9's kill switch is NOT read here (this function stays a pure domain
 * function with no config/env access, architecture rule 2/4) — the CALLER
 * decides whether to pass the row's real `recurrence` or `null`, based on
 * `INDEXING_RECURRING_WINDOWS`; passing `null` here reproduces pre-D1
 * fixed-window behavior exactly (flag-off fallback).
 *
 * `includePastExpired` (Assumption A8.1, plumbed here so the pure function
 * already supports it — WP5 wires a caller that actually sets it true, from
 * inferred query-context "historical" intent): a narrower bypass than
 * `includeExpired` — admits a fact whose window has already ended but NEVER
 * one that isn't yet effective. For a recurring fact, "past-expired" is
 * simply out-of-season (symmetric — a recurring window has no future/past
 * direction, so out-of-season is the whole story); for a plain window, it
 * excludes only the not-yet-effective case (`effectiveFrom > asOf`).
 */
export function isWithinTemporalWindow(
  asOf: string,
  effectiveFrom: string | null,
  effectiveUntil: string | null,
  includeExpired: boolean,
  recurrence?: Recurrence | null,
  includePastExpired?: boolean,
): boolean {
  if (includeExpired) {
    return true;
  }

  const asOfMs = Date.parse(asOf);
  // Computed ONCE as a possibly-null pair (not a separately-duplicated
  // condition) so both `isRecurring` below AND the narrowed
  // effectiveFrom/effectiveUntil access in `inWindow` come from the SAME
  // check — TypeScript narrows through the ternary on `recurringWindow`
  // itself, so there is no second place this condition needs to stay in
  // sync with.
  const recurringWindow =
    recurrence === "annual" && effectiveFrom !== null && effectiveUntil !== null
      ? { effectiveFrom, effectiveUntil }
      : null;
  const isRecurring = recurringWindow !== null;
  const inWindow = recurringWindow
    ? isWithinRecurringWindow(asOf, recurringWindow.effectiveFrom, recurringWindow.effectiveUntil)
    : isWithinFixedWindow(asOfMs, effectiveFrom, effectiveUntil);

  if (inWindow) {
    return true;
  }

  if (includePastExpired) {
    const notYetEffective = !isRecurring && effectiveFrom !== null && Date.parse(effectiveFrom) > asOfMs;
    return !notYetEffective;
  }

  return false;
}

/**
 * Phase-4 scope narrowing (plan-phase-4.md seam issue 1; spec-indexing.md
 * "Retrieval interplay" degrade-to-empty rule): only `chunk` has any backing
 * data this phase (documents/chunks/embeddings/fact_context are Phase 2's
 * MVP schema; propositions/summaries/communities ship in Phase 5).
 * Requesting an unsupported type is not an error — it simply contributes no
 * candidates, exactly like any layer with no data yet.
 */
export function selectSupportedSourceTypes(
  requested: readonly EmbeddableSourceType[],
  supported: readonly EmbeddableSourceType[],
): EmbeddableSourceType[] {
  return requested.filter((type) => supported.includes(type));
}

/**
 * `baseScore`'s only contractual property (spec-search.md decision 15):
 * monotone, higher = more relevant. This phase computes it as
 * `1 - cosine_distance` from pgvector's `<=>` operator (distance range
 * [0, 2], so score range [-1, 1]) — the exact mechanism is indexing's own
 * opaque internal decision; this function exists purely so that property is
 * unit-testable in isolation from SQL/Postgres.
 */
export function baseScoreFromCosineDistance(distance: number): number {
  return 1 - distance;
}

/**
 * Layer 1's chunk-level summary (`chunks.metadata.summary`) — free, already
 * computed by an earlier phase, passed through verbatim. Kept here (not
 * inline in `pg-index-query.ts`) so its null/missing-key/non-string branches
 * are unit-testable without a Postgres fixture (rule-testing rule 1 — "new
 * logic requires a unit test in the same change"; rule 9 — edge cases belong
 * at the cheapest layer that can exercise them).
 */
export function readSummary(metadata: Record<string, unknown> | null): string | null {
  const summary = metadata?.["summary"];
  return typeof summary === "string" ? summary : null;
}

// ---------------------------------------------------------------------------
// Inventory arm (Phase 6) — pure keyset-pagination helpers backing
// `PgIndexQuery`'s five `list*` methods. This is indexing's OWN pagination
// scheme, distinct from search/'s vector-carrying opaque cursor
// (search/domain/cursor.ts) — the inventory arm is a plain, deterministic
// enumeration (no vector, no re-plan hazard), so it needs none of that
// scheme's machinery. JUDGMENT CALL: keyset on `id ASC` — every `list*`
// table's primary key is a `gen_random_uuid()` UUID with no other single
// column that is both present on every row and safe to sort by across every
// one of the five tables (documents/entities have no cross-table-comparable
// "insertion order" column, and summaries/communities/links only ever exist
// per-tenant). `id ASC` gives a total, stable order for keyset continuation —
// NOT a chronological one, but the port's contract only ever promised a
// *consistent* enumeration (spec-search.md "Inventory port"), never a sorted
// one. The cursor itself is the opaque base64 of the last page's row `id` —
// "opaque" per Page<T>'s own contract (a consumer must never parse it), not a
// security boundary (mirrors search/'s cursor's own "opaque-but-not-
// adversarial" framing). A malformed cursor is not given a typed error here
// (unlike search/'s InvalidCursorError) — it fails naturally at the `::uuid`
// SQL cast in the adapter's query, since the inventory arm's contract
// (spec-search.md/spec-indexing.md) defines no distinct error shape for a
// bad cursor, only for filtered-out rows ("no distinct error").
export function encodeListCursor(id: string): string {
  return Buffer.from(id, "utf8").toString("base64");
}

export function decodeListCursor(cursor: string): string {
  return Buffer.from(cursor, "base64").toString("utf8");
}

/**
 * Fetches `limit + 1` rows (the adapter's job) then trims back to `limit`
 * here, turning the presence of that extra row into `nextCursor` — the
 * standard "overfetch by one" keyset-pagination trick, kept as one pure,
 * unit-testable function so every `list*` method applies it identically
 * (rule-testing rule 1 — new logic gets a unit test in the same change).
 */
export function paginateRows<Row extends { id: string }, T>(
  rows: readonly Row[],
  limit: number,
  mapRow: (row: Row) => T,
): Page<T> {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const page: Page<T> = { items: pageRows.map(mapRow) };
  if (hasMore) {
    page.nextCursor = encodeListCursor(pageRows[pageRows.length - 1]!.id);
  }
  return page;
}

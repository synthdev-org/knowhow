// Pure cypher-query-construction + agtype-parsing helpers for the AGE
// `GraphStore` adapter (age-graph-store.ts). Split out from the adapter
// class so this string/parsing logic — the part with real branches and edge
// cases — is exercised directly in unit tests against fixed input/output,
// with NO real AGE connection involved (rule-testing rule 4/7: "if nothing
// real is involved, it's a unit test, not integration"). Everything AGE- or
// `ag_catalog`-specific stays inside this directory (architecture rule 14 /
// this stage's "GraphStore containment" instruction) — this file and
// age-graph-store.ts are the ONLY two files in the repo allowed to reference
// AGE cypher syntax or the `cypher()` function.

/** A defensive upper bound on multi-hop traversal depth. AGE's (openCypher)
 * variable-length relationship pattern (`*1..N`) requires `N` to be a
 * LITERAL integer in the query text, not a bind parameter — there is no
 * portable way to parameterize a pattern's range bound the way `$1`
 * parameterizes a value. `validatedDepthBound` is therefore the ONE place in
 * this adapter allowed to interpolate caller-supplied input directly into a
 * query string, and only AFTER this check passes (never a bare string
 * concat of unvalidated input — the same discipline the rest of this
 * package's SQL applies via bind parameters, applied here via strict
 * validation instead, since AGE gives no bind-parameter option at this
 * syntax position). */
export const MAX_TRAVERSAL_DEPTH = 5;

export class InvalidTraversalDepthError extends Error {
  constructor(readonly depth: number) {
    super(
      `indexing/adapters/age: traversal depth must be an integer in [1, ${MAX_TRAVERSAL_DEPTH}], got ${JSON.stringify(depth)}`,
    );
    this.name = "InvalidTraversalDepthError";
  }
}

export function validatedDepthBound(depth: number): number {
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_TRAVERSAL_DEPTH) {
    throw new InvalidTraversalDepthError(depth);
  }
  return depth;
}

/**
 * Serializes a plain params object to the JSON text AGE's `cypher()`
 * function's third (optional) argument accepts — agtype's text input format
 * is a documented superset of JSON, so a bind parameter carrying this text,
 * cast to `agtype` in the surrounding SQL (`$1::agtype`), is how every
 * parameterized value reaches a cypher query body in this adapter (as
 * `$paramName` references inside the `$$ ... $$` query text) — never
 * string-interpolated directly, which would be a cypher-injection risk
 * given entity `name`s originate from LLM-processed, ultimately
 * untrusted, document content.
 */
export function cypherParams(params: Record<string, unknown>): string {
  return JSON.stringify(params);
}

/**
 * Parses one column of an AGE cypher result row back into a plain JS value.
 * `node-pg` has no type mapping for the custom `agtype` OID (the same
 * situation `embedding-row.ts`'s `parseVectorLiteral` documents for
 * pgvector's `vector` column), so every column of a `cypher(...)  AS (col
 * agtype, ...)` result comes back as agtype's raw text serialization —
 * scalars serialize as JSON-ish text (a quoted string for a string value, a
 * bare number, `true`/`false`, or `null`), so parsing as JSON first and
 * falling back to the raw text is the documented-safe general strategy.
 * UNVERIFIED against a live AGE instance (this stage did not run one — see
 * this stage's report) — the integration suite is what actually proves this
 * against real AGE 1.6.0-rc0 output.
 */
export function parseAgtypeScalar(raw: unknown): unknown {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

export function parseAgtypeString(raw: unknown): string {
  const value = parseAgtypeScalar(raw);
  return typeof value === "string" ? value : String(value);
}

export function parseAgtypeNumber(raw: unknown): number {
  const value = parseAgtypeScalar(raw);
  return typeof value === "number" ? value : Number(value);
}

export function parseAgtypeStringArray(raw: unknown): string[] {
  const value = parseAgtypeScalar(raw);
  return Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : String(v))) : [];
}

/**
 * `relationships(p)`'s raw agtype text serializes as a JSON-ARRAY-LIKE
 * string with a `::edge` type-annotation suffix appended after each
 * element's closing brace (confirmed by running this adapter's integration
 * suite against real AGE 1.6.0-rc0 — e.g.
 * `[{"id": ..., "properties": {"rel": "calls", ...}}::edge]`) — NOT valid
 * JSON as-is, so a bare `JSON.parse` throws. Stripping the `::edge`/
 * `::vertex`/`::path` composite-type suffixes AGE appends turns it into
 * plain JSON `JSON.parse` can consume directly. Exported (not just used
 * inline) because `parseAgtypeEdgeRels` below is the only consumer today,
 * but any future composite-type column this adapter starts reading (a
 * node/path column, not just an edge list) needs the exact same fix.
 */
export function stripAgtypeTypeAnnotations(raw: string): string {
  return raw.replace(/::(edge|vertex|path)\b/g, "");
}

/**
 * Parses `relationships(p)`'s raw agtype text into the `rel` property of
 * each edge, in path order. AGE's grammar (as of 1.6.0-rc0, confirmed by
 * running this adapter's integration suite) has no `ALL()`/`ANY()`
 * predicate-function support and a broken property-access-inside-a-
 * list-comprehension case (`[r IN relationships(p) | r.rel]` fails to
 * parse/execute) — see age-graph-store.ts's `traverse` doc comment for the
 * full writeup of why `rel`-per-hop filtering therefore happens HERE, in
 * plain JS, against the whole edge-object list, rather than inside the
 * cypher query itself.
 */
export function parseAgtypeEdgeRels(raw: unknown): string[] {
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(stripAgtypeTypeAnnotations(raw));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((edge) => {
      const rel = (edge as { properties?: { rel?: unknown } } | null)?.properties?.rel;
      return typeof rel === "string" ? rel : String(rel ?? "");
    });
  } catch {
    return [];
  }
}

/** A `sensitivity_rank` value missing from an edge's properties (an edge
 * mirrored before this property existed, or any other malformed/absent
 * case) MUST NOT be read as "unrestricted" — that would silently reopen the
 * exact bypass this parser exists to close. `age-graph-store.ts`'s
 * `traverse` treats this sentinel as "more restrictive than every real
 * `Sensitivity` value" (`sensitivityRank`'s range is 0-3), so a hop with no
 * recorded sensitivity is excluded from any accessLevel until the next
 * `upsertEntities` mirror pass writes the property. */
export const MISSING_EDGE_SENSITIVITY_RANK = Number.POSITIVE_INFINITY;

/**
 * Parses `relationships(p)`'s raw agtype text into each edge's
 * `sensitivity_rank` property, in path order — the per-hop counterpart to
 * `parseAgtypeEdgeRels` above, read from the SAME already-fetched
 * `relationships(p)` column (no second query, no cypher-side predicate —
 * this file's header comment on why per-hop filtering happens in JS applies
 * identically here). `age-graph-store.ts`'s `traverse` rejects a whole path
 * the moment any one hop's rank exceeds the caller's `accessLevel`.
 */
export function parseAgtypeEdgeSensitivityRanks(raw: unknown): number[] {
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(stripAgtypeTypeAnnotations(raw));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((edge) => {
      const rank = (edge as { properties?: { sensitivity_rank?: unknown } } | null)?.properties?.sensitivity_rank;
      return typeof rank === "number" && Number.isFinite(rank) ? rank : MISSING_EDGE_SENSITIVITY_RANK;
    });
  } catch {
    return [];
  }
}

/** One hop's mirrored temporal-window properties, read back by
 * `age-graph-store.ts`'s `traverse` per-hop temporal hard filter (the
 * depth>1 counterpart of `isWithinTemporalWindow`, `domain/
 * index-query-filters.ts`, which depth-1's `passesHardFilters` already
 * applies). */
export interface AgtypeEdgeTemporalWindow {
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  recurrence: "annual" | null;
}

/**
 * Parses `relationships(p)`'s raw agtype text into each edge's
 * `effective_from`/`effective_until`/`recurrence` properties, in path
 * order — the per-hop counterpart to `parseAgtypeEdgeSensitivityRanks`
 * above, read from the SAME already-fetched `relationships(p)` column (no
 * second query). Unlike a missing `sensitivity_rank` (which must fail
 * closed — `MISSING_EDGE_SENSITIVITY_RANK`), a missing/non-string
 * `effective_from`/`effective_until` defaults to `null`: `null` already
 * means "no known bound" everywhere else this schema uses it
 * (`fact_context.effective_from`/`effective_until` are nullable columns),
 * so an edge mirrored before this property existed is correctly treated as
 * unbounded/always-in-window, not excluded — there is no bypass risk
 * symmetrical to the sensitivity case, since an absent bound was never a
 * MORE permissive value than a real one to begin with.
 */
export function parseAgtypeEdgeTemporalWindows(raw: unknown): AgtypeEdgeTemporalWindow[] {
  if (typeof raw !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(stripAgtypeTypeAnnotations(raw));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.map((edge) => {
      const props = (
        edge as {
          properties?: { effective_from?: unknown; effective_until?: unknown; recurrence?: unknown };
        } | null
      )?.properties;
      return {
        effectiveFrom: typeof props?.effective_from === "string" ? props.effective_from : null,
        effectiveUntil: typeof props?.effective_until === "string" ? props.effective_until : null,
        recurrence: props?.recurrence === "annual" ? "annual" : null,
      };
    });
  } catch {
    return [];
  }
}

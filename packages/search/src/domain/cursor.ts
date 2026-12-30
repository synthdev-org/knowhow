// Vector-carrying opaque cursor codec (spec-search.md "Pagination";
// docs/plans/plan-phase-4.md "D. Cursor pagination"). Pure, no I/O — encoding
// is a value transformation; `node:crypto`'s `createHash`/hashing helpers are
// a language/runtime primitive, not the "infrastructure" architecture rule 2
// lists (DB, HTTP, queue, filesystem, vendor SDKs) — same judgment call
// already made for identity/domain/hash-token.ts's SHA-256 use.
//
// Shape: opaque base64 of { v:1, vector:<f32[384] packed>, filterHash,
// after:{score, ref} }.
//   - `vector` — packed as 384 little-endian float32s so pages 2+ skip
//     planning/embedding entirely (same vector, no re-plan, no repeated LLM
//     cost) — this is what keeps a HyDE-derived vector stable across pages
//     despite HyDE's own non-determinism.
//   - `after` — keyset continuation on RankingPolicy's deterministic total
//     order (score desc, ref asc), NOT an offset.
//   - `filterHash` — SHA-256 over a canonical (stable key-ordered)
//     serialization of EXACTLY the hard-filter-relevant QueryContext fields
//     (HardFilterContext, query-context.ts) and nothing else. `tenantId` IS
//     included (defense in depth — a cursor minted under one tenant must
//     never replay under another); scopes/environment/region are
//     DELIBERATELY excluded (ranking signals, not hard filters), so they
//     never invalidate a cursor.
//
// A malformed/tampered cursor, or one whose filterHash doesn't match the
// current request's hard-filter context, is a typed InvalidCursorError —
// NEVER a thrown/uncaught crash, NEVER a silent restart to page 1 (a silent
// restart corrupts an agent loop that's iterating pages). `mcp-server/`'s
// mapping of this to the wire-level INVALID_ARGUMENT error code is a later,
// out-of-scope stage's job — this module only ever throws this one typed
// error, never lets a raw parse exception escape.
import { createHash } from "node:crypto";

import { MAX_QUERY_REWRITES } from "@knowhow/enrichment";
import { lengthPrefixed } from "@knowhow/framing";

import { type HardFilterContext, STRICT_SCOPE_MAX_ENTRIES, STRICT_SCOPE_MAX_LENGTH } from "./query-context.js";
import type { Ref } from "./ranking-policy.js";

export const CURSOR_VECTOR_DIMENSIONS = 384;

export interface CursorAfter {
  score: number;
  ref: Ref;
}

export interface DecodedCursor {
  vector: number[];
  filterHash: string;
  after: CursorAfter;
  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A8.4) — the resolved past-only temporal widening, carried on
  // the cursor at mint time and reused verbatim on continuation pages
  // instead of being re-inferred. Always a definite boolean here (never
  // `undefined`) — absent on the wire payload decodes to `false`
  // ("absent-field compatibility": a cursor minted before this field
  // existed continues to mean "no widening", today's exact behavior).
  includePastExpired: boolean;
  // Decision D3 (Assumption A8) — the resolved caller-or-inferred
  // `components` ranking signal, carried on the cursor at mint time and
  // reused verbatim on continuation pages instead of being re-inferred or
  // silently dropped back to the caller's own (possibly narrower) value.
  // Unlike `includePastExpired` this is a RANKING signal, not a hard
  // filter (same "ranking signals never invalidate a cursor" reasoning as
  // scopes/environment/region above), so it is carried in the payload but
  // deliberately excluded from `computeFilterHash`. `undefined` here means
  // "nothing was cursor-carried" (a pre-this-field cursor, or a mint that
  // had no components at all) — the caller falls back to its own
  // `queryContext.components`, exactly today's page-1 default.
  components: string[] | undefined;
  // Whether `components` above came from inference rather than the caller
  // at mint time — the observability twin of `includePastExpired`, carried
  // the same way so a continuation page's `SearchResult.plan.inference`
  // reports the SAME effective value page 1 did, not a stale re-derivation.
  // Always a definite boolean (never `undefined`) — same absent-field
  // compatibility as `includePastExpired`.
  componentsInferred: boolean;
  // Whether stage 4.5 (Rerank) actually applied a blended score to `after`
  // at mint time (docs/plans/plan-cross-encoder-reranking.md Phase 3/4).
  // `after.score` lives in a DIFFERENT numeric scale depending on this: the
  // blended (post-rerank) scale when `true`, the plain RankingPolicy scale
  // (stage 4, "disabled" and "fallback" share this same scale) when `false`.
  // Reranking is an I/O port call that can independently succeed or fall
  // back on EVERY page (timeout, concurrency cap, thrown error) — search.ts
  // compares this against the CURRENT page's own rerank outcome and rejects
  // the cursor (rather than silently comparing across two different scales)
  // the moment they diverge. Always a definite boolean (never `undefined`)
  // — same absent-field compatibility as `includePastExpired`.
  rerankApplied: boolean;
  // The `SEARCH_RERANK_TOP_N` window size stage 4.5 actually used to produce
  // `after.score`'s blended scale, carried ONLY when `rerankApplied` is
  // `true` (code-review finding, fixed 2026-08-13: `rerankApplied` alone
  // pins the SCALE FAMILY — blended vs plain — but not WHICH blended scale,
  // since a smaller/larger top-N window blends a different subset of
  // candidates into a different resulting order). A config change or rolling
  // deploy that shifts `SEARCH_RERANK_TOP_N` between this cursor's mint and
  // its continuation would otherwise pass `rerankApplied`'s check (both
  // pages say "applied") while still comparing scores from two different
  // windows. `undefined` here means "nothing carried" (rerank was not
  // applied at mint, or a pre-this-field cursor) — same absent-field
  // compatibility convention as `components`.
  rerankTopN: number | undefined;
  // SHA-256 hex digest of the exact query string that minted this cursor
  // (code-review finding: stage 4.5's cross-encoder reranker is a
  // query-conditioned scorer re-run on EVERY page against whatever `query`
  // string the CURRENT call passes — see `execute`'s stage 4.5 comment —
  // but nothing previously pinned that string across pages the way `vector`
  // and `filterHash` pin the embedding/hard-filter context. A caller that
  // sends a different (rephrased/edited) query alongside an otherwise-valid
  // cursor gets a silently re-scored candidate order: `isAfterMarker`'s
  // keyset walk can then either repeat an already-shown result or skip a
  // now-top-ranked one forever, with no error. `undefined` means "nothing
  // carried" (a pre-this-field cursor) — same absent-field compatibility
  // convention as `components`/`rerankTopN` above, so an in-flight
  // pagination session across the deploy that adds this field isn't broken.
  queryHash: string | undefined;
  // plan-workstream-6.md D3/D6 — the retrieval route page 1 actually used,
  // carried in the trailing extension section so a continuation derives its
  // overfetch tuple from the cursor, never from the (possibly since-flipped)
  // SEARCH_ADAPTIVE_ROUTING switch. `undefined` = standard (also every
  // pre-extension cursor).
  route: CursorRoute | undefined;
  // plan-workstream-6.md D6 — the multi-query rewrite TEXTS page 1 actually
  // used (re-embedded on continuation, never vectors). `[]` = none/absent.
  rewrites: string[];
}

/** Per-rewrite length bound (A4/D6), in JS string characters. */
export const CURSOR_MAX_REWRITE_CHARS = 300;

/** The only route worth carrying: "standard"/"complex" use today's pool. */
export type CursorRoute = "lookup";

/** Upper bound on the trailing extension section's byte length (D6). */
// Worst case: MAX_QUERY_REWRITES x 300 chars x 6 bytes (JSON \u00XX escape) + keys.
const CURSOR_EXT_MAX_BYTES = 6144;

/**
 * Closed enum for `search_cursor_rejected_total{reason}`: separates "a deploy
 * or config flip invalidated in-flight cursors" (filter_hash / rerank_*) from
 * "client sent garbage" (malformed) — the message text can't be a label.
 */
export type CursorRejectionReason = "filter_hash" | "rerank_scale" | "rerank_window" | "query" | "malformed";

export class InvalidCursorError extends Error {
  constructor(
    reason: string,
    readonly rejection: CursorRejectionReason = "malformed",
  ) {
    super(`invalid or tampered cursor: ${reason}`);
    this.name = "InvalidCursorError";
  }
}

// Companion check to `DecodedCursor.rerankApplied` (see that field's own doc
// comment for why `after.score` lives in a different numeric scale
// depending on it). Unlike `filterHash`, this can't be folded into
// `decodeCursorForContext` itself — reranking is stage 4.5 of the search
// pipeline, so "this page's actual rerank outcome" doesn't exist yet at
// cursor-decode time. Living here instead of as an inline if/throw at
// search.ts's own call site (code-review finding, fixed 2026-08-13) keeps
// this one rejection's reasoning in one place rather than inlined at its
// single call site. NOTE: this function itself is hardcoded to the
// `rerankApplied` pair (both the parameter names and the thrown message)
// — a future scale-dependent cursor field needs its own sibling function
// with the same shape, not a call into this one (code-review finding, fixed
// 2026-08-13: an earlier version of this comment overclaimed that a future
// field would reuse this function directly).
export function assertRerankScaleConsistent(
  cursorRerankApplied: boolean | undefined,
  actualRerankApplied: boolean,
): void {
  if (cursorRerankApplied !== undefined && cursorRerankApplied !== actualRerankApplied) {
    throw new InvalidCursorError(
      `rerank outcome mismatch: cursor was minted while reranking was ${cursorRerankApplied ? "applied" : "not applied"}, but this page's reranking ${actualRerankApplied ? "applied" : "did not apply"} — continuing would compare scores from two different scales`,
      "rerank_scale",
    );
  }
}

// Sibling to `assertRerankScaleConsistent` above, not an extension of it —
// see that function's own doc comment on why a future scale-dependent
// cursor field gets its own function rather than a shared one (code-review
// finding, fixed 2026-08-13). Call this ONLY after
// `assertRerankScaleConsistent` has already passed and the current page
// actually applied reranking — `rerankTopN` has no bearing on the plain
// (stage-4) scale, so a page that stayed unblended on both sides has
// nothing here worth comparing.
export function assertRerankWindowConsistent(
  cursorRerankTopN: number | undefined,
  actualRerankTopN: number,
): void {
  if (cursorRerankTopN !== undefined && cursorRerankTopN !== actualRerankTopN) {
    throw new InvalidCursorError(
      `rerank window mismatch: cursor was minted with a rerankTopN of ${cursorRerankTopN}, but this page's rerankTopN is ${actualRerankTopN} — continuing would compare scores from two different blended scales`,
      "rerank_window",
    );
  }
}

// Sibling to `assertRerankScaleConsistent`/`assertRerankWindowConsistent`
// above (same "own function, not a shared one" reasoning) — rejects a
// continuation page whose query text doesn't match the one that minted the
// cursor. See `DecodedCursor.queryHash`'s own doc comment for why this
// matters: without it, a caller resending a different query alongside a
// valid cursor gets a silently re-scored candidate order from stage 4.5's
// query-conditioned reranker.
export function assertQueryConsistent(cursorQueryHash: string | undefined, actualQueryHash: string): void {
  if (cursorQueryHash !== undefined && cursorQueryHash !== actualQueryHash) {
    throw new InvalidCursorError(
      "query mismatch: cursor was minted for a different query text — continuing would silently re-score candidates against a different query, duplicating or skipping results",
      "query",
    );
  }
}

// SHA-256 hex digest of the raw query string — deliberately hashed rather
// than carried verbatim (unlike `after`) so an arbitrarily long query never
// inflates cursor size, mirroring `filterHash`'s own hash-not-payload
// choice for the same reason.
export function computeQueryHash(query: string): string {
  return createHash("sha256").update(query, "utf8").digest("hex");
}

// Canonical (stable key-ordered) serialization over HardFilterContext's
// hard-filter fields — pinning the field set and the hash function is what
// makes the "context-mismatch rejection" unit test deterministic
// (docs/plans/plan-phase-4.md "D. Cursor pagination"). `includePastExpired`
// (Decision D3, Assumption A8.4) is the sixth hashed field, but
// SERIALIZED-ONLY-WHEN-TRUE (omit-when-false) — every existing request and
// every pre-2026-08-09 cursor (which never sets it) hashes byte-identically
// to before this field existed; only a request that actually resolves the
// widening to `true` produces a different hash input. `sourceTypes`
// (plan-workstream-4.md A12) follows the same omit-when-default rule: present
// only when the effective set differs from the default.
export function computeFilterHash(context: HardFilterContext): string {
  const canonical: Record<string, unknown> = {
    accessLevel: context.accessLevel,
    asOf: context.asOf,
    includeExpired: context.includeExpired,
    includeSuperseded: context.includeSuperseded,
    tenantId: context.tenantId,
  };
  if (context.includePastExpired) {
    canonical.includePastExpired = true;
  }
  // plan-workstream-4.md A12 — appended AFTER includePastExpired (JSON.stringify
  // is key-order dependent); serialized whenever present, sorted and
  // de-duplicated. Callers leave it undefined for the default set.
  if (context.sourceTypes !== undefined) {
    canonical.sourceTypes = [...new Set(context.sourceTypes)].sort();
  }
  // plan-rag-gaps-2026-12.md Phase 2 (INV-S6) — appended LAST, serialized ONLY when strict, so every non-strict cursor
  // hashes byte-identically. Sorted/de-duplicated; size-bounded so a hostile scope set cannot inflate the hash input.
  if (context.strictScopes !== undefined) {
    const unique = [...new Set(context.strictScopes)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (unique.length > STRICT_SCOPE_MAX_ENTRIES || unique.some((tag) => tag.length > STRICT_SCOPE_MAX_LENGTH)) {
      throw new RangeError("strict scope set exceeds its size bounds");
    }
    canonical.strictScopes = unique;
  }
  // spec-shared-memory.md R8 — appended after strictScopes, only for a real viewer, so viewer-less hashes are unchanged.
  if (context.viewer != null) {
    canonical.viewer = context.viewer;
    // plan-memory-groups.md D1: a cursor is bound to the group set that minted it, so a membership change invalidates it (INV: no cross-viewer cursor).
    if (context.viewerGroups !== undefined && context.viewerGroups.length > 0) {
      canonical.viewerGroups = [...new Set(context.viewerGroups)].sort();
    }
  }
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function packVector(vector: number[]): Buffer {
  if (vector.length !== CURSOR_VECTOR_DIMENSIONS) {
    throw new InvalidCursorError(
      `vector must be exactly ${CURSOR_VECTOR_DIMENSIONS} dimensions, got ${vector.length}`,
    );
  }
  const buffer = Buffer.alloc(CURSOR_VECTOR_DIMENSIONS * 4);
  for (let i = 0; i < CURSOR_VECTOR_DIMENSIONS; i++) {
    buffer.writeFloatLE(vector[i], i * 4);
  }
  return buffer;
}

function unpackVector(buffer: Buffer): number[] {
  if (buffer.length !== CURSOR_VECTOR_DIMENSIONS * 4) {
    throw new InvalidCursorError(
      `packed vector must be exactly ${CURSOR_VECTOR_DIMENSIONS * 4} bytes, got ${buffer.length}`,
    );
  }
  const vector: number[] = new Array(CURSOR_VECTOR_DIMENSIONS);
  for (let i = 0; i < CURSOR_VECTOR_DIMENSIONS; i++) {
    const value = buffer.readFloatLE(i * 4);
    // A forged-but-checksum-valid NaN/Infinity would reach pgvector as a query vector.
    if (!Number.isFinite(value)) {
      throw new InvalidCursorError(`packed vector has a non-finite component at index ${i}`);
    }
    vector[i] = value;
  }
  return vector;
}

// 8-byte integrity checksum over the whole (metadata + vector) payload — not
// a security signature (no secret key; this is an opaque-but-not-adversarial
// cursor, per spec-search.md), just corruption/tamper DETECTION so that
// flipping any single byte anywhere in the cursor (including inside the
// packed vector, which has no other internal structure to validate against)
// is caught deterministically rather than silently decoding into a
// different, wrong vector.
function checksumOf(payload: Buffer): Buffer {
  return createHash("sha256").update(payload).digest().subarray(0, 8);
}

// Every field below is OPTIONAL and omitted from the payload entirely when
// false/absent/empty (mirroring `computeFilterHash`'s own omit-when-false
// rule for `includePastExpired`), so a mint call that sets none of them
// produces a byte-identical cursor to before any of these fields existed.
export interface EncodeCursorOptions {
  /** Decision D3, Assumption A8.4. */
  includePastExpired?: boolean;
  /** Decision D3, Assumption A8. */
  components?: string[];
  /** Decision D3, Assumption A8 — the observability twin of `components` above. */
  componentsInferred?: boolean;
  /** docs/plans/plan-cross-encoder-reranking.md Phase 3/4. */
  rerankApplied?: boolean;
  /** The window size behind `rerankApplied`'s blended scale — only meaningful
   * (and only ever passed) alongside `rerankApplied: true` (code-review
   * finding, fixed 2026-08-13). See `DecodedCursor.rerankTopN`'s own doc
   * comment for why `rerankApplied` alone isn't enough to pin the scale. */
  rerankTopN?: number;
  /** `DecodedCursor.queryHash`'s own doc comment — the mint-time query's `computeQueryHash` digest. */
  queryHash?: string;
  /** plan-workstream-6.md D3/D6 — written to the trailing `ext` section, omitted when absent. */
  route?: CursorRoute;
  /** plan-workstream-6.md D6 — trailing `ext` section; omitted when empty. */
  rewrites?: string[];
}

// A 4th positional param here previously grew to 7, ending in three adjacent
// same-typed optional booleans (`includePastExpired`/`componentsInferred`/
// `rerankApplied`, with `components` — a string array, not a boolean —
// sandwiched between the first and the other two) with no compiler
// protection against transposition at this function's one call site
// (search.ts's `execute`) — plan-audit finding, fixed 2026-08-13. Named
// fields on `options` make a future reorder/insertion a compile error at the
// call site instead of a silently-swapped cursor field.
export function encodeCursor(
  vector: number[],
  filterHash: string,
  after: CursorAfter,
  options: EncodeCursorOptions = {},
): string {
  const { includePastExpired, components, componentsInferred, rerankApplied, rerankTopN, queryHash, route, rewrites } = options;
  const vectorBuffer = packVector(vector);
  const meta: Record<string, unknown> = { v: 1, filterHash, after };
  if (queryHash !== undefined) {
    meta.queryHash = queryHash;
  }
  if (includePastExpired) {
    meta.includePastExpired = true;
  }
  if (components !== undefined && components.length > 0) {
    meta.components = components;
  }
  if (componentsInferred) {
    meta.componentsInferred = true;
  }
  if (rerankApplied) {
    meta.rerankApplied = true;
    if (rerankTopN !== undefined) {
      meta.rerankTopN = rerankTopN;
    }
  }
  // Extension bytes trail the vector (D6): an older replica's exact
  // vector-length check then rejects the cursor loudly instead of silently
  // ignoring an unknown meta key and serving a shifted page.
  let extBuffer = Buffer.alloc(0);
  const hasRewrites = rewrites !== undefined && rewrites.length > 0;
  if (route !== undefined || hasRewrites) {
    extBuffer = Buffer.from(
      JSON.stringify({ ...(route !== undefined ? { route } : {}), ...(hasRewrites ? { rewrites } : {}) }),
      "utf8",
    );
    meta.ext = extBuffer.length;
  }
  const metaBuffer = Buffer.from(JSON.stringify(meta), "utf8");
  const payload = Buffer.concat([lengthPrefixed(metaBuffer), vectorBuffer, extBuffer]);
  const combined = Buffer.concat([checksumOf(payload), payload]);
  return combined.toString("base64");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertValidAfter(value: unknown): asserts value is CursorAfter {
  if (!isPlainObject(value) || typeof value.score !== "number") {
    throw new InvalidCursorError("after.score missing or not a number");
  }
  const ref = value.ref;
  if (!isPlainObject(ref) || typeof ref.type !== "string" || typeof ref.id !== "string") {
    throw new InvalidCursorError("after.ref missing or malformed");
  }
}

// Same defensive posture as `includePastExpired`'s decode above: a
// checksummed-but-unauthenticated field, so a malformed/tampered value
// (missing key, non-array, non-string entries) falls back to "nothing
// carried" (`undefined`) rather than throwing — never a new failure mode.
function readCursorComponents(meta: Record<string, unknown>): string[] | undefined {
  const raw = meta.components;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  return raw as string[];
}

// Same defensive posture as `readCursorComponents` above: a malformed/tampered
// value (missing key, non-integer, non-positive) falls back to `undefined`
// ("nothing carried") rather than throwing.
function readCursorRerankTopN(meta: Record<string, unknown>): number | undefined {
  const raw = meta.rerankTopN;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    return undefined;
  }
  return raw;
}

// D6: the trailing section must be exactly `ext` bytes (absent = 0), at most
// CURSOR_EXT_MAX_BYTES, a canonical JSON object with only `route: "lookup"`
// and/or `rewrites` (1..MAX_QUERY_REWRITES trimmed strings of 1..300 chars).
// Canonical = equal to JSON.stringify(parsed), which also rejects duplicate keys.
function readCursorExtension(
  meta: Record<string, unknown>,
  extBuffer: Buffer,
): { route: CursorRoute | undefined; rewrites: string[] } {
  const declared = meta.ext === undefined ? 0 : meta.ext;
  if (typeof declared !== "number" || !Number.isInteger(declared) || declared < 0 || declared > CURSOR_EXT_MAX_BYTES) {
    throw new InvalidCursorError("extension length invalid");
  }
  if (meta.ext !== undefined && declared === 0) {
    throw new InvalidCursorError("extension length invalid");
  }
  if (extBuffer.length !== declared) {
    throw new InvalidCursorError("extension length does not match trailing bytes");
  }
  if (declared === 0) {
    return { route: undefined, rewrites: [] };
  }
  const raw = extBuffer.toString("utf8");
  let ext: unknown;
  try {
    ext = JSON.parse(raw);
  } catch {
    throw new InvalidCursorError("extension is not valid JSON");
  }
  if (!isPlainObject(ext) || Object.keys(ext).some((key) => key !== "route" && key !== "rewrites")) {
    throw new InvalidCursorError("extension has unknown keys");
  }
  if (JSON.stringify(ext) !== raw) {
    throw new InvalidCursorError("extension is not canonical");
  }
  if (ext.route !== undefined && ext.route !== "lookup") {
    throw new InvalidCursorError("extension route invalid");
  }
  let rewrites: string[] = [];
  if (ext.rewrites !== undefined) {
    const list = ext.rewrites;
    if (
      !Array.isArray(list) ||
      list.length < 1 ||
      list.length > MAX_QUERY_REWRITES ||
      !list.every(
        (r) => typeof r === "string" && r.length >= 1 && r.length <= CURSOR_MAX_REWRITE_CHARS && r === r.trim(),
      )
    ) {
      throw new InvalidCursorError("extension rewrites invalid");
    }
    rewrites = list as string[];
  }
  return { route: ext.route === "lookup" ? "lookup" : undefined, rewrites };
}

export function decodeCursor(cursor: string): DecodedCursor {
  try {
    const combined = Buffer.from(cursor, "base64");
    const CHECKSUM_LENGTH = 8;
    const META_LENGTH_FIELD_SIZE = 4;
    if (combined.length < CHECKSUM_LENGTH + META_LENGTH_FIELD_SIZE) {
      throw new InvalidCursorError("cursor too short");
    }

    const checksum = combined.subarray(0, CHECKSUM_LENGTH);
    const payload = combined.subarray(CHECKSUM_LENGTH);
    if (!checksum.equals(checksumOf(payload))) {
      throw new InvalidCursorError("checksum mismatch");
    }

    const metaLength = payload.readUInt32BE(0);
    const metaStart = META_LENGTH_FIELD_SIZE;
    const metaEnd = metaStart + metaLength;
    if (metaEnd > payload.length) {
      throw new InvalidCursorError("metadata length exceeds cursor size");
    }

    const metaBuffer = payload.subarray(metaStart, metaEnd);
    const vectorEnd = metaEnd + CURSOR_VECTOR_DIMENSIONS * 4;
    const vectorBuffer = payload.subarray(metaEnd, vectorEnd);
    const extBuffer = payload.subarray(vectorEnd);

    const meta: unknown = JSON.parse(metaBuffer.toString("utf8"));
    if (!isPlainObject(meta) || meta.v !== 1 || typeof meta.filterHash !== "string") {
      throw new InvalidCursorError("metadata missing required fields");
    }
    assertValidAfter(meta.after);
    const { route, rewrites } = readCursorExtension(meta, extBuffer);

    return {
      vector: unpackVector(vectorBuffer),
      filterHash: meta.filterHash,
      after: meta.after,
      // Absent-field compatibility (A8.4): anything other than the literal
      // `true` — missing key, or a tampered non-boolean value — decodes to
      // `false`, never throws. This is a checksummed-but-unauthenticated
      // cursor field whose trust ceiling already equals the wire's own
      // `include_expired: true` (spec-fact-context.md "Retrieval
      // requirements"), so a defensive `=== true` read (rather than a
      // strict-shape assertion) costs nothing and keeps every malformed
      // variant falling back to "no widening" instead of a new failure mode.
      includePastExpired: meta.includePastExpired === true,
      components: readCursorComponents(meta),
      componentsInferred: meta.componentsInferred === true,
      rerankApplied: meta.rerankApplied === true,
      rerankTopN: readCursorRerankTopN(meta),
      queryHash: typeof meta.queryHash === "string" ? meta.queryHash : undefined,
      route,
      rewrites,
    };
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw error;
    }
    throw new InvalidCursorError(error instanceof Error ? error.message : String(error));
  }
}

// Decode AND validate the cursor was minted under the SAME hard-filter
// context as the current request. A cursor replayed with a different
// tenantId/accessLevel/asOf/include_* hashes differently and is rejected
// here — never silently mixing filter regimes
// (docs/plans/plan-phase-4.md "D. Cursor pagination").
//
// `context` deliberately omits `includePastExpired` (Decision D3, Assumption
// A8.4): that field is never re-derived by the caller for a continuation
// request (stage 2's planning-LLM call never re-runs on cursor pages, A8.3)
// — it comes ONLY from the cursor's own payload, decoded here. Building the
// full `HardFilterContext` from the caller's other fields PLUS the
// cursor-carried value (rather than requiring the caller to already know
// it) is what makes "reuse the cursor-carried widening instead of
// re-inferring" possible at all.
export function decodeCursorForContext(
  cursor: string,
  context: Omit<HardFilterContext, "includePastExpired">,
): DecodedCursor {
  const decoded = decodeCursor(cursor);
  const fullContext: HardFilterContext = { ...context, includePastExpired: decoded.includePastExpired };
  if (decoded.filterHash !== computeFilterHash(fullContext)) {
    throw new InvalidCursorError(
      "filterHash mismatch: cursor was minted under a different tenant/access_level/as_of/include_*/source types context",
      "filter_hash",
    );
  }
  return decoded;
}

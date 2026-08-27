import { lengthPrefixed } from "@knowhow/framing";

import type { Reranker } from "../domain/reranker.js";

/**
 * A single non-cryptographic FNV-1a round over `buffer`, seeded with
 * `hash` — plain 32-bit JS numbers (`Math.imul` for correct wraparound
 * multiplication), no `Buffer`/`Hash` object allocation beyond the input
 * buffer itself. `cacheKey` below runs this twice with different seeds to
 * fold two independent 32-bit lanes into one 64-bit key, keeping accidental
 * collisions astronomically unlikely at this cache's small (`maxEntries`,
 * draft default 200) scale while staying far cheaper per call than a
 * cryptographic digest (code-review finding, fixed 2026-08-13: `cacheKey`
 * previously ran SHA-256 — `node:crypto`'s `createHash` — on EVERY call,
 * including the common case, a single-page query, where the cache is never
 * read again before its TTL/LRU eviction; SHA-256's collision resistance is
 * a security property this in-memory perf cache never needed, since it
 * isn't a trust boundary — only cheap, reliable structural collision
 * avoidance is, and length-prefixing already provides that).
 */
function fnv1a32(hash: number, buffer: Buffer): number {
  for (let i = 0; i < buffer.length; i++) {
    hash ^= buffer[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const FNV_OFFSET_BASIS_LANE_1 = 0x811c9dc5;
const FNV_OFFSET_BASIS_LANE_2 = 0x9e3779b9;

/**
 * Length-prefixes `value` (via `@knowhow/framing`'s shared `lengthPrefixed`
 * — the same primitive `search/domain/cursor.ts`'s meta-buffer framing
 * builds on, rather than a second independent reimplementation of it) before
 * folding it into both hash lanes — this is what makes concatenating an
 * arbitrary number of hashed fields uniquely decodable, so no two distinct
 * (model, query, candidates) inputs can ever hash to the same key (see
 * `MemoizingReranker`'s own docstring for the collision a plain
 * delimiter-joined concatenation allowed).
 */
function foldLengthPrefixed(lanes: [number, number], value: string): [number, number] {
  const framed = lengthPrefixed(Buffer.from(value, "utf8"));
  return [fnv1a32(lanes[0], framed), fnv1a32(lanes[1], framed)];
}

/** Draft v1 defaults. Configurable via `MemoizingReranker`'s constructor. */
export const DEFAULT_MAX_ENTRIES = 200;
/** 60s comfortably spans a client paginating through several pages of the
 * same query within one sitting, without caching stale scores across a
 * genuinely new session. */
export const DEFAULT_TTL_MS = 60_000;

interface CacheEntry {
  scores: number[];
  expiresAt: number;
}

/**
 * `Reranker` decorator (architecture rule 8 — composition over inheritance
 * across module boundaries) memoizing `scorePairs` by `(query, candidates)`.
 *
 * Exists because `scorePairs` is a pure, deterministic function of its
 * inputs, but `search/app`'s `Search.execute` recomputes it on EVERY
 * cursor-continuation page of the same query — the reranked window
 * (`rerankTopN`, draft default 50) is the same top-N candidate set on pages
 * 1 through N of a single pagination session, so a client paginating with a
 * small page size re-runs full ONNX cross-encoder inference over the same
 * window several times over. Caching
 * here — at the adapter layer, alongside `BoundedConcurrencyReranker` — means
 * every consumer wiring a `Reranker` at its composition root
 * (`apps/server/src/main.ts`, `wiki-admin-cli.ts`) gets the memoization for
 * free, the same reasoning `BoundedConcurrencyReranker`'s own docstring gives
 * for owning its cap at this layer instead of in `search/app`.
 *
 * Bounded LRU with a TTL, not an unbounded cache — this process may serve
 * many distinct tenants/queries over its lifetime; without a bound, memory
 * would grow without limit. The TTL additionally caps how long a cached
 * score can outlive the candidate content it was computed from (indexed
 * content can change between requests).
 *
 * The cache key hashes `query` plus every candidate's full text (order
 * matters — `scorePairs`'s contract returns scores in the SAME order as
 * `candidates`), not just a length/count, so no two distinct inputs can
 * collide onto the same cached result while still keeping the key itself a
 * fixed, small size regardless of how much candidate text is being reranked.
 * Each field is length-prefixed before hashing (`foldLengthPrefixed` below)
 * — a plain delimiter-joined concatenation would let two different candidate
 * splits hash identically (e.g. `["x y", "z"]` and `["x", "y z"]` both join
 * to `"x y z"`), silently serving one split's cached scores for the other's
 * request (code-review finding, fixed 2026-08-13). Hashing is synchronous
 * and unchunked, unlike `XenovaReranker`'s tokenize/inference loop — hashing
 * realistic candidate text is cheap enough (unlike ONNX inference) that
 * yielding to the event loop mid-hash would only add latency to every cache
 * lookup, including hits, the very path this class exists to make cheap.
 * That's also why the hash itself is non-cryptographic (`fnv1a32` above),
 * not `node:crypto`'s SHA-256 (code-review finding, fixed 2026-08-13): this
 * key is a perf-cache lookup, not a security boundary, so it only needs
 * `foldLengthPrefixed`'s structural collision-freedom, not cryptographic
 * collision RESISTANCE — SHA-256 ran on every single call, including the
 * common case (a single-page query) that never reads the cache again before
 * TTL/LRU eviction, purely to buy a security property nothing here consumes.
 *
 * Concurrent calls for the identical `(query, candidates)` pair coalesce
 * onto a single in-flight `inner.scorePairs` call (code-review finding,
 * fixed 2026-08-13): without this, two callers racing ahead of the first
 * cache write (e.g. a client double-firing the same search) would each miss
 * the cache and independently consume a slot on the wrapped
 * `BoundedConcurrencyReranker` doing redundant, identical inference — the
 * exact kind of duplicate work this decorator otherwise exists to avoid.
 *
 * Only the ORIGINATING caller's `signal` (the one that actually starts
 * `inner.scorePairs`) is ever forwarded — a rider joining an already
 * in-flight call has no call of its own to pass a signal into, it only
 * awaits the shared promise (code-review finding, fixed 2026-08-13). This
 * is not a new fairness hazard: every rider already shares the ONE real
 * outcome (success or failure) of the originating call, same as before this
 * param existed; a rider's own timeout still races independently against
 * that shared `await` in `search/app`'s `withTimeout`, exactly as today.
 */
export class MemoizingReranker implements Reranker {
  readonly model: string;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<number[]>>();

  constructor(
    private readonly inner: Reranker,
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
  ) {
    this.model = inner.model;
  }

  async scorePairs(query: string, candidates: string[], signal?: AbortSignal): Promise<number[]> {
    const key = this.cacheKey(query, candidates);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) {
        // Refresh recency (Map iteration order is insertion order — delete
        // then re-set moves this key to the "most recently used" end for
        // the eviction check below).
        this.cache.delete(key);
        this.cache.set(key, cached);
        return [...cached.scores];
      }
      this.cache.delete(key);
    }

    // A second (or third...) caller racing in for the same key while the
    // first is still in flight rides that same call instead of starting its
    // own — see this class's own docstring for why. Returns a copy, same as
    // a cache hit above: the in-flight promise's eventual array is shared
    // across every rider, and only the ORIGINATING call below owns it. Its
    // own `signal` (if any) is irrelevant here — see this class's own
    // docstring on why only the originating call's signal is ever forwarded.
    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      return [...(await existing)];
    }

    const pending = this.inner.scorePairs(query, candidates, signal);
    this.inFlight.set(key, pending);
    try {
      const scores = await pending;
      this.cache.set(key, { scores: [...scores], expiresAt: Date.now() + this.ttlMs });
      this.evictOldestBeyondCapacity();
      return scores;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Forwards to the wrapped reranker — a startup warmup, not a cacheable
   * `(query, candidates)` call, so it bypasses the cache entirely. */
  async warmup(): Promise<void> {
    await this.inner.warmup?.();
  }

  // Deliberately does NOT fold in `tenant_id` (code-review finding, fixed
  // 2026-08-13 — see docs/plans/plan-cross-encoder-reranking.md "Security
  // review" amendment): `scorePairs` is a pure function of (model, query,
  // candidate content) with no tenant-conditioned behavior, so two tenants
  // issuing the identical query against byte-identical candidate content
  // (already tenant-filtered by `IndexQuery.searchCandidates` before this
  // class ever sees it) sharing one cached score is safe, not a leak — no
  // tenant ever learns another tenant's content, only a relevance score for
  // content it already has. This is a load-bearing invariant: if `Reranker`
  // ever becomes tenant-aware (e.g. a per-tenant fine-tuned checkpoint),
  // `tenant_id` must be folded into this key in that same change, or this
  // cache would silently serve one tenant's cached score to another.
  private cacheKey(query: string, candidates: string[]): string {
    let lanes: [number, number] = [FNV_OFFSET_BASIS_LANE_1, FNV_OFFSET_BASIS_LANE_2];
    lanes = foldLengthPrefixed(lanes, this.model);
    lanes = foldLengthPrefixed(lanes, query);
    for (const candidate of candidates) {
      lanes = foldLengthPrefixed(lanes, candidate);
    }
    return `${lanes[0].toString(16).padStart(8, "0")}${lanes[1].toString(16).padStart(8, "0")}`;
  }

  // `scorePairs` inserts at most one new entry per call, so this can only
  // ever exceed `maxEntries` by exactly one — an `if`, not a `while`, is
  // what that invariant actually states.
  private evictOldestBeyondCapacity(): void {
    if (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
  }
}

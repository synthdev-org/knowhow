/**
 * Port for scoring how relevant each of a set of candidate texts is to a
 * query, using a cross-encoder (query, candidate) sequence-pair model.
 *
 * Owned by `reranking/domain` (architecture rule 3 — ports are interfaces
 * owned by the domain, not the adapter). Distinct from `embedding/`'s
 * `Embedder` port: `Embedder` produces one independent vector per text
 * (bi-encoder, embed once, compare many times via cosine similarity);
 * `Reranker` jointly scores a (query, candidate) pair per call, more
 * expensive per comparison but typically more accurate — the standard
 * retrieve-then-rerank split (`spec-search.md` "Architecture pattern
 * selection").
 *
 * `model` is a read-only instance property, not a module constant, mirroring
 * `Embedder.model` — a future non-default adapter (e.g. a remote/API
 * cross-encoder) could pin a different model id, so callers read it off the
 * concrete instance actually wired at the composition root.
 */
export interface Reranker {
  /**
   * Batched: scores `query` against every entry in `candidates` in one call
   * (architecture rule 12 — never N per-candidate calls). Returns raw
   * relevance scores in the same order and with the same length as
   * `candidates`; higher means more relevant. Callers own any normalization
   * of the raw scores (e.g. into a blend multiplier).
   *
   * `signal` is an OPTIONAL cooperative-cancellation hint (code-review
   * finding, fixed 2026-08-13): a caller that no longer needs the result
   * (its own timeout fired) may abort it so an adapter with interruptible
   * work — checked between natural chunk/batch boundaries, not assumed to
   * take effect mid-computation — can stop early instead of running to
   * completion regardless. An adapter with no such boundary may ignore it;
   * ignoring it is exactly today's behavior, so this is purely additive.
   * On abort, an aborter-aware adapter should reject (a thrown `Error`),
   * never resolve with a partial/truncated result.
   */
  scorePairs(query: string, candidates: string[], signal?: AbortSignal): Promise<number[]>;

  /** Pinned model id, so a mixed-model transition is at least detectable. */
  readonly model: string;

  /**
   * Optional: eagerly pay any expensive one-time first-call cost (e.g.
   * `XenovaReranker`'s lazy ONNX pipeline load) up front, instead of letting
   * it land inside the first real `scorePairs` call's timeout budget. A
   * composition root may call this once at startup so a freshly restarted
   * process's first search doesn't race a cold model load against
   * `rerankTimeoutMs` (code-review finding, fixed 2026-08-13). Adapters with
   * no such cost may omit it; decorators forward to `inner.warmup?.()` when
   * present.
   */
  warmup?(): Promise<void>;
}

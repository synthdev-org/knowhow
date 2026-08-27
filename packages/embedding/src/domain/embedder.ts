/**
 * Port for generating a fixed-dimension embedding vector from text.
 *
 * Owned by `embedding/domain` (architecture rule 3 — ports are interfaces
 * owned by the domain, not the adapter). Shared identically by `indexing/`
 * (embed at ingest time) and `search/` (embed at query time) —
 * `spec-indexing.md` "Embedding model"; frozen at contract freeze #1
 * (`docs/plans/plan-phase-1.md`, `docs/plans/plan-seams.md` canonical
 * register). Only plain data crosses this port (architecture rule 10) — a
 * `number[]` vector and two primitives, nothing that wouldn't survive
 * JSON-serialization.
 *
 * `dimensions`/`model` are read-only instance properties rather than module
 * constants: a future non-default adapter (e.g. a remote/API embedder, the
 * designed escape hatch per ADR 0001 and `plan-high-level.md`'s "Risks") could
 * pin a different model id or dimensionality, so callers must read them off
 * the concrete instance actually wired at the composition root, never assume
 * 384 without checking.
 */
export interface Embedder {
  /**
   * Returns the embedding vector for `text`. The returned array's length
   * always equals `this.dimensions`.
   */
  embed(text: string): Promise<number[]>;

  /**
   * Fixed dimensionality of every vector this instance returns — schema-fixed
   * to 384 to match `indexing/`'s `vector(384)` column (`spec-indexing.md`
   * "Embedding model"); changing it is a breaking schema change requiring a
   * full re-embed, not an independent per-adapter choice.
   */
  readonly dimensions: number;

  /**
   * Pinned model id, recorded verbatim on every `embeddings` row (Phase 2) so
   * a mixed-model transition is at least detectable
   * (`spec-indexing.md` "Embedding model").
   */
  readonly model: string;
}

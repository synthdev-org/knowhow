/**
 * The embedding-input window decision policy, as plain data (architecture
 * rules 3/10): pure functions and a content-free event shape — no SDK types,
 * no I/O — so the policy is unit-tested hermetically while the adapter that
 * reads the real tokenizer stays in `adapters/` (rule 14).
 *
 * WHY THIS EXISTS (spec-indexing.md 2026-10-11 amendment (embedder window)): the feature-extraction
 * pipeline hardcodes `truncation: true`, so the vendor tokenizer silently
 * head-keeps every input down to the tokenizer's `model_max_length` — content
 * past that boundary vanishes from the embedding with no signal at all. This
 * module carries the decision (does this input fit? by how much does it
 * overflow?) so `XenovaEmbedder` can announce an overflow before delegating
 * to that truncation, making every over-window input observable instead of
 * silent.
 */

/**
 * The window assumed when a loaded tokenizer does not report its own
 * `model_max_length` (a positive finite number is expected; anything else
 * falls back here). 512 is the HF-verified `model_max_length` of the pinned
 * checkpoint (`Xenova/all-MiniLM-L6-v2`'s tokenizer_config.json; also its
 * config.json `max_position_embeddings` — two independent fetches,
 * 2026-10-11) and therefore the runtime clamp the vendor tokenizer actually
 * applies to it. Note 256 — the sentence-transformers training
 * `max_seq_length` — is a quality/out-of-distribution boundary, NOT the
 * runtime truncation boundary; nothing is truncated below 512.
 */
export const FALLBACK_EMBEDDING_WINDOW_TOKENS = 512;

/**
 * Resolves the effective window a tokenizer's own `model_max_length` field
 * implies, falling back to `FALLBACK_EMBEDDING_WINDOW_TOKENS` when the field
 * is missing, zero, negative, or otherwise not a positive finite number.
 * Pure — no I/O — so an unusable value can never crash an embed call.
 */
export function resolveEmbeddingWindowTokens(modelMaxLength: number | null | undefined): number {
  if (typeof modelMaxLength === "number" && Number.isFinite(modelMaxLength) && modelMaxLength > 0) {
    return modelMaxLength;
  }
  return FALLBACK_EMBEDDING_WINDOW_TOKENS;
}

/**
 * The fit verdict for one embedding input against one window: `fits` is
 * whether the input's token count is within (not over) the window, and
 * `overflowTokens` is how many tokens past the window the input carries
 * (0 whenever it fits) — i.e. exactly how much content the tokenizer's
 * head-keep truncation will drop.
 */
export function evaluateEmbeddingInputFit(
  inputTokenCount: number,
  windowTokens: number,
): { fits: boolean; overflowTokens: number } {
  const fits = inputTokenCount <= windowTokens;
  return { fits, overflowTokens: fits ? 0 : inputTokenCount - windowTokens };
}

/**
 * Structured, CONTENT-FREE truncation event — the observability contract for
 * an over-window embedding input. Carries only counts and identifiers; it
 * must NEVER carry the input text (or any derivative of it): the embedding
 * input is tenant document content, and this event reaches arbitrary log
 * sinks (same tenant-content rationale as `ingest-pipeline.ts`'s
 * `sanitizeErrorForLog` — structured fields only, never body content).
 */
export type EmbeddingInputTruncationEvent = {
  /** The model id whose tokenizer enforced the window. */
  model: string;
  /** The resolved window the input was measured against. */
  windowTokens: number;
  /** The input's token count as measured by the pipeline's own tokenizer. */
  inputTokenCount: number;
  /** How many tokens past the window the input carried. */
  overflowTokens: number;
};

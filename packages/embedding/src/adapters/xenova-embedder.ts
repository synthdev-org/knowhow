import {
  AutoTokenizer,
  pipeline,
  type FeatureExtractionPipeline,
  type PreTrainedTokenizer,
  type Tensor,
} from "@xenova/transformers";

import { lazyAsync } from "@knowhow/lazy-load";

import type { Embedder } from "../domain/embedder.js";
import { assertValidEmbeddingVector } from "../domain/embedding-vector.js";
import { normalizeEmbeddingInput } from "../domain/normalize-text.js";

/**
 * Pinned model id — an all-MiniLM-L6-v2-class checkpoint at 384 dimensions,
 * the exact match for `indexing/`'s schema-fixed `vector(384)` column
 * (`spec-indexing.md` "Embedding model"). Not an independent choice here;
 * changing it is a breaking schema change requiring a full re-embed. The
 * composition root may override it via `EMBEDDING_MODEL`
 * (`apps/server/src/config/embedding.config.ts`), but that config loader has
 * no opinion on what the default should be — this adapter does.
 */
export const DEFAULT_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

const EMBEDDING_DIMENSIONS = 384;

/**
 * Local embedding adapter over `@xenova/transformers` (transformers.js, ONNX
 * Runtime under the hood) — ADR 0001 ("local embeddings" driver for
 * TypeScript over Go), `spec-indexing.md` "Embedding model". This file is the
 * ONLY place in `embedding/` allowed to import `@xenova/transformers`
 * (architecture rule 14 — the dependency is contained inside
 * `embedding/adapters/`; nothing outside this module may reach it). That was
 * true repo-wide before `packages/reranking/src/adapters/xenova-reranker.ts`
 * started its own, separate `@xenova/transformers` import for its own module
 * — the invariant now holds per-module, not repo-wide. This invariant covers
 * BOTH exports in this file — `XenovaEmbedder` below and `XenovaTokenCounter`
 * further down — deliberately kept in one file rather than split across two,
 * so the "only place [in this module]" claim stays literally true without
 * needing a second carve-out.
 *
 * The feature-extraction pipeline is loaded lazily on first `embed` call and
 * cached for the lifetime of this instance: constructing the adapter (at the
 * composition root, at process startup) must not itself download/initialize
 * the model — only actually embedding something should trigger that.
 */
export class XenovaEmbedder implements Embedder {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly model: string;

  // `lazyAsync` (`@knowhow/lazy-load`) owns the "cache the load, but never
  // cache a rejection" fix and its rationale — see that package's own
  // docstring (code-review finding, fixed 2026-08-13: this adapter and
  // `reranking/adapters/xenova-reranker.ts`'s equivalent had independently
  // reimplemented the identical fix byte-for-byte and drifted before
  // converging).
  private readonly loadPipeline: () => Promise<FeatureExtractionPipeline>;

  constructor(model: string = DEFAULT_EMBEDDING_MODEL) {
    this.model = model;
    this.loadPipeline = lazyAsync(() => pipeline("feature-extraction", this.model));
  }

  async embed(text: string): Promise<number[]> {
    const normalized = normalizeEmbeddingInput(text);
    const extractor = await this.loadPipeline();
    // Mean-pool + L2-normalize the token-level hidden states into one
    // sentence-level vector — the standard sentence-transformers recipe for
    // an all-MiniLM-L6-v2-class checkpoint (spec-indexing.md "Embedding
    // model"; the model card's own usage example).
    const output = (await extractor(normalized, {
      pooling: "mean",
      normalize: true,
    })) as Tensor;
    const vector = Array.from(output.data as unknown as ArrayLike<number>);
    assertValidEmbeddingVector(vector, this.dimensions);
    return vector;
  }
}

/**
 * Token-counting capability, additive to the frozen `Embedder` port (Phase 1
 * freeze #1 is unchanged — this is a new sibling export, not a signature
 * change). Backs `indexing/`'s `Tokenizer` port (`docs/plans/plan-phase-2.md`
 * "Token-budget mechanism") without requiring `indexing/` — or anything
 * outside this file — to import `@xenova/transformers` directly.
 *
 * DESIGN CHOICE (documented per this stage's brief): loads a standalone
 * `AutoTokenizer` rather than reusing `XenovaEmbedder`'s own
 * `FeatureExtractionPipeline`. Reusing the pipeline's internal tokenizer
 * would mean (a) `XenovaEmbedder` has to expose an internal collaborator
 * whose shape is really `@xenova/transformers`' own type, leaking the vendor
 * SDK's shape one level further than this file's boundary, and (b) counting
 * tokens would force the FULL feature-extraction pipeline — the ONNX model
 * session, not just the tokenizer — to load even when nothing is ever
 * embedded (`Chunker` needs token counts for every chunk, independent of
 * whether/when `embed()` is later called). `AutoTokenizer.from_pretrained`
 * fetches and loads only the tokenizer's own (small, config/vocab-only)
 * artifact — no ONNX weights — so this avoids loading a *second copy of the
 * model weights* (the expensive artifact) at the cost of a second, cheap
 * tokenizer-config fetch. The two lazy-loads (this class's tokenizer,
 * `XenovaEmbedder`'s pipeline) are independent and never block one another.
 *
 * SYNC/ASYNC SHAPE: `indexing/domain`'s `Tokenizer` port declares a
 * synchronous `countTokens(text: string): number` (`Chunker` is specified as
 * "pure, deterministic, no I/O" — `docs/plans/plan-phase-2.md` "Chunker — per
 * -format strategy"). Loading a tokenizer is unavoidably async (it may fetch
 * from the Hugging Face hub / a local cache), so that async work is pushed
 * into the `create` factory below; the returned instance's `countTokens` is
 * then a plain synchronous call into the already-loaded tokenizer's own
 * (synchronous) `encode`. Callers (the composition root) `await` `create`
 * once at boot, alongside the other one-time async wiring steps already in
 * `apps/server/src/main.ts`.
 */
export class XenovaTokenCounter {
  private constructor(private readonly tokenizer: PreTrainedTokenizer) {}

  /** Loads the tokenizer for `model` (defaults to the pinned embedding model
   * id, so token counts line up with what will actually be embedded unless
   * the composition root deliberately points this at a different model). */
  static async create(model: string = DEFAULT_EMBEDDING_MODEL): Promise<XenovaTokenCounter> {
    const tokenizer = await AutoTokenizer.from_pretrained(model);
    return new XenovaTokenCounter(tokenizer);
  }

  /** Exact token count for `text` under the loaded tokenizer's vocabulary —
   * `encode()` already includes any special tokens the model adds, giving a
   * true count rather than a character-length approximation. */
  countTokens(text: string): number {
    return this.tokenizer.encode(text).length;
  }
}

import { pipeline, type TextClassificationPipeline, type Tensor } from "@xenova/transformers";

import { lazyAsync } from "@knowhow/lazy-load";

import type { Reranker } from "../domain/reranker.js";

/**
 * Pinned model id — an ONNX cross-encoder checkpoint from the same Hugging
 * Face org `XenovaEmbedder` already pins its embedding model from
 * (`docs/plans/plan-cross-encoder-reranking.md` "Assumptions"). Swappable via
 * `RERANKING_MODEL` (`apps/server/src/config/reranking.config.ts`), mirroring
 * `Embedder.model`'s "read off the concrete instance, never hardcode"
 * convention — that config loader has no opinion on what the default should
 * be, this adapter does.
 */
export const DEFAULT_RERANKING_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";

/**
 * Caps how many candidates `scorePairs` tokenizes+infers in one uninterrupted
 * synchronous burst before yielding to the event loop — see `scorePairs`'s
 * own docstring on `XenovaReranker` for why. Not separately configurable:
 * this is an internal scheduling detail of ONE adapter, not a caller-facing
 * behavior (unlike `rerankTopN`/`rerankTimeoutMs`, which change what gets
 * reranked or how long callers wait).
 */
const TOKENIZE_CHUNK_SIZE = 8;

/**
 * Local cross-encoder re-ranking adapter over `@xenova/transformers`
 * (transformers.js, ONNX Runtime under the hood) — same driver `embedding/`'s
 * `XenovaEmbedder` uses (ADR 0001). This file is the ONLY place in
 * `packages/reranking/` allowed to import `@xenova/transformers`
 * (architecture rule 14 — the dependency is contained inside
 * `reranking/adapters/`; nothing outside this module may reach it). This is
 * only true per-module now that this file exists alongside `embedding/`'s own
 * equivalent claim for its module (see `xenova-embedder.ts`'s docstring).
 *
 * The `text-classification` pipeline is loaded lazily on first `scorePairs`
 * call and cached for the lifetime of this instance: constructing the
 * adapter (at the composition root, at process startup) must not itself
 * download/initialize the model — only actually reranking something should
 * trigger that, mirroring `XenovaEmbedder`'s lazy-load discipline.
 *
 * `scorePairs` deliberately bypasses the pipeline's own classification
 * post-processing (softmax/label mapping) — that assumes a multi-class
 * classifier, but a cross-encoder relevance model like the pinned default is
 * a single-output regression head, so the pipeline's raw `logits` are the
 * relevance score directly. The pipeline object still does useful work here:
 * it owns the lazily-loaded tokenizer + model pair, which this adapter drives
 * directly (via `text_pair`) to score each candidate against the query as a
 * true sequence-pair input — the pipeline's own convenience `_call` wrapper
 * has no option to pass a second sequence, only single-text classification.
 *
 * `scorePairs` batches in chunks of `TOKENIZE_CHUNK_SIZE` rather than one
 * call over the whole candidate set (plan-audit finding, fixed 2026-08-13):
 * `classifier.tokenizer(...)` is a SYNCHRONOUS, CPU-bound call — tokenizing
 * has no I/O to make naturally async — so one call over a large window (this
 * repo's `rerankTopN` default is 50) would monopolize Node's single JS
 * thread for the whole batch, stalling every OTHER in-flight request on this
 * process (unrelated tenants' searches, health checks) for that entire
 * stretch; `BoundedConcurrencyReranker`'s concurrency cap only bounds how
 * many `scorePairs` calls run at once, it does nothing to shrink any ONE
 * call's own blocking duration. Yielding to the event loop between chunks
 * doesn't reduce this call's own total wall-clock time — it only caps how
 * long any other pending callback is forced to wait behind it.
 *
 * That same between-chunk yield point is also where an optional `signal`
 * (code-review finding, fixed 2026-08-13) gets checked: tokenize+inference
 * WITHIN one chunk is synchronous, uninterruptible CPU-bound work (no yield
 * point exists mid-chunk to check anything), but between chunks this method
 * can notice a caller gave up and stop starting new ones — bounding how long
 * a `BoundedConcurrencyReranker` slot stays held after the caller's own
 * timeout fired to roughly one chunk's cost, not the rest of the window.
 */
export class XenovaReranker implements Reranker {
  readonly model: string;

  // `lazyAsync` (`@knowhow/lazy-load`) owns the "cache the load, but never
  // cache a rejection" fix and its rationale — see that package's own
  // docstring (code-review finding, fixed 2026-08-13: this adapter and
  // `embedding/adapters/xenova-embedder.ts`'s equivalent had independently
  // reimplemented the identical fix byte-for-byte and drifted before
  // converging).
  private readonly loadPipeline: () => Promise<TextClassificationPipeline>;

  constructor(model: string = DEFAULT_RERANKING_MODEL) {
    this.model = model;
    this.loadPipeline = lazyAsync(() => pipeline("text-classification", this.model));
  }

  async scorePairs(query: string, candidates: string[], signal?: AbortSignal): Promise<number[]> {
    if (candidates.length === 0) {
      return [];
    }

    const classifier = await this.loadPipeline();
    const scores: number[] = [];
    for (let start = 0; start < candidates.length; start += TOKENIZE_CHUNK_SIZE) {
      if (start > 0) {
        // Hand control back to the event loop between chunks — see this
        // class's own docstring for why.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      // Checked at every chunk boundary, including before the first (an
      // already-aborted signal on entry should skip inference entirely) —
      // see this class's own docstring for why this is the only point
      // uninterruptible synchronous tokenize/inference work allows.
      if (signal?.aborted) {
        throw new Error("Reranker.scorePairs aborted: caller no longer needs the result");
      }
      const chunk = candidates.slice(start, start + TOKENIZE_CHUNK_SIZE);
      // One batched call over every candidate IN THIS CHUNK (architecture
      // rule 12 — never N per-candidate calls; chunking a large window into
      // a handful of sub-batches is not the "N per-candidate" case that rule
      // guards against): `text` repeats `query` once per candidate and
      // `text_pair` supplies the candidates, so the tokenizer encodes each
      // (query, candidate) sequence pair IN THAT ORDER — the pinned
      // ms-marco-MiniLM-L-6-v2 checkpoint (and MS MARCO cross-encoders
      // generally) are fine-tuned on (query, passage) segment order; swapping
      // it feeds the model an out-of-distribution (passage, query) input.
      const modelInputs = classifier.tokenizer(chunk.map(() => query), {
        text_pair: chunk,
        padding: true,
        truncation: true,
      });
      const outputs = (await classifier.model(modelInputs)) as { logits: Tensor };
      const chunkScores = Array.from(outputs.logits.data as unknown as ArrayLike<number>) as number[];
      // `scorePairs` assumes the configured model's classification head
      // emits exactly ONE logit per (query, candidate) pair — true for a
      // single-output regression/cross-encoder checkpoint like the pinned
      // default, but not for a multi-class/multi-label classifier some other
      // `RERANKING_MODEL` value could point at. Without this check, a
      // mismatched head silently flattens more (or fewer) logits into
      // `chunkScores` than `chunk.length`, misaligning every later chunk's
      // scores against the wrong candidates once concatenated — usually, but
      // not always, later caught by `applyRerankScores`'s own
      // `rawScores.length !== windowSize` guard as an undiagnosed "Reranker
      // contract violation" (plan-audit finding, fixed 2026-08-13: this
      // catches it immediately, at the source, with the actual cause named).
      if (chunkScores.length !== chunk.length) {
        throw new Error(
          `XenovaReranker: model "${this.model}" emitted ${chunkScores.length} logits for ${chunk.length} candidates — expected exactly 1 logit per candidate (RERANKING_MODEL must be a single-output regression/cross-encoder checkpoint, not a multi-class/multi-label classifier)`,
        );
      }
      scores.push(...chunkScores);
    }
    return scores;
  }

  /**
   * Eagerly triggers the lazy pipeline load — see the `Reranker` port's own
   * docstring for why a composition root calls this at startup.
   */
  async warmup(): Promise<void> {
    await this.loadPipeline();
  }
}

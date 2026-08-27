import { BoundedConcurrencyReranker, MemoizingReranker, XenovaReranker, type Reranker } from "@knowhow/reranking";

import type { RerankingConfig } from "../config/reranking.config.js";

/**
 * Builds this process's shared `Reranker`: `XenovaReranker` (the
 * `@xenova/transformers` cross-encoder adapter) wrapped in
 * `BoundedConcurrencyReranker` (architecture rule 8/14 — the concurrency cap
 * belongs to this shared, CPU-bound resource, not to each consumer of the
 * port) wrapped OUTSIDE in `MemoizingReranker` (`scorePairs` is a pure
 * function of its inputs, but `search/app`'s `Search.execute` recomputes it
 * on every cursor-continuation page of the same query over the same
 * `rerankTopN` window — a cache hit must never consume a concurrency slot it
 * doesn't need; plan-audit finding, fixed 2026-08-13).
 *
 * Both of this process's composition roots — `main.ts`'s server and
 * `wiki-admin-cli.ts`'s CLI — call this instead of each hand-rolling the same
 * three-decorator stack (code-review finding, fixed 2026-08-13: the
 * duplicated wiring could drift between the two roots with no compiler error
 * if only one copy were updated). One wiring, one test
 * (`reranker-wiring.test.ts`) covering both composition roots.
 */
export function buildReranker(rerankingConfig: RerankingConfig): Reranker {
  return wrapReranker(new XenovaReranker(rerankingConfig.model), rerankingConfig.maxConcurrent);
}

/**
 * The `BoundedConcurrencyReranker`/`MemoizingReranker` decorator stack,
 * factored out of `buildReranker` so `reranker-wiring.test.ts` can exercise
 * it against a fake inner `Reranker` and assert the wiring BEHAVIORALLY
 * (concurrency cap enforcement, cache dedup) instead of reaching into the
 * decorators' private fields (code-review finding, fixed 2026-08-13: a real
 * `XenovaReranker` downloads/runs an ONNX model, too heavy for a unit test,
 * and asserting on renamable private fields breaks on an internal rename
 * with no behavior change — rule-testing.md rule 2).
 */
export function wrapReranker(inner: Reranker, maxConcurrent?: number): Reranker {
  return new MemoizingReranker(new BoundedConcurrencyReranker(inner, maxConcurrent));
}

/**
 * Eagerly pays the ONNX pipeline's cold-load cost before this process starts
 * serving/exercising search, instead of leaving it for the first real
 * `scorePairs` call — that first call would otherwise race the cold load
 * against `rerankTimeoutMs` and spuriously fall back on every fresh restart.
 * Only when reranking is actually enabled, preserving the "disabled flag
 * costs no startup time" invariant. A failed warmup must not fail startup —
 * same "reranking never fails search" posture `Search.execute` itself uses;
 * the first real `scorePairs` call simply retries the load itself
 * (`XenovaReranker.loadPipeline` doesn't permanently cache a rejected load).
 *
 * Both of this process's composition roots — `main.ts`'s server and
 * `wiki-admin-cli.ts`'s CLI (whose `export-confluence` command's
 * `GetPage.execute` calls do exercise search) — call this instead of each
 * hand-rolling the same guard-and-log block (code-review finding, fixed
 * 2026-08-13: the duplicated logic could drift between the two roots the
 * same way `buildReranker`'s wiring could — see this file's own rationale
 * above).
 */
export async function warmupReranker(reranker: Reranker, rerankEnabled: boolean): Promise<void> {
  if (!rerankEnabled) {
    return;
  }
  try {
    await reranker.warmup?.();
  } catch (error) {
    console.error("reranking: startup warmup failed; will retry lazily on first search", error);
  }
}

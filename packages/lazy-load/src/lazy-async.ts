/**
 * Non-module exception (architecture.md's own "skip ceremony for a plain
 * function with no plausible second backing technology" — no domain/app/
 * adapters split), the same carve-out `crypto/`/`net-guards/` already use for
 * a shared low-level primitive with no domain knowledge of its own.
 *
 * Extracted after `embedding/`'s `XenovaEmbedder.loadPipeline` and
 * `reranking/`'s `XenovaReranker.loadPipeline` independently reimplemented
 * the identical "cache a lazy async load, but never cache a REJECTION" fix
 * byte-for-byte, and drifted before converging (`XenovaEmbedder`'s own fix
 * cited `XenovaReranker`'s `loadPipeline` as precedent, but had never
 * actually received the fix itself — code-review finding, fixed
 * 2026-08-13). One shared primitive so a future fix (e.g. a load timeout)
 * can't silently apply to only one of the two.
 *
 * Memoizes an async factory: the first call invokes `factory()` and every
 * subsequent call — including ones that arrive while the first is still
 * pending — returns the SAME cached promise. A REJECTED promise is never
 * cached: `??=`-style memoization only re-assigns on a nullish value, and a
 * rejected `Promise` object is not nullish, so without this the memoized
 * function would permanently wedge on a single transient failure (e.g. a
 * network blip fetching an ONNX checkpoint) with no way to recover even
 * after the underlying problem clears. The cache is cleared as soon as
 * `factory()` rejects, so the NEXT call retries the load from scratch.
 */
export function lazyAsync<T>(factory: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    if (cached === undefined) {
      cached = factory().catch((error: unknown) => {
        cached = undefined;
        throw error;
      });
    }
    return cached;
  };
}

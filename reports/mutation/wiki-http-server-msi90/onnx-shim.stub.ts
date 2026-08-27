// Vite `resolve.alias` target (see ./vitest.mutation.config.ts) standing in
// for the REAL `@xenova/transformers` package for this scoped mutation run
// only. A build-time alias, not a `vi.mock()` — deliberately, so the
// substitution is guaranteed at module-resolution time for EVERY vitest
// process Stryker spawns (the initial dry run AND every later per-mutant
// run), rather than depending on vitest's runtime mock-hoisting machinery
// behaving identically across both. See onnx-shim.setup.ts's removal note:
// this file replaces that setupFiles-based `vi.mock` approach after it
// proved to only intermittently suppress the crash across repeated runs in
// this same environment.
//
// See stryker.conf.json's neighbouring `onnx-shim.setup.ts`-era comment
// history for the full "why": Stryker's sandboxed/symlinked working
// directory cannot dlopen the onnxruntime-node native addon
// `@xenova/transformers` loads eagerly at import time (`Module did not
// self-register: '.../onnxruntime_binding.node'`), an environment/native-
// addon limitation of the mutation-testing sandbox already documented at
// apps/server/src/__tests__/main.test.ts for the identical reason. This
// run's target (wiki-http-server.ts) imports `InvalidCursorError` from
// `@knowhow/search`, whose `app/search.ts` imports
// `RerankerCapacityExceededError` from `@knowhow/reranking`'s barrel — which
// unconditionally re-exports `XenovaReranker`, eagerly importing
// `@xenova/transformers`. None of this run's tests ever construct a real
// Reranker/Embedder (every `WikiServerDeps` fake stubs `search`/`answer`
// directly), so this stub is behaviorally inert for every assertion these
// tests make — it only removes the crash.
export function pipeline(): never {
  throw new Error(
    "@xenova/transformers is aliased to a stub for the wiki-http-server-msi90 mutation run (onnxruntime-node cannot dlopen inside Stryker's sandbox) — this stub must never actually be invoked by any test this run exercises.",
  );
}

// Config namespace: RERANKING_* (architecture rule 13 — reads only its own
// module's env vars).
//
// Mirrors `embedding.config.ts`: the model-id knob plus, since Phase 4 of
// docs/plans/plan-cross-encoder-reranking.md, `maxConcurrent` — the cap
// `BoundedConcurrencyReranker` (`@knowhow/reranking`) enforces on its
// wrapped adapter. This knob configures a reranking/-owned adapter, so it
// lives in reranking/'s own namespace, not search/'s — architecture rule
// 13: "A module's adapters, credentials, and feature flags are wired under
// that module's own config namespace at the composition root, never
// commingled with another module's config, so its configuration can be
// lifted wholesale if it's extracted." (Previously shipped as
// `SearchConfig.rerankMaxConcurrent`/`SEARCH_RERANK_MAX_CONCURRENT` —
// plan-audit finding, fixed 2026-08-13: search/app's `Search` only ever
// consumes `rerankEnabled`/`rerankTopN`/`rerankTimeoutMs`, never the
// concurrency cap, which is wired directly into the `Reranker` decorator at
// the composition root instead.) `packages/reranking/`'s `XenovaReranker`
// has no opinion on what the default model should be — that lives in the
// adapter's own `DEFAULT_RERANKING_MODEL` constant, not here;
// `BoundedConcurrencyReranker`'s own `DEFAULT_MAX_CONCURRENT` is the
// equivalent default for the concurrency cap.

import { parseOptionalPositiveInteger } from "./parse-number.js";

export interface RerankingConfig {
  model?: string;
  maxConcurrent?: number;
}

export function loadRerankingConfig(): RerankingConfig {
  const model = process.env.RERANKING_MODEL;
  return {
    // Blank falls through to `undefined` (so the caller's `?? DEFAULT_RERANKING_MODEL`
    // fallback applies), mirroring `parseOptionalNumber`'s blank-is-unset convention
    // (parse-number.ts) — without this, `RERANKING_MODEL=""` (a plausible
    // Doppler/compose misconfiguration: set but blank) would reach
    // `XenovaReranker`'s constructor as a literal empty model id, since its
    // own default-parameter fallback only triggers on `undefined`, not `""`
    // (code-review finding, fixed 2026-08-13).
    model: model === undefined || model.trim() === "" ? undefined : model,
    // Positive-integer only (plan-audit finding, fixed 2026-08-13): `0`
    // previously parsed as a valid `maxConcurrent`, but `BoundedConcurrencyReranker`'s
    // default-parameter fallback only triggers on `undefined`, not on an
    // explicit `0` — so `RERANKING_MAX_CONCURRENT=0` used to silently reject
    // every `scorePairs` call (permanent fallback) instead of either
    // disabling the cap or falling back to `DEFAULT_MAX_CONCURRENT`.
    maxConcurrent: parseOptionalPositiveInteger("RERANKING_MAX_CONCURRENT", process.env.RERANKING_MAX_CONCURRENT),
  };
}

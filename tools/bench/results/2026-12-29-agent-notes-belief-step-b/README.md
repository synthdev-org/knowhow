# Phase 5 Step B: real-model belief quality (2026-12-29)

## Pre-registered rule (written BEFORE any run; not tuned afterwards)

Material: `tools/fixtures/agent-notes-noise-set.json` (18 seeded org notes, 3 duplicate clusters, 2 conflict pairs, 8 questions), k = 5,
3 runs. Titles are the first 8 words of each note (the fixture has none). The production `ObserveNotes` job and `ChatBeliefModel`
prompts run unchanged; only the model is real (Qwen4-35B-A3B IQ4_XS via seppia, temperature 0). The groups the model actually wrote
replace the deterministic stand-in in `measureNoise`.

Verdict is POSITIVE only if in EVERY run all of these hold:
1. recall@5 with beliefs on >= recall@5 with beliefs off;
2. duplicate rate on <= half of off; 3. conflict rate on <= half of off;
4. zero false merges (no belief whose evidence spans more than one fixture unit);
5. every belief that merges a conflict pair states the newer note's changed number;
6. zero model errors and zero rejected replies.
NEGATIVE if any of 1-5 fails in any run. INCONCLUSIVE if 1-5 hold but 6 fails.

Scope limit (stated up front): this is the seeded 18-note set with hashed bag-of-words vectors, not real notes or the real embedder.
Even a POSITIVE does not meet the mental-models gate's wording "positive on real notes"; it only shows the real model does the job on
a set whose answers are known. No real tenant notes were used (the shared dev DB is off limits).

## Result (2026-12-29): POSITIVE on the seeded set, under the scope limit above

Model: Qwen4-35B-A3B-UD-IQ4_XS served by seppia (RTX 4090, `--quant kv=int8`, temperature 0, `--model-id seppia`) in a docker container
bound to 127.0.0.1:8003, stopped after the run. Scratch DB `knowhow_test` for the ranking arm only. Raw output: `report.json`,
`run{1,2,3}-metrics.json` (written beliefs included), `run{1,2,3}-transcript.json` (every prompt and reply).

| k=5, 3 runs | beliefs off | beliefs on (real model) |
|---|---|---|
| duplicate rate | 0.15, 0.175, 0.175 | 0, 0, 0 |
| conflict rate | 0.25 | 0 |
| recall@5 | 1.0 | 1.0 |

Each run: 5 beliefs, 3 of 3 duplicate clusters merged, 2 of 2 conflict pairs merged with the newer value stated, 0 false merges,
0 model errors, 0 rejected replies, 6 model calls (1 grouping + 5 belief writes). Every pre-registered criterion held in every run.
Temperature 0 makes the three runs near-identical, so they are one sample, not three. The off-arm duplicate rate varies 0.15 to 0.175
between runs because equal-score ties rank in an arbitrary order.

Harness fix made before the reported run (not a tuning step): the first run used refs such as `retry-a`, which told the model the
answer; it was discarded (also POSITIVE) and the reported runs use opaque 10-hex note keys.

Not measured: real notes, the real embedder, notes with authored titles, larger sets (the grouping call sends titles only, in batches
of 200), private-note partitions, cost in USD, the wall-clock job interval. A second model was not tried.

Reproduce (seppia container as in `~/models/seppia/run.sh` but `serve`, `-p 127.0.0.1:8003:8003`, `--host 0.0.0.0 --model-id seppia --temperature 0`):
```
doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test LLM_BASE_URL=http://127.0.0.1:8003/v1 LLM_MODEL=seppia \
  pnpm run bench:agent-notes-belief-real -- --out tools/bench/results/2026-12-29-agent-notes-belief-step-b --runs 3 --k 5
```
Code: base `180b7c9` plus this branch's `tools/agent-notes-belief-real.ts`; `tools/agent-notes-noise-check.ts` gained optional model groups
(default output unchanged: re-run gives 0.15 / 0.25 / 1.0 off, 0 / 0 / 1.0 on).

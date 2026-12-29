# LongMemEval-S, 20-question pilot (2026-12-28)

First end-to-end QA run of `pnpm bench:qa` (tools/bench/qa-cli.ts). Recorded as a pilot, not as a quotable score:
20 questions, one local model answering and judging, judge prompts unverified. Read "Caveats" before citing any number.

## Result

| | Correct | Accuracy |
|---|---|---|
| Overall | 16 of 20 | 80% |
| Task-averaged (mean of 6 question types) | | 85% |
| Abstention questions (`_abs`) | 3 of 4 | 75% |
| single-session-user | 2 of 2 | 100% |
| single-session-assistant | 3 of 3 | 100% |
| single-session-preference | 1 of 1 | 100% |
| multi-session | 5 of 6 | 83% |
| knowledge-update | 2 of 3 | 67% |
| temporal-reasoning | 3 of 5 | 60% |

Wilson 95% interval for 16 of 20: about 58% to 92%. Per question: about 2.8 s search + answer + judge.
Retrieval shape: 200 hits over 20 questions, 141 propositions and 59 chunks (70% propositions); average context 4.8k
characters (the raw-chunk smoke run averaged about 14k). Whether the short context cost accuracy is not tested.

## Configuration

- Data: `longmemeval_s_cleaned.json` (500 questions, 19,195 unique sessions), a seeded random sample of 20 (`--seed 1`,
  not stratified; 4 abstention questions, about 20% against about 6% in the full set). 939 unique sessions ingested.
- Ingest: real `DocumentIngest` path, live LLM enrichment (prefix fusion, propositions, entities, components/recurrence),
  each session ingested once and scoped `project:lme-<question_id>` for every question whose haystack holds it.
- Search: `knowhow_search` with `scope_mode: "strict"` on the question's own scope, top-k 10, rerank on; the full text of
  each truncated hit is fetched (as an agent would with `knowhow_fetch`) before answering.
- Model: seppia (Qwen4-35B-A3B-UD-IQ4_XS, local RTX 4090) for enrichment, answering AND judging; answer and judge calls
  had thinking off; enrichment ran with `LLM_DISABLE_THINKING=true`, `LLM_MAX_CONCURRENCY=4`.
- Embedder `Xenova/all-MiniLM-L6-v2`. Code: git `4345c3e` plus uncommitted changes (the bench:qa files, the LM Studio
  adapter's `chatTemplateKwargs` option, `eval-support.ts` env vars); the sha alone does not reproduce the run.
- Ingestion took about 5 hours (about 19 to 22 s per session).

Reproduce (needs `seppia serve` on 127.0.0.1:8003 and the dataset downloaded from
<https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned>):

```
doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test GOLDEN_SET_LLM_PROVIDER=lm-studio \
  LLM_BASE_URL=http://127.0.0.1:8003/v1 LLM_MODEL=seppia LLM_MAX_CONCURRENCY=4 LLM_DISABLE_THINKING=true \
  pnpm run bench:qa --data longmemeval_s_cleaned.json --out <dir> --limit-questions 20 --seed 1 --concurrency 4
```

## Caveats

- The same local model answers and judges. The reference LongMemEval setup uses a different judge model.
- The judge prompts in `tools/bench/qa.ts` were reconstructed from memory and not diffed against the official
  `evaluate_qa.py`.
- 20 questions: wide error bars; temporal-reasoning (n=5) and knowledge-update (n=3) are too few to read.
- The `hypothesis` field of `results.jsonl` holds model output; `gold` is the dataset answer. LongMemEval is MIT licensed.
- Not comparable with published Hindsight or other vendor figures (different judge, sample and pipeline).
- The run's tenant and documents remain in `knowhow_test` (no purge port); reset that database.

Files: `report.json` (summary and environment), `results.jsonl` (one record per question: verdict, hypothesis, gold, hit
types, context size, seconds).

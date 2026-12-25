# Layer 4 deterministic-extractor gate (Phase 6a), 2026-12-25

**Result: NOT RUN.** No numbers below are measured; none are invented.

## Pre-registered gate (Q8, fixed before any run)

The deterministic adapter is releasable for a source only if, on that source's labelled sample of 20 documents:
entity recall is at least 70% of the LLM adapter's; precision is not lower than the LLM adapter's; LLM calls per
document fall by at least 50%. The same constants are in `tools/entity-gate-eval.ts` (`GATE`). A source with fewer than
20 labelled documents fails the gate on its face. Changing a threshold after a run is not allowed.

## Why it did not run

1. No non-code source is indexed on this instance (Phase 0 baseline (a)), so there is no corpus to draw 20 documents per
   source type from. The owner has not named the source types to sample.
2. The sample must be hand-labelled for entities and links. An agent labelling its own sample, or an LLM judge, was not
   available in this run, and labels written by the code under test would be circular.
3. The LLM adapter's side needs a controlled ingest run against a real model; the deterministic adapter does not exist yet.

## What is built

`tools/entity-gate-eval.ts` (scorer: reuses `precisionAtK`/`recallAtK` from `@knowhow/search`; CLI `score --labels --runs`;
exit 0 pass, 3 fail, 1 usage) and `tools/entity-gate-eval.test.ts`. Label file shape: see the header of the tool; store it
under `docs/research/` with the per-document `sha256` (INV-G2).

## To run the gate

1. Owner names the source types; index 20 documents of each into the isolated test DB.
2. Hand-label entities and links per document; record each document's sha256.
3. Run the LLM adapter (record `llm_usage_log` calls per document) and, once built, the deterministic adapter.
4. `pnpm tsx tools/entity-gate-eval.ts score --labels <labels.json> --runs <runs.json>` and record the output here.
Phases 6b-6d stay unbuilt until a passing result is recorded.

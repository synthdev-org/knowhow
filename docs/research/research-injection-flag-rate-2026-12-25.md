# Injection detector flagged fraction (Phase 5 measurement, 2026-12-25)

Plan: `docs/plans/plan-rag-gaps-2026-12.md` Phase 5, "Measure". Tool: `tools/injection-flag-rate.ts` (read-only: `BEGIN READ ONLY`,
tenant-scoped per tenant, prints counts only, never content or refs).

Run: `doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test npx tsx tools/injection-flag-rate.ts`

| source | chunks scanned | flagged | fraction |
|---|---|---|---|
| `golden-harness-corpus` (this repository's own docs, loaded by the eval harness) | 469 | 0 | 0.0000 |

What this does and does not show:

- It is the only corpus in the isolated `knowhow_test` database. It is technical documentation, not webhook, Slack or agent-note
  text, so a 0 flagged result says the closed patterns do not fire on normative engineering prose. It says nothing about the rate on
  untrusted sources.
- **Not measured:** the dogfood instance (no non-code source is indexed there, Phase 0 baseline (a)), and any source with hostile or
  chatty content. The default stays **off** (Q5) until a run over a real mixed corpus is recorded, by source, with this tool
  (`SAMPLE=<n>` bounds the read, default 5000 chunks per tenant).
- Detector behaviour change found by law LI2 in this phase: the unfolded `download-and-run` pattern now ignores invisible
  characters, so `curl ... | sh` padded with zero-width characters is flagged. It changes verdicts only for text that contains invisible
  characters inside that pattern; the existing `conventions/` tests and the old-versus-new equivalence test are unchanged.

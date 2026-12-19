// Propose-and-Measure (docs/specs/spec-codebase-conventions.md, decision log 2026-12-19). Builds the vocabulary sheet,
// asks the proposer (a port; a language model behind it) for hypotheses in up to two rounds, parses them strictly,
// measures each one exactly over the corpus, gates and ranks them. The model's only output is integer references:
// no model text reaches any claim. ANY failure of the proposer (error, timeout, malformed answer) leaves the claims
// it did not produce out and never throws: the caller then publishes the deterministic ARM-0 claims alone. One call
// at a time, in order. Not wired into a composition root; the offline experiment drives it.
import { withTimeout } from "@knowhow/timeouts";

import type { MeasuredItem } from "../domain/dtos.js";
import type { HypothesisCorpus } from "../domain/hypothesis-corpus.js";
import { measureHypothesis, selectHypothesisClaims, type MeasuredHypothesis } from "../domain/hypothesis-claims.js";
import { parseProposal, type EnvelopeReason, type ParseReason } from "../domain/hypothesis-parse.js";
import { buildPrompt, roundResults, type PromptVariant } from "../domain/hypothesis-prompt.js";
import { buildHypothesisSheet } from "../domain/hypothesis-sheet.js";
import { NOOP_METRICS, type ConventionHypothesisProposer, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";

export const DEFAULT_CALL_TIMEOUT_MS = 5 * 60_000;

export interface MineHypothesesDeps {
  proposer: ConventionHypothesisProposer;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  callTimeoutMs?: number;
}

export interface MineHypothesesInput {
  tenantId: string;
  corpus: HypothesisCorpus;
  /** The deterministic items already measured (shown to the model, and the subsumption baseline). */
  arm0Items: readonly MeasuredItem[];
  /** Package count of the repository (vacuity rule 1 context). */
  packages: number;
  variant: PromptVariant;
  /** Shuffles the order of the sheet's lists; absent keeps the deterministic order. */
  seed?: number;
  /** 1 or 2 rounds; default 2. */
  rounds?: 1 | 2;
}

export type MineFailure = "proposer_error" | "timeout" | `envelope_${EnvelopeReason}`;

export interface MineHypothesesResult {
  /** Every measured hypothesis with its final status (kept ones carry `claim`). */
  measured: MeasuredHypothesis[];
  /** The kept ones, ranked: what ARM-1 may publish. */
  selected: MeasuredHypothesis[];
  invalid: { round: number; index: number; reason: ParseReason }[];
  calls: number;
  /** The first failure; claims from rounds that completed are still returned. */
  failure?: MineFailure;
  /** For the experiment record: what was sent and what came back, per round. */
  transcript: { round: number; prompt: string; raw: unknown }[];
}

export class MineHypotheses {
  constructor(private readonly deps: MineHypothesesDeps) {}

  async execute(input: MineHypothesesInput): Promise<MineHypothesesResult> {
    const { proposer, log } = this.deps;
    const metrics = this.deps.metrics ?? NOOP_METRICS;
    const sheet = buildHypothesisSheet(input.corpus, input.arm0Items, { ...(input.seed !== undefined ? { seed: input.seed } : {}) });
    const result: MineHypothesesResult = { measured: [], selected: [], invalid: [], calls: 0, transcript: [] };
    const all = new Map<string, MeasuredHypothesis>();
    let final: MeasuredHypothesis[] = [];
    let prior: ReturnType<typeof roundResults> | undefined;

    for (const round of input.rounds === 1 ? [1] : [1, 2]) {
      const prompt = buildPrompt(input.variant, sheet, prior);
      let raw: unknown;
      result.calls++;
      try {
        raw = (await withTimeout(proposer.propose({ tenantId: input.tenantId, prompt }), this.deps.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, "conventions hypothesis proposal")).raw;
      } catch (e) {
        result.failure ??= e instanceof Error && e.name === "TimeoutError" ? "timeout" : "proposer_error";
        metrics.count("conventions_hypothesis_calls_total", { outcome: result.failure });
        log.event("conventions.hypotheses_failed", { round, reason: result.failure }); // no error text: it could carry model or repo content
        break;
      }
      result.transcript.push({ round, prompt, raw });
      const parsed = parseProposal(raw, sheet);
      for (const i of parsed.invalid) result.invalid.push({ round, ...i });
      if (parsed.fatal) {
        result.failure ??= `envelope_${parsed.fatal}`;
        metrics.count("conventions_hypothesis_calls_total", { outcome: "malformed" });
        break;
      }
      metrics.count("conventions_hypothesis_calls_total", { outcome: "ok" });
      for (const { hypothesis } of parsed.hypotheses) {
        const m = measureHypothesis(hypothesis, input.corpus, { packages: input.packages });
        if (!all.has(m.hash)) all.set(m.hash, m);
      }
      final = selectHypothesisClaims([...all.values()], input.arm0Items);
      prior = roundResults(parsed, new Map(final.map((m) => [m.hash, m] as const)));
    }
    result.measured = final;
    result.selected = final.filter((m) => m.status === "kept");
    return result;
  }
}

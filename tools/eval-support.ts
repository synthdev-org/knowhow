// Shared plumbing for this repo's standalone eval/ops scripts
// (golden-set-search-eval.ts, provider-contract-check.ts) — both mirror
// apps/server/src/main.ts's `selectRawChatModel` + "always wrap in
// InstrumentedChatModel before handing to enrichment/" wiring, but main.ts
// is apps/server's composition root, not an importable package, so it can't
// be imported directly (same reasoning both scripts' own header comments
// already gave for why this used to be duplicated verbatim between them).
// Neither script is part of any package's importable barrel (architecture
// rule 14 governs module public surfaces, not one-off ops/eval tooling like
// this) — this file is a plain sibling in `tools/`, not a new module.
import { BedrockChatModel, LmStudioChatModel, type RawChatModel } from "@knowhow/llm-provider";
import { type RecordUsageInput, type UsageRecorder } from "@knowhow/llm-usage";
import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

/** Every eval script runs against exactly one already-provisioned/no tenant
 * concept of its own — resolution always trivially succeeds, `dbTarget: null`
 * (the default pool). */
export const NOOP_TENANT_RESOLVER: TenantResolver = {
  async resolve(): Promise<TenantResolution> {
    return { ok: true, dbTarget: null };
  },
};

/** Captures `RecordUsage` writes in memory instead of a real usage ledger —
 * these scripts never touch Postgres for usage tracking. */
export class CapturingUsageRecorder implements UsageRecorder {
  readonly entries: RecordUsageInput[] = [];

  async record(entry: RecordUsageInput & { tenantId: string }): Promise<void> {
    this.entries.push(entry);
  }
}

/** Mirrors apps/server/src/config/reconciliation.config.ts's (and, since
 * Phase 4 of docs/plans/plan-cross-encoder-reranking.md, search.config.ts's
 * `SEARCH_RERANK_ENABLED`) `enabledUnlessLiterallyFalse` convention: default
 * ON, disables only on the literal string `"false"`. Kept here rather than
 * inline per-script so any eval script whose gated feature ships default-on
 * in production uses the SAME parsing behavior its harness run does — a
 * mismatch there would mean a bare/unset env var produces a different
 * default in the harness than in production. */
export function enabledUnlessLiterallyFalse(raw: string | undefined): boolean {
  return raw !== "false";
}

/** Mirrors apps/server/src/main.ts's `selectRawChatModel` for exactly the
 * two providers these scripts exercise (vertex is out of scope — the plan
 * only names LM Studio/dogfood and Bedrock/managed, docs/ops/hosting.md's
 * actual deployed pair). */
export function buildRawChatModel(provider: "lm-studio" | "bedrock"): RawChatModel {
  if (provider === "bedrock") {
    const region = process.env.BEDROCK_REGION;
    if (!region) {
      throw new Error(`BEDROCK_REGION is required when provider=bedrock`);
    }
    const modelId = process.env.BEDROCK_MODEL_ID ?? "anthropic.claude-3-5-sonnet-20241022-v2:0";
    return new BedrockChatModel({ region, modelId });
  }

  const baseUrl = process.env.LLM_BASE_URL ?? "http://localhost:1234/v1";
  const model = process.env.LLM_MODEL ?? "qwen/qwen3.6-27b";
  const maxConcurrency = parseMaxConcurrency(process.env.LLM_MAX_CONCURRENCY);
  // LLM_DISABLE_THINKING=true asks a reasoning model (e.g. Qwen served by seppia) not to think before answering.
  const chatTemplateKwargs = process.env.LLM_DISABLE_THINKING === "true" ? { enable_thinking: false } : undefined;
  return new LmStudioChatModel({
    baseUrl,
    model,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(chatTemplateKwargs !== undefined ? { chatTemplateKwargs } : {}),
  });
}

/** LLM_MAX_CONCURRENCY: unset keeps the adapter's default of 1; anything but a positive integer fails loudly. */
export function parseMaxConcurrency(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`LLM_MAX_CONCURRENCY must be a positive integer, got "${raw}"`);
  return Number(raw);
}

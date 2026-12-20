// SyncRules (docs/plans/plan-conventions-sourced-rules.md R12): merge one generation's rule candidates into `convention_rule`. Idempotent; a new ruleId is
// `pending`; an existing one keeps its status; `rejected`/`suspended` are never touched; a stored rule goes `stale` only after a complete read of the container and
// only if its own file was harvested in full, so a transient read failure or a file-cap truncation can never un-publish approved rules; a file now skipped
// whole (a secret) stales its rules regardless. A purge that landed since the run began (epoch) makes this a no-op.
import type { RuleUnit } from "../domain/dtos.js";
import { NOOP_METRICS, type ConventionRuleStore, type ConventionRunStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";

export interface SyncRulesDeps {
  rules: ConventionRuleStore;
  runs: ConventionRunStore;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
}

export interface SyncRulesInput {
  tenantId: string;
  profileId: string;
  candidates: readonly RuleUnit[];
  complete: boolean;
  /** Per-path state from the evidence (`EvidenceBundle.ruleSources`). */
  skippedPathKeys?: readonly string[];
  unfinishedPaths?: readonly string[];
  sourceHashes: Readonly<Record<string, string>>;
  /** The run epoch observed when the run started. */
  epoch: number;
}

/**
 * Container-level completeness: true only when every file was read (no file-count, byte or batch truncation) and the harvest ran. Per-file completeness
 * (too broad, caps, extractor failure, a file skipped whole) is `ruleSources`, applied per path by `planSync`: one bad file no longer freezes every rule.
 */
export function isHarvestComplete(bundle: Pick<EvidenceBundle, "rulesHarvest" | "stats">): boolean {
  return bundle.rulesHarvest !== undefined && !bundle.stats.truncated && bundle.stats.skipped.length === 0;
}

export class SyncRules {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: SyncRulesDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(input: SyncRulesInput): Promise<"synced" | "cancelled"> {
    const { tenantId, profileId } = input;
    if (((await this.deps.runs.get(tenantId, profileId))?.epoch ?? 0) !== input.epoch) return "cancelled";
    const counts = await this.deps.rules.sync(tenantId, profileId, input.candidates, { nowIso: this.now().toISOString(), complete: input.complete, skippedPathKeys: input.skippedPathKeys, unfinishedPaths: input.unfinishedPaths, sourceHashes: input.sourceHashes });
    for (const [disposition, n] of Object.entries(counts)) if (n > 0) this.metrics.count("conventions_rules_total", { disposition }, n);
    // Counts only, never a quote.
    this.deps.log.event("conventions.rules_synced", { tenantId, profileId, complete: input.complete, ...counts });
    return "synced";
  }
}

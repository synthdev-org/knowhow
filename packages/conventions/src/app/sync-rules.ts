// SyncRules (docs/plans/plan-conventions-sourced-rules.md R12): merge one generation's rule candidates into `convention_rule`. Idempotent; a new ruleId is
// `pending`; an existing one keeps its status; `rejected`/`suspended` are never touched; a stored rule goes `stale` only after a COMPLETE harvest, so a
// transient read failure or a file-cap truncation can never un-publish approved rules. A purge that landed since the run began (epoch) makes this a no-op.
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
  sourceHashes: Readonly<Record<string, string>>;
  /** The run epoch observed when the run started. */
  epoch: number;
}

/**
 * True only when every rule-source file of every class was harvested in full: no class failed, no file cap, no file skipped as too large, none cut for
 * breadth. Conservative on purpose: anything doubtful keeps rows as they are.
 */
export function isHarvestComplete(bundle: Pick<EvidenceBundle, "rulesHarvest" | "stats">): boolean {
  const h = bundle.rulesHarvest;
  if (h === undefined || h.failedClasses.length > 0 || bundle.stats.truncated || bundle.stats.skipped.length > 0) return false;
  return !Object.values(h.abstained).some((reasons) => (reasons?.file_too_broad ?? 0) > 0 || (reasons?.cap ?? 0) > 0 || (reasons?.skipped_whole ?? 0) > 0);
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
    const counts = await this.deps.rules.sync(tenantId, profileId, input.candidates, { nowIso: this.now().toISOString(), complete: input.complete, sourceHashes: input.sourceHashes });
    for (const [disposition, n] of Object.entries(counts)) if (n > 0) this.metrics.count("conventions_rules_total", { disposition }, n);
    // Counts only, never a quote.
    this.deps.log.event("conventions.rules_synced", { tenantId, profileId, complete: input.complete, ...counts });
    return "synced";
  }
}

// The use cases behind the `ConventionRuleAdmin` port (docs/plans/plan-conventions-sourced-rules.md R18-R20): ListRules, ApproveRule/RejectRule/SuspendRule/
// ReinstateRule (+ reopen) as ONE decide, and the config-class bulk approve. Authorization (CASL admin-only) is accounts/'s; this layer enforces the
// allowlist (R20), the state machine, the audit line and the republish. Tenant and user arrive from the caller's session.
import type { RuleStatus } from "../domain/dtos.js";
import { NOOP_METRICS, type ConventionRuleStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { BULK_APPROVABLE_CLASSES, type BulkApproveInput, type BulkApproveResult, type ConventionRuleAdmin, type DecideRuleInput, type DecideRuleResult, type ListRulesInput, type ListRulesResult } from "../domain/rule-admin.js";
import type { RepublishOutcome } from "./republish-with-rules.js";

export interface ConventionRuleAdminDeps {
  rules: ConventionRuleStore;
  republish: { execute(tenantId: string, profileId: string): Promise<RepublishOutcome> };
  /** CONVENTIONS_TENANT_IDS */
  tenantIds: readonly string[];
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
}

const DEFAULT_LIMIT = 50;

export class ConventionRuleAdminService implements ConventionRuleAdmin {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: ConventionRuleAdminDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  async list(input: ListRulesInput): Promise<ListRulesResult> {
    // A tenant outside the allowlist sees an empty list, never another tenant's data (R20).
    if (!this.deps.tenantIds.includes(input.tenantId)) return { rules: [], nextCursor: null };
    const page = await this.deps.rules.list(input.tenantId, { profileId: input.profileId, status: input.status }, input.cursor ?? null, input.limit ?? DEFAULT_LIMIT);
    return { rules: page.items, nextCursor: page.nextCursor };
  }

  async decide(input: DecideRuleInput): Promise<DecideRuleResult> {
    if (!this.deps.tenantIds.includes(input.tenantId)) return { kind: "not_allowlisted" };
    const result = await this.deps.rules.decide(input.tenantId, input.profileId, input.ruleId, input.decision, input.expectedStatus, input.userId, this.now().toISOString());
    if (result.kind !== "ok") return result;
    if (!result.changed) return { ...result, republish: "none" };
    this.metrics.count("conventions_rules_decisions_total", { decision: input.decision });
    // The audit line: actor id, tenant, profile, rule id, previous and new status. Never the quote.
    this.deps.log.event("conventions.rule_decision", { tenantId: input.tenantId, userId: input.userId, profileId: input.profileId, ruleId: input.ruleId, previous: result.previous, status: result.rule.status });
    const touchesDocument = result.previous === "approved" || result.rule.status === "approved";
    return { ...result, republish: touchesDocument ? await this.deps.republish.execute(input.tenantId, input.profileId) : "none" };
  }

  async bulkApprove(input: BulkApproveInput): Promise<BulkApproveResult> {
    if (!this.deps.tenantIds.includes(input.tenantId)) return { kind: "not_allowlisted" };
    if (!BULK_APPROVABLE_CLASSES.includes(input.sourceClass)) return { kind: "prose_class_refused" };
    const ids = await this.deps.rules.approvePendingOfClass(input.tenantId, input.profileId, input.sourceClass, input.userId, this.now().toISOString());
    if (ids.length > 0) {
      this.metrics.count("conventions_rules_decisions_total", { decision: "bulk_approve" }, ids.length);
      this.deps.log.event("conventions.rule_decision", { tenantId: input.tenantId, userId: input.userId, profileId: input.profileId, bulk: true, sourceClass: input.sourceClass, count: ids.length, previous: "pending" as RuleStatus, status: "approved" as RuleStatus });
      await this.deps.republish.execute(input.tenantId, input.profileId);
    }
    return { kind: "ok", approved: ids.length };
  }
}

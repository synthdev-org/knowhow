// accounts/app's thin authorize-then-delegate wrappers around conventions/'s ConventionRuleAdmin port (docs/plans/plan-conventions-sourced-rules.md R19;
// same shape as app/projects.ts). `read` and `manage` ConventionRule are BOTH admin-only. No state-machine logic lives here: conventions/ owns it.
// tenantId and userId always come from the session, never the caller. The audit line (actor, tenant, profile, rule, previous -> new, never the quote)
// is emitted by conventions/ itself (`conventions.rule_decision`) next to the write it describes; this layer adds the management-plane event so the
// accounts log shows who acted through which door.
import type {
  BulkApproveResult,
  ConventionRuleAdmin,
  DecideRuleResult,
  ListRulesResult,
  RuleDecision,
  RuleSourceClass,
  RuleStatus,
} from "@knowhow/conventions";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export type ConventionRuleAuditLog = (entry: Record<string, unknown>) => void;
// eslint-disable-next-line no-console
const defaultAuditLog: ConventionRuleAuditLog = (entry) => console.log(`accounts: ${String(entry.event)}`, JSON.stringify(entry));

interface Acting {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
}

const canRead = (role: Role): void => {
  assertCan(defineAbilityFor(role), "read", "ConventionRule");
};
const canManage = (role: Role): void => {
  assertCan(defineAbilityFor(role), "manage", "ConventionRule");
};

export class ListAccountConventionRules {
  constructor(private readonly deps: { admin: Pick<ConventionRuleAdmin, "list"> }) {}
  async execute(input: { actingRole: Role; tenantId: string; profileId?: string; status?: RuleStatus; cursor?: string | null; limit?: number }): Promise<ListRulesResult> {
    canRead(input.actingRole);
    return this.deps.admin.list({ tenantId: input.tenantId, profileId: input.profileId, status: input.status, cursor: input.cursor, limit: input.limit });
  }
}

export class DecideAccountConventionRule {
  constructor(private readonly deps: { admin: Pick<ConventionRuleAdmin, "decide">; auditLog?: ConventionRuleAuditLog }) {}
  async execute(input: Acting & { profileId: string; ruleId: string; decision: RuleDecision; expectedStatus: RuleStatus }): Promise<DecideRuleResult> {
    canManage(input.actingRole);
    const result = await this.deps.admin.decide({ tenantId: input.tenantId, userId: input.actingUserId, profileId: input.profileId, ruleId: input.ruleId, decision: input.decision, expectedStatus: input.expectedStatus });
    (this.deps.auditLog ?? defaultAuditLog)({ event: "convention_rule_decided", userId: input.actingUserId, tenantId: input.tenantId, profileId: input.profileId, ruleId: input.ruleId, decision: input.decision, outcome: result.kind });
    return result;
  }
}

export class BulkApproveAccountConventionRules {
  constructor(private readonly deps: { admin: Pick<ConventionRuleAdmin, "bulkApprove">; auditLog?: ConventionRuleAuditLog }) {}
  async execute(input: Acting & { profileId: string; sourceClass: RuleSourceClass }): Promise<BulkApproveResult> {
    canManage(input.actingRole);
    const result = await this.deps.admin.bulkApprove({ tenantId: input.tenantId, userId: input.actingUserId, profileId: input.profileId, sourceClass: input.sourceClass });
    (this.deps.auditLog ?? defaultAuditLog)({ event: "convention_rules_bulk_approved", userId: input.actingUserId, tenantId: input.tenantId, profileId: input.profileId, sourceClass: input.sourceClass, outcome: result.kind });
    return result;
  }
}

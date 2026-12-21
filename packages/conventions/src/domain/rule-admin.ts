// The narrow port accounts/ consumes (docs/plans/plan-conventions-sourced-rules.md R19; architecture rule 14: the barrel's only door into the rule
// approval use cases). Owned by conventions/ (rule 3). Plain data. Tenant and user come from the caller's session, never from a request body.
import type { ConventionRuleRecord, RuleDecision, RuleSourceClass, RuleStatus } from "./dtos.js";

export interface ListRulesInput {
  tenantId: string;
  profileId?: string;
  status?: RuleStatus;
  cursor?: string | null;
  limit?: number;
}
export interface ListRulesResult {
  /** The RAW stored rows: `text` is exactly what was harvested (all characters), never defanged or truncated. */
  rules: ConventionRuleRecord[];
  nextCursor: string | null;
}

export interface DecideRuleInput {
  tenantId: string;
  userId: string;
  profileId: string;
  ruleId: string;
  decision: RuleDecision;
  expectedStatus: RuleStatus;
}
export type DecideRuleResult =
  | { kind: "ok"; rule: ConventionRuleRecord; changed: boolean; previous: RuleStatus; republish: "published" | "deferred" | "none" }
  | { kind: "not_found" }
  | { kind: "conflict"; current: RuleStatus }
  | { kind: "refused"; current: RuleStatus }
  /** The tenant is outside CONVENTIONS_TENANT_IDS (R20): it must not accumulate approvals that would publish later. */
  | { kind: "not_allowlisted" };

export interface BulkApproveInput {
  tenantId: string;
  userId: string;
  profileId: string;
  sourceClass: RuleSourceClass;
}
export type BulkApproveResult = { kind: "ok"; approved: number } | { kind: "not_allowlisted" } | { kind: "prose_class_refused" };

export interface ConventionRuleAdmin {
  list(input: ListRulesInput): Promise<ListRulesResult>;
  decide(input: DecideRuleInput): Promise<DecideRuleResult>;
  /** Config-derived classes only, and within them only settings and commands: a prose class (agent-doc, contributor-doc, adr) is refused and a `sentence` unit
   *  (a config's free-text `comment:`/`message:`) is skipped, because every prose quote is approved individually. */
  bulkApprove(input: BulkApproveInput): Promise<BulkApproveResult>;
}

/** Classes whose text is tool configuration rather than free prose (the only ones a bulk approve may cover). */
export const BULK_APPROVABLE_CLASSES: readonly RuleSourceClass[] = ["dep-cruiser", "eslint", "biome", "tsconfig", "ci", "hooks", "scripts"];

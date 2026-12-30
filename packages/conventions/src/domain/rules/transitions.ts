// The approval state machine (docs/plans/plan-conventions-sourced-rules.md R11) and the regeneration merge (R12). Pure: the Postgres store and the
// in-memory fake both call these, so there is ONE statement of the rules. `stale` rows take no decision (they are restored by regeneration only).
import type { ConventionRuleRecord, RuleDecision, RuleStatus, RuleUnit } from "../dtos.js";
import { pathKeyOf } from "./normalise.js";
import { fingerprint } from "../profile-identity.js";

export const RULE_DECISIONS: readonly RuleDecision[] = ["approve", "reject", "suspend", "reinstate", "reopen"];

/** decision -> { from status -> to status }. Anything not listed is refused. */
const TABLE: Record<RuleDecision, Partial<Record<RuleStatus, RuleStatus>>> = {
  approve: { pending: "approved" },
  reject: { pending: "rejected" },
  suspend: { approved: "suspended" },
  reinstate: { suspended: "approved" },
  reopen: { rejected: "pending" },
};
const TARGET: Record<RuleDecision, RuleStatus> = { approve: "approved", reject: "rejected", suspend: "suspended", reinstate: "approved", reopen: "pending" };

export type DecisionPlan =
  | { kind: "apply"; next: RuleStatus }
  /** The rule is already where the decision leads: idempotent success, nothing written. */
  | { kind: "noop" }
  /** `expectedStatus` no longer matches (a concurrent decision or a regeneration). */
  | { kind: "conflict" }
  /** No such transition from the current status. */
  | { kind: "refused" };

export function planDecision(current: RuleStatus, decision: RuleDecision, expected: RuleStatus): DecisionPlan {
  if (current === TARGET[decision]) return { kind: "noop" };
  if (current !== expected) return { kind: "conflict" };
  const next = TABLE[decision][current];
  return next === undefined ? { kind: "refused" } : { kind: "apply", next };
}

/** Days a stale row is kept before it is deleted (never `rejected`/`suspended`: suppression must survive). */
export const STALE_RETENTION_DAYS = 90;

export interface SyncContext {
  nowIso: string;
  /** True only when every file of the container was read (no file-count, byte or batch truncation, R12): otherwise a vanished rule may just be an unread file. */
  complete: boolean;
  /** Opaque keys (`pathKeyOf`) of rule-source files removed by the skip verdict (a secret now): their stored rules go stale even on an incomplete run, so they leave the published set. */
  skippedPathKeys?: readonly string[];
  /** Files not harvested in full (too broad, over a cap, extractor failure, unread): their stored rules are never staled by this run. */
  unfinishedPaths?: readonly string[];
  /** path -> the file's truncated content hash. */
  sourceHashes: Readonly<Record<string, string>>;
}
export interface SyncPlan {
  upserts: ConventionRuleRecord[];
  deletes: string[];
  counts: { inserted: number; refreshed: number; restored: number; staled: number; deleted: number };
}

/** Merge a harvest into the stored rows of ONE profile. Status of an existing ruleId is never reset; `rejected`/`suspended` are never touched; a stored rule
 *  absent from the candidates goes `stale` only on a complete harvest. */
export function planSync(tenantId: string, profileId: string, existing: readonly ConventionRuleRecord[], candidates: readonly RuleUnit[], ctx: SyncContext): SyncPlan {
  const plan: SyncPlan = { upserts: [], deletes: [], counts: { inserted: 0, refreshed: 0, restored: 0, staled: 0, deleted: 0 } };
  const seen = mergeCandidates(plan, tenantId, profileId, existing, candidates, ctx);
  sweepExisting(plan, existing, seen, ctx);
  return plan;
}

/** Upsert each distinct candidate (insert / restore a stale row / refresh); returns the ruleIds seen. */
function mergeCandidates(plan: SyncPlan, tenantId: string, profileId: string, existing: readonly ConventionRuleRecord[], candidates: readonly RuleUnit[], ctx: SyncContext): Set<string> {
  const byId = new Map(existing.map((r) => [r.ruleId, r] as const));
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.ruleId)) continue;
    seen.add(c.ruleId);
    const prior = byId.get(c.ruleId);
    const content = { ...c, sourceHash: ctx.sourceHashes[c.path] ?? "", lineHash: fingerprint(c.text), lastVerifiedAt: ctx.nowIso };
    if (prior === undefined) {
      plan.upserts.push({ ...content, tenantId, profileId, status: "pending", statusBeforeStale: null, firstSeenAt: ctx.nowIso, decidedBy: null, decidedAt: null });
      plan.counts.inserted++;
    } else if (prior.status === "stale") {
      plan.upserts.push({ ...prior, ...content, status: prior.statusBeforeStale ?? "pending", statusBeforeStale: null });
      plan.counts.restored++;
    } else {
      plan.upserts.push({ ...prior, ...content });
      plan.counts.refreshed++;
    }
  }
  return seen;
}

function sweepExisting(plan: SyncPlan, existing: readonly ConventionRuleRecord[], seen: ReadonlySet<string>, ctx: SyncContext): void {
  const skipped = toSet(ctx.skippedPathKeys);
  const unfinished = toSet(ctx.unfinishedPaths);
  const cutoff = Date.parse(ctx.nowIso) - STALE_RETENTION_DAYS * 86_400_000;
  for (const r of existing) {
    if (seen.has(r.ruleId)) continue;
    if (r.status === "stale") {
      if (Date.parse(r.lastVerifiedAt) < cutoff) deleteRow(plan, r);
    } else if (shouldStale(r, ctx.complete, skipped, unfinished)) {
      plan.upserts.push({ ...r, status: "stale", statusBeforeStale: isLive(r) ? r.status : null }); // the column only allows pending|approved: a suspended or rejected row comes back pending, never published without a fresh approval
      plan.counts.staled++;
    }
  }
}

function toSet(xs: readonly string[] | undefined): Set<string> {
  return new Set(xs ?? []);
}

function deleteRow(plan: SyncPlan, r: ConventionRuleRecord): void {
  plan.deletes.push(r.ruleId);
  plan.counts.deleted++;
}

function isLive(r: ConventionRuleRecord): r is ConventionRuleRecord & { status: "pending" | "approved" } {
  return r.status === "pending" || r.status === "approved";
}

// A skipped (secret) file stales EVERY live row, suspended and rejected too: a reinstate (suspended) or reopen+approve (rejected) would otherwise publish a rule from a secret-holding file. Regeneration brings them back `pending` (a rejection from before the secret is not remembered; shortcut: no column value for it).
function shouldStale(r: ConventionRuleRecord, complete: boolean, skipped: ReadonlySet<string>, unfinished: ReadonlySet<string>): boolean {
  return skipped.has(pathKeyOf(r.path)) || (complete && !unfinished.has(r.path) && isLive(r));
}

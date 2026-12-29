// Admin-only partial update of the tenant's shared-memory costing settings (plan-agent-memory.md Phase 4,
// spec-shared-memory.md P4-D1/P4-D6). Validates before any port call, writes an audit line (log-only, not a durable table; field names and scalar
// before/after values only: every setting is a bool, number or closed-enum string, never free text) and counts each change.
import { MEMORY_COSTING_FIELDS, validateMemoryCostingPatch, type MemoryCostingAdmin, type MemoryCostingPatch, type MemoryCostingView } from "@knowhow/indexing";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { ValidationError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";

const BUDGET_FIELDS = ["observationsEnabled", "spendLimitMicroUsd", "perRunTokenCap"] as const;

export interface UpdateMemoryCostingInput {
  actingRole: Role;
  actingUserId: string;
  tenantId: string;
  patch: MemoryCostingPatch;
}

export interface UpdateMemoryCostingDeps {
  memoryCostingAdmin: Pick<MemoryCostingAdmin, "get" | "set">;
  /** Whether agent-notes expiry is on; a tenant TTL would be silently ignored when it is off, so it is rejected. */
  expiryEnabled: boolean;
  auditLog?: (event: string, fields: Record<string, unknown>) => void;
  /** `memory_settings_changed_total{field}` hook; called once per changed field. */
  settingsChanged?: (field: string) => void;
  /** `memory_costing_updates_total` hook; called once per successful update (the real change count, not field edits). */
  updated?: () => void;
}

// Opt-in with a budget (OQ4, P4-D1): enabling needs a money limit or a per-run token cap, checked on the merged state.
function assertBudgetedWhenEnabled(before: MemoryCostingView, patch: MemoryCostingPatch): void {
  const merged = { ...before, ...patch };
  if (BUDGET_FIELDS.some((f) => f in patch) && merged.observationsEnabled && merged.spendLimitMicroUsd === null && merged.perRunTokenCap === null) {
    throw new ValidationError("observationsEnabled", "set a spend limit or a per-run token cap before enabling observations");
  }
}

// Reflect consent needs its own money limit (RF-D5): no default limit, a per-call token cap cannot bound a period.
function assertReflectBudgeted(before: MemoryCostingView, patch: MemoryCostingPatch): void {
  const merged = { ...before, ...patch };
  if (("reflectEnabled" in patch || "reflectSpendLimitMicroUsd" in patch) && merged.reflectEnabled && merged.reflectSpendLimitMicroUsd === null) {
    throw new ValidationError("reflectEnabled", "set a reflect spend limit before enabling reflect");
  }
}

function pickFields(view: MemoryCostingView, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(view).filter(([k]) => fields.includes(k)));
}

export class UpdateMemoryCosting {
  constructor(private readonly deps: UpdateMemoryCostingDeps) {}

  async execute(input: UpdateMemoryCostingInput): Promise<MemoryCostingView> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "MemoryCosting");
    const patch = this.validated(input.patch);
    const before = await this.deps.memoryCostingAdmin.get(input.tenantId);
    assertBudgetedWhenEnabled(before, patch);
    assertReflectBudgeted(before, patch);
    // `before` is a separate read, so two concurrent admin writes can record a stale before in the audit line (the upsert itself is atomic).
    const after = await this.deps.memoryCostingAdmin.set(input.tenantId, patch);
    const changed = MEMORY_COSTING_FIELDS.filter((f) => f in patch);
    (this.deps.auditLog ?? console.info)("accounts.memory_costing_changed", {
      tenantId: input.tenantId,
      actingUserId: input.actingUserId,
      fields: changed,
      before: pickFields(before, changed),
      after: pickFields(after, changed),
    });
    for (const f of changed) this.deps.settingsChanged?.(f);
    this.deps.updated?.();
    return after;
  }

  private validated(raw: MemoryCostingPatch): MemoryCostingPatch {
    const v = validateMemoryCostingPatch(raw);
    if (!v.ok) {
      const e = v.errors[0];
      throw new ValidationError(e?.field || "patch", e?.reason ?? "invalid patch");
    }
    if (v.patch.defaultTtlDays != null && !this.deps.expiryEnabled) {
      throw new ValidationError("defaultTtlDays", "note expiry is not enabled on this server");
    }
    return v.patch;
  }
}

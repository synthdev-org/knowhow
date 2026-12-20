// The accounts wrappers around conventions/'s ConventionRuleAdmin (docs/plans/plan-conventions-sourced-rules.md R19): CASL admin-only for read AND manage, tenant and
// user from the session, one audit line per write, nothing delegated when refused.
import { describe, expect, it, vi } from "vitest";

import { BulkApproveAccountConventionRules, DecideAccountConventionRule, ListAccountConventionRules } from "./convention-rules.js";
import { ForbiddenError } from "../domain/errors.js";

const admin = () => ({
  list: vi.fn(async () => ({ rules: [], nextCursor: null })),
  decide: vi.fn(async () => ({ kind: "not_found" as const })),
  bulkApprove: vi.fn(async () => ({ kind: "ok" as const, approved: 2 })),
});
const ACT = { tenantId: "t1", actingUserId: "u1" };
const DECIDE = { ...ACT, profileId: "conventions:r:b", ruleId: "r1", decision: "approve" as const, expectedStatus: "pending" as const };

describe("accounts convention-rule wrappers", () => {
  it("a member can neither read nor decide nor bulk-approve, and the port is never reached", async () => {
    const a = admin();
    await expect(new ListAccountConventionRules({ admin: a }).execute({ actingRole: "member", tenantId: "t1" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(new DecideAccountConventionRule({ admin: a }).execute({ ...DECIDE, actingRole: "member" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(new BulkApproveAccountConventionRules({ admin: a }).execute({ ...ACT, actingRole: "member", profileId: "p", sourceClass: "tsconfig" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(a.list).not.toHaveBeenCalled();
    expect(a.decide).not.toHaveBeenCalled();
    expect(a.bulkApprove).not.toHaveBeenCalled();
  });

  it("an admin's decision carries the session's tenant and user to the port and emits one audit line without the quote", async () => {
    const a = admin();
    const auditLog = vi.fn();
    await new DecideAccountConventionRule({ admin: a, auditLog }).execute({ ...DECIDE, actingRole: "admin" });
    expect(a.decide).toHaveBeenCalledWith({ tenantId: "t1", userId: "u1", profileId: "conventions:r:b", ruleId: "r1", decision: "approve", expectedStatus: "pending" });
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog).toHaveBeenCalledWith({ event: "convention_rule_decided", userId: "u1", tenantId: "t1", profileId: "conventions:r:b", ruleId: "r1", decision: "approve", outcome: "not_found" });
  });

  it("an admin lists with the filters, and bulk-approves with an audit line", async () => {
    const a = admin();
    const auditLog = vi.fn();
    await new ListAccountConventionRules({ admin: a }).execute({ actingRole: "admin", tenantId: "t1", status: "pending", limit: 5 });
    expect(a.list).toHaveBeenCalledWith({ tenantId: "t1", profileId: undefined, status: "pending", cursor: undefined, limit: 5 });
    await new BulkApproveAccountConventionRules({ admin: a, auditLog }).execute({ ...ACT, actingRole: "admin", profileId: "p", sourceClass: "tsconfig" });
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ event: "convention_rules_bulk_approved", sourceClass: "tsconfig", outcome: "ok" }));
  });
});

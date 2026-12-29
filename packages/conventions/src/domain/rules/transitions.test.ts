// The approval state machine and the regeneration merge (docs/plans/plan-conventions-sourced-rules.md R11, R12). Table-driven over EVERY (status, decision) pair.
import { describe, expect, it } from "vitest";

import type { ConventionRuleRecord, RuleDecision, RuleStatus } from "../dtos.js";
import { pathKeyOf } from "./normalise.js";
import { unit } from "./rule-fixtures.js";
import { planDecision, planSync, RULE_DECISIONS, STALE_RETENTION_DAYS } from "./transitions.js";

const STATUSES: RuleStatus[] = ["pending", "approved", "rejected", "suspended", "stale"];
// Allowed transitions (R11) and the idempotent no-ops (the rule already sits where the decision leads).
const ALLOWED: Record<string, RuleStatus> = { "approve:pending": "approved", "reject:pending": "rejected", "suspend:approved": "suspended", "reinstate:suspended": "approved", "reopen:rejected": "pending" };
const NOOP: Record<RuleDecision, RuleStatus> = { approve: "approved", reject: "rejected", suspend: "suspended", reinstate: "approved", reopen: "pending" };

describe("planDecision: every (status, decision) pair", () => {
  for (const decision of RULE_DECISIONS) {
    for (const status of STATUSES) {
      const key = `${decision}:${status}`;
      const want = NOOP[decision] === status ? "noop" : key in ALLOWED ? "apply" : "refused";
      it(`${key} -> ${want}`, () => {
        const plan = planDecision(status, decision, status);
        expect(plan.kind).toBe(want);
        if (plan.kind === "apply") expect(plan.next).toBe(ALLOWED[key]);
      });
    }
  }

  it("a stale expectedStatus is a conflict, but a decision that already holds is an idempotent noop whatever the caller expected", () => {
    expect(planDecision("approved", "approve", "pending")).toEqual({ kind: "noop" });
    expect(planDecision("rejected", "approve", "pending")).toEqual({ kind: "conflict" });
    expect(planDecision("pending", "reject", "approved")).toEqual({ kind: "conflict" });
  });

  it("a stale row takes no decision (regeneration alone restores it)", () => {
    for (const d of RULE_DECISIONS) expect(planDecision("stale", d, "stale").kind).toBe("refused");
  });
});

const NOW = "2026-12-20T00:00:00.000Z";
const record = (text: string, status: RuleStatus, over: Partial<ConventionRuleRecord> = {}): ConventionRuleRecord => ({
  ...unit({ text }),
  tenantId: "t", profileId: "conventions:r:main", status, statusBeforeStale: null, firstSeenAt: "2026-01-01T00:00:00.000Z", lastVerifiedAt: "2026-12-01T00:00:00.000Z",
  sourceHash: "h", lineHash: "l", decidedBy: null, decidedAt: null, ...over,
});
const ctx = (complete = true) => ({ nowIso: NOW, complete, sourceHashes: { "CONTRIBUTING.md": "abc" } });
const sync = (existing: ConventionRuleRecord[], texts: string[], complete = true) => planSync("t", "conventions:r:main", existing, texts.map((text) => unit({ text })), ctx(complete));

describe("planSync", () => {
  it("a new ruleId is pending and carries its source hash and the N1 line hash", () => {
    const plan = sync([], ["Never import the adapters package."]);
    expect(plan.upserts).toHaveLength(1);
    expect(plan.upserts[0]).toMatchObject({ status: "pending", sourceHash: "abc", firstSeenAt: NOW, decidedBy: null });
    expect(plan.upserts[0]!.lineHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each<RuleStatus>(["pending", "approved", "rejected", "suspended"])("an unchanged %s rule keeps its status and decision fields (regeneration never resets them)", (status) => {
    const r = record("Never import the adapters package.", status, { decidedBy: "u1", decidedAt: "2026-12-02T00:00:00.000Z" });
    const plan = sync([r], ["Never import the adapters package."]);
    expect(plan.upserts[0]).toMatchObject({ status, decidedBy: "u1", decidedAt: "2026-12-02T00:00:00.000Z", lastVerifiedAt: NOW });
    expect(plan.counts.refreshed).toBe(1);
  });

  it("a vanished pending/approved rule goes stale on a complete harvest and remembers its status", () => {
    for (const status of ["pending", "approved"] as const) {
      const plan = sync([record("Never import the adapters package.", status)], []);
      expect(plan.upserts[0]).toMatchObject({ status: "stale", statusBeforeStale: status });
    }
  });

  it("an INCOMPLETE harvest leaves every row untouched (a transient read failure never un-publishes an approved rule)", () => {
    const plan = sync([record("Never import the adapters package.", "approved")], [], false);
    expect(plan.upserts).toEqual([]);
    expect(plan.counts.staled).toBe(0);
  });

  it("rejected and suspended rows never go stale, so their suppression survives a harvest that no longer sees them", () => {
    const plan = sync([record("A rule that must not return.", "rejected"), record("Another rule that must stay off.", "suspended")], []);
    expect(plan.upserts).toEqual([]);
  });

  it("a stale rule that is harvested again is restored to the status it had", () => {
    const stale = record("Never import the adapters package.", "stale", { statusBeforeStale: "approved" });
    expect(sync([stale], ["Never import the adapters package."]).upserts[0]).toMatchObject({ status: "approved", statusBeforeStale: null });
    expect(sync([{ ...stale, statusBeforeStale: null }], ["Never import the adapters package."]).upserts[0]!.status).toBe("pending");
  });

  it(`deletes a stale row after ${STALE_RETENTION_DAYS} days, but never a rejected or suspended one`, () => {
    const old = "2026-01-01T00:00:00.000Z";
    const stale = record("Old stale rule that is long gone.", "stale", { lastVerifiedAt: old, statusBeforeStale: "pending" });
    const rejected = record("Old rejected rule that stays off.", "rejected", { lastVerifiedAt: old });
    const fresh = record("Recently stale rule not yet deleted.", "stale", { lastVerifiedAt: "2026-12-10T00:00:00.000Z", statusBeforeStale: "pending" });
    const plan = sync([stale, rejected, fresh], []);
    expect(plan.deletes).toEqual([stale.ruleId]);
  });

  it("a duplicate candidate is merged once", () => {
    expect(sync([], ["Never import the adapters package.", "Never import the adapters package."]).upserts).toHaveLength(1);
  });
});

describe("planSync per path (Gap 2 and 4)", () => {
  const at = (path: string, text: string, status: RuleStatus): ConventionRuleRecord => record(text, status, { path });
  const run = (existing: ConventionRuleRecord[], c: { complete: boolean; skippedPathKeys?: string[]; unfinishedPaths?: string[] }) =>
    planSync("t", "conventions:r:main", existing, [], { nowIso: NOW, sourceHashes: {}, ...c });

  it("a rule whose file is now skipped whole goes stale even when the container read was incomplete", () => {
    const plan = run([at("docs/a.md", "Never import the adapters package.", "approved"), at("docs/b.md", "Never import the domain package.", "approved")], { complete: false, skippedPathKeys: [pathKeyOf("docs/a.md")] });
    expect(plan.upserts.map((r) => [r.path, r.status])).toEqual([["docs/a.md", "stale"]]);
    expect(plan.upserts[0]!.statusBeforeStale).toBe("approved");
  });
  it("a skipped file's rejected and suspended rows go stale and return pending (a reinstate, or a reopen then approve, must not publish them)", () => {
    const plan = run([at("docs/a.md", "Never import the adapters package.", "rejected"), at("docs/a.md", "Never import the domain package.", "suspended")], { complete: true, skippedPathKeys: [pathKeyOf("docs/a.md")] });
    expect(plan.upserts.map((r) => [r.status, r.statusBeforeStale])).toEqual([["stale", null], ["stale", null]]);
  });
  it("regression (law seed 5161414134252763128): reject, file turns secret, reopen is refused because the row is stale, so nothing is publishable", () => {
    const [row] = run([at("docs/a.md", "Never import the adapters package.", "rejected")], { complete: false, skippedPathKeys: [pathKeyOf("docs/a.md")] }).upserts;
    expect(row!.status).toBe("stale");
    expect(planDecision("stale", "reopen", "rejected")).toEqual({ kind: "conflict" });
  });
  it("on a complete read, a file not harvested in full keeps its rules while every other file's vanished rules go stale", () => {
    const plan = run([at("docs/a.md", "Never import the adapters package.", "approved"), at("docs/b.md", "Never import the domain package.", "approved")], { complete: true, unfinishedPaths: ["docs/a.md"] });
    expect(plan.upserts.map((r) => [r.path, r.status])).toEqual([["docs/b.md", "stale"]]);
  });
  it("an incomplete read stales nothing but skipped files", () => {
    expect(run([at("docs/b.md", "Never import the domain package.", "approved")], { complete: false }).upserts).toEqual([]);
  });
});

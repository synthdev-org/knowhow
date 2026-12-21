// Sourced-rules approval law (docs/plans/plan-conventions-sourced-rules.md "Laws", Phase 3; always runs: no database). The REAL PublishProfile, SyncRules,
// RepublishWithRules and ConventionRuleAdminService over the in-memory ports (the SAME planners as the Postgres store).
//
// Model: one container, a fixed pool of candidate quotes, two tenants. Whatever the order of harvests (complete or truncated), decisions (fresh or stale
// expectedStatus, from either tenant), publishes and a held lease:
//   1. UNAPPROVED NEVER PUBLISHED: after any publish or non-deferred decision, the searchable document carries the quote of every rule whose stored status is
//      `approved` and of NO rule that is pending, rejected, suspended or stale;
//   2. SUPPRESSION: a rejected or suspended rule keeps its status through every harvest (regeneration never resets it);
//   3. ISOLATION: a decision made as the other tenant changes nothing;
//   4. NO UNDECIDED DRIFT: a status only ever changes through a legal transition, a harvest, or its own stale/restore.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { candidate, ID, NOW, rulesWorld, T } from "../packages/conventions/src/app/rules-test-support.ts";
import { RULE_DECISIONS } from "../packages/conventions/src/domain/rules/transitions.ts";
import type { RuleStatus } from "../packages/conventions/src/domain/dtos.ts";

const POOL = [
  "Never import the adapters package from the domain package.",
  "Always run the full test suite before opening a pull request.",
  "Do not commit generated files to the repository root.",
  "All new modules must expose a single barrel file at their root.",
].map((t) => candidate(t));
const OTHER = "tenant-b";
const STATUSES: RuleStatus[] = ["pending", "approved", "rejected", "suspended", "stale"];

class ConventionsRulesApprovalLaw extends Law {
  w = rulesWorld({ tenantIds: [T, OTHER] });
  problems: string[] = [];
  published = false;
  leaseHeld = false;

  override async beforeRun() {
    this.w = rulesWorld({ tenantIds: [T, OTHER] });
    this.problems = [];
    this.published = false;
    this.leaseHeld = false;
  }
  given() {}
  override runs() { return 120; }
  override maxActions() { return 30; }

  private async statuses(): Promise<Map<string, RuleStatus>> {
    return new Map((await this.w.rules.list(T, {}, null, 100)).items.map((r) => [r.ruleId, r.status]));
  }

  /** Invariant 1, checked only when the document was just recomposed. */
  private async documentMatchesApproved(when: string) {
    if (!this.published) return;
    const doc = this.w.content();
    const status = await this.statuses();
    for (const c of POOL) {
      const s = status.get(c.ruleId);
      const shown = doc.includes(`"${c.text}"`);
      if (shown && s !== "approved") this.problems.push(`${when}: "${c.text}" is in the document but its status is ${s ?? "absent"}`);
      if (!shown && s === "approved") this.problems.push(`${when}: "${c.text}" is approved but missing from the document`);
    }
  }

  actions() {
    const pick = { i: Gen.int(0, POOL.length - 1) };
    return [
      action("harvest", { mask: Gen.int(0, 2 ** POOL.length - 1), complete: Gen.bool() }, async ({ mask, complete }) => {
        const before = await this.statuses();
        await this.w.harvest(POOL.filter((_, i) => (mask >> i) & 1), complete);
        const after = await this.statuses();
        for (const [id, s] of before) {
          if ((s === "rejected" || s === "suspended") && after.get(id) !== s) this.problems.push(`harvest changed a ${s} rule to ${after.get(id) ?? "absent"}`);
          if (!complete && s !== "stale" && after.get(id) !== s) this.problems.push(`an incomplete harvest changed ${s} to ${after.get(id) ?? "absent"}`);
        }
      }),
      action("publish", {}, async () => {
        this.leaseHeld = false;
        await this.w.runs.upsert(T, { profileId: ID, repo: "acme/app", branch: "main", leaseExpiresAt: null });
        await this.w.publishNow();
        this.published = true;
        await this.documentMatchesApproved("after publish");
      }),
      action("holdLease", { on: Gen.bool() }, async ({ on }) => {
        this.leaseHeld = on;
        await this.w.runs.upsert(T, { profileId: ID, repo: "acme/app", branch: "main", leaseExpiresAt: on ? new Date(NOW.getTime() + 3_600_000).toISOString() : null });
      }),
      action("decide", { ...pick, decision: Gen.choice([...RULE_DECISIONS]), staleExpectation: Gen.bool(), expected: Gen.choice(STATUSES) }, async ({ i, decision, staleExpectation, expected }) => {
        const c = POOL[i]!;
        const before = (await this.statuses()).get(c.ruleId);
        const res = await this.w.decide(c.ruleId, decision, staleExpectation ? expected : (before ?? "pending"));
        if (res.kind === "ok" && res.republish === "published") await this.documentMatchesApproved(`after ${decision}`);
        const after = (await this.statuses()).get(c.ruleId);
        if (res.kind !== "ok" && after !== before) this.problems.push(`a refused decision (${res.kind}) changed ${before} to ${after}`);
      }),
      action("decideAsOtherTenant", { ...pick, decision: Gen.choice([...RULE_DECISIONS]) }, async ({ i, decision }) => {
        const before = JSON.stringify([...(await this.statuses())]);
        const res = await this.w.admin.decide({ tenantId: OTHER, userId: "u", profileId: ID, ruleId: POOL[i]!.ruleId, decision, expectedStatus: "pending" });
        if (res.kind !== "not_found") this.problems.push(`the other tenant got ${res.kind} for a rule it does not own`);
        if (JSON.stringify([...(await this.statuses())]) !== before) this.problems.push("a decision by the other tenant changed this tenant's rules");
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new ConventionsRulesApprovalLaw());

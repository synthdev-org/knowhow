// lexlegis law (plan-agent-memory.md Phase 4 LL7, built in Phase 5 with the resolver): which chat model serves an observations stage.
// For every combination of (modelTier, groupingModelTier, beliefModelTier):
//  - resolveObservationTier returns the stage's own tier when set, else the tenant's modelTier;
//  - the result is always a member of the ModelTier enum;
//  - the real ChatBeliefModel calls exactly that tier's chat and never the other ("never a third model").
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { ChatBeliefModel, runContext } from "../apps/server/src/agent-notes-runtime/compose-observations.ts";
import { resolveObservationTier } from "../apps/server/src/agent-notes-runtime/observation-model-tier.ts";

const TIERS = ["general", "indexing"] as const;
type Tier = (typeof TIERS)[number];
const arm = { override: 0, fallback: 0, sameAsGeneral: 0, sameAsIndexing: 0 };

class TierResolverLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  actions() {
    const opt = Gen.choice<Tier | null>([null, "general", "indexing"]);
    return [
      action("resolve", { modelTier: Gen.choice(TIERS), grouping: opt, belief: opt, stage: Gen.choice(["grouping", "belief"] as const) }, async ({ modelTier, grouping, belief, stage }) => {
        const settings = { modelTier, groupingModelTier: grouping, beliefModelTier: belief };
        const own = stage === "grouping" ? grouping : belief;
        const want = own ?? modelTier;
        const got = resolveObservationTier(settings, stage);
        own === null ? arm.fallback++ : arm.override++;
        arm[got === "general" ? "sameAsGeneral" : "sameAsIndexing"]++;
        if (got !== want) this.problems.push(`${JSON.stringify(settings)} ${stage}: got ${got}, want ${want}`);
        if (!TIERS.includes(got)) this.problems.push(`${stage} resolved to ${String(got)}, outside the enum`);
        // The other stage's override never leaks into this stage.
        const other = resolveObservationTier({ ...settings, [stage === "grouping" ? "beliefModelTier" : "groupingModelTier"]: TIERS.find((t) => t !== want) ?? null }, stage);
        if (other !== want) this.problems.push(`the other stage's tier changed ${stage}: ${other} != ${want}`);

        const calls = { general: 0, indexing: 0 };
        const chat = (t: Tier) => ({ generateJSON: async () => (calls[t]++, { clusters: [] }) as never });
        const model = new ChatBeliefModel({ general: chat("general"), indexing: chat("indexing") }, { llmCall: () => undefined });
        await runContext.run({ tenantId: "t", settings }, () => (stage === "grouping" ? model.group({ visibility: "org", notes: [] }) : model.write({ visibility: "org", notes: [] })));
        const used = TIERS.filter((t) => calls[t] > 0);
        if (used.length !== 1 || used[0] !== want || calls[want] !== 1) this.problems.push(`${stage} with ${JSON.stringify(settings)} called ${JSON.stringify(calls)}, want exactly one call on ${want}`);
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new TierResolverLaw());

afterAll(() => {
  // Skipped when a --law filter kept this law from running.
  if (arm.override + arm.fallback > 0) for (const v of Object.values(arm)) expect(v).toBeGreaterThan(0);
});

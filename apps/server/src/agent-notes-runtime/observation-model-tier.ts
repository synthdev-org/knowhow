// Which chat model serves an observations stage (plan-agent-memory.md "separate models", P4-D1): the stage's own tier, else the
// tenant's general `modelTier`. `general` is the LLM_PROVIDER model, `indexing` the INDEXING_LLM_PROVIDER one.
import type { MemoryCostingSettings, ModelTier } from "@knowhow/indexing";

export type ObservationStage = "grouping" | "belief";
export type ObservationTierSettings = Pick<MemoryCostingSettings, "modelTier" | "groupingModelTier" | "beliefModelTier">;

export function resolveObservationTier(settings: ObservationTierSettings, stage: ObservationStage): ModelTier {
  return (stage === "grouping" ? settings.groupingModelTier : settings.beliefModelTier) ?? settings.modelTier;
}

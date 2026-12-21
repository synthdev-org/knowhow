import type { PatternSignature } from "../engine.js";
import { atLeast, atMost, customSignal, itemSignal } from "../signal.js";

// Adjusted from the plan table (agent-assessed 2026-12-19; owner may overrule): the plan's manifest-ownership, http-client-overlap and
// deployable-pair-coupling signals have no built item, so they are not cited. Presence of a container image and of an orchestrator file
// stand in as the two further families; both correlate with the deployable count, which is why all three families are required.
const DEPLOYABLES = itemSignal({ id: "deploy.many", family: "deploy", weight: 2, required: true, phrase: "packages and the repository root containing a deployable unit, 3 or more", item: "infra:deployable-dirs", test: atLeast(3) });
const IMAGES = customSignal({ id: "containers.images", family: "containers", phrase: "kinds of container image tooling detected", resolve: (l) => (l.frameworkCount("container") > 0 ? { n: l.frameworkCount("container"), itemIds: [] } : undefined), test: atLeast(1) });
const ORCHESTRATION = customSignal({ id: "orchestration.files", family: "orchestration", phrase: "kinds of orchestration tooling detected", resolve: (l) => (l.frameworkCount("orchestrator") > 0 ? { n: l.frameworkCount("orchestrator"), itemIds: [] } : undefined), test: atLeast(1) });
const ONE_DEPLOYABLE = itemSignal({ id: "deploy.one-anti", family: "deploy", anti: true, phrase: "packages and the repository root containing a deployable unit", note: "at most 1 would contradict", item: "infra:deployable-dirs", test: atMost(1) });

export const multiDeployablePattern: PatternSignature = {
  id: "multi-deployable",
  label: "Multiple deployable services",
  minFamilies: 3,
  minWeight: 4,
  signals: [DEPLOYABLES, IMAGES, ORCHESTRATION, ONE_DEPLOYABLE],
  contradicts: ["modular-monolith"],
};

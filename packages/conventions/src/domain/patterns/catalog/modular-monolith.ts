import type { PatternSignature } from "../engine.js";
import { COMPOSE_TOP, FEW_DEPLOYABLES, MANY_DEPLOYABLES_ANTI, MM_ACYCLIC, MM_CONFIG, MM_DATA, MM_ENTRY, MM_NO_DEEP, MM_PACKAGES } from "./signals.js";

// Four independent families of eight; 4 or more deployable units contradicts it (and multi-deployable contradicts it too).
export const modularMonolithPattern: PatternSignature = {
  id: "modular-monolith",
  label: "Modular monolith",
  minFamilies: 4,
  minWeight: 6,
  signals: [MM_PACKAGES, MM_ENTRY, MM_NO_DEEP, MM_ACYCLIC, MM_DATA, MM_CONFIG, COMPOSE_TOP, FEW_DEPLOYABLES, MANY_DEPLOYABLES_ANTI],
  contradicts: ["multi-deployable"],
};

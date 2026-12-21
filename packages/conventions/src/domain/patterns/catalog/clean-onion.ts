import type { PatternSignature } from "../engine.js";
import { hexagonalPattern } from "./hexagonal.js";
import { USECASE_EITHER } from "./signals.js";

// Every Hexagonal signal object plus the use-case family, so it cites a superset of Hexagonal and hides it only then.
export const cleanOnionPattern: PatternSignature = {
  id: "clean-onion",
  label: "Clean or onion architecture",
  minFamilies: 5,
  minWeight: 8,
  signals: [...hexagonalPattern.signals, USECASE_EITHER],
  subsumes: ["hexagonal"],
};

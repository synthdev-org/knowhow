import type { PatternSignature } from "../engine.js";
import { COMPOSE_TOP, INWARD, PORTS_INNER, PORTS_OUTSIDE, PURITY_CONFINED, PURITY_INNER, PURITY_LOW } from "./signals.js";

// All four families (ports, purity, direction, compose) must be met; it does not cite the Layered signals, so it never hides Layered.
export const hexagonalPattern: PatternSignature = {
  id: "hexagonal",
  label: "Hexagonal (ports and adapters)",
  minFamilies: 4,
  minWeight: 7,
  signals: [PORTS_OUTSIDE, PORTS_INNER, PURITY_INNER, PURITY_CONFINED, INWARD, COMPOSE_TOP, PURITY_LOW],
  subsumes: ["layered"],
};

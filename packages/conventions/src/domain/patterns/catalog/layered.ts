import type { PatternSignature } from "../engine.js";
import { INWARD, ROLES_INNER_OUTER, ROLES_UNIFORM } from "./signals.js";

// 3 families (roles, uniform, direction) and weight 4 = all three; the inward direction is required (arch rule 2).
export const layeredPattern: PatternSignature = { id: "layered", label: "Layered", minFamilies: 3, minWeight: 4, signals: [ROLES_INNER_OUTER, ROLES_UNIFORM, INWARD] };

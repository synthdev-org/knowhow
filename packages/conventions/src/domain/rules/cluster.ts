// R17: candidates that restate each other (Jaccard >= 0.8 over lowercase alphanumeric tokens) collapse into the highest-priority source; the
// others become `alsoIn` (max 3) and are counted `restates_other_rule`. Sentence units only: a setting or a command is not prose to compare.
import { jaccard, tokenSet } from "./delivered-set.js";
import type { RuleUnit } from "../dtos.js";

export const SIMILARITY = 0.8;

export function clusterUnits(units: readonly RuleUnit[], prio: (u: RuleUnit) => number): { kept: RuleUnit[]; restated: number } {
  const order = [...units].sort((a, b) => prio(a) - prio(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.startLine - b.startLine || (a.ruleId < b.ruleId ? -1 : 1));
  const heads: { unit: RuleUnit; tokens: Set<string> }[] = [];
  let restated = 0;
  for (const u of order) {
    if (u.unitKind !== "sentence") { heads.push({ unit: u, tokens: new Set() }); continue; }
    const tokens = tokenSet(u.text);
    const head = heads.find((h) => h.unit.unitKind === "sentence" && jaccard(h.tokens, tokens) >= SIMILARITY);
    if (!head) { heads.push({ unit: u, tokens }); continue; }
    restated++;
    if (head.unit.alsoIn.length < 3) head.unit.alsoIn.push({ path: u.path, startLine: u.startLine });
  }
  return { kept: heads.map((h) => h.unit), restated };
}

// The closed table of verification shapes S1-S6 (docs/plans/plan-conventions-sourced-rules.md "Verification layer"). A rule is mapped to a
// checkable predicate ONLY when a shape matches the whole N1 sentence with every slot a backticked token. Anything else matches nothing and
// stays documented-only. A near-miss (a trailing qualifier, an unquoted slot) deliberately matches nothing: a qualifier changes the predicate.
// Pure; adding a shape is a plan amendment with its own oracle test.
import type { RuleUnit } from "../dtos.js";

export type ShapeMatch =
  | { shape: "forbid-import"; a: string; b: string }
  | { shape: "forbid-token"; t: string }
  | { shape: "prefer-over"; x: string; y: string }
  | { shape: "tsconfig-setting"; key: string }
  | { shape: "gate-link" }
  | { shape: "test-framework"; f: string };

const TOK = "`([^`\\s]{1,80})`";
const END = "\\s*\\.?\\s*$";
const NEG = "(?:must not|must never|should not|should never|may not|never)";

const S1: RegExp[] = [
  new RegExp(`^${TOK} ${NEG} imports? (?:from )?${TOK}${END}`, "i"), // groups: A, B
  new RegExp(`^Do not import ${TOK} (?:in|from) ${TOK}${END}`, "i"), // groups: B, A
  new RegExp(`^${TOK} must not be imported (?:by|from) ${TOK}${END}`, "i"), // groups: B, A
];
const S2: RegExp[] = [new RegExp(`^(?:Never|Do not|Don't|Avoid) (?:use|call|import|commit|write) ${TOK}${END}`, "i"), new RegExp(`^${TOK} is (?:forbidden|not allowed|prohibited)${END}`, "i")];
const S3: RegExp[] = [new RegExp(`^Use ${TOK} (?:instead of|rather than|over) ${TOK}${END}`, "i"), new RegExp(`^Prefer ${TOK} (?:to|over) ${TOK}${END}`, "i")];
const S6 = new RegExp(`^(?:Use|Write|Run) (?:tests|specs) (?:with|using|in) ${TOK}${END}`, "i");

/** A token usable as a scanned word (S2/S3 slots). */
export const SCAN_TOKEN = /^[A-Za-z0-9_.@/$-]{2,60}$/;

export function matchShape(unit: Pick<RuleUnit, "text" | "sourceClass" | "unitKind">): ShapeMatch | null {
  if (unit.sourceClass === "tsconfig") {
    const m = /^"([A-Za-z]{1,60})": true$/.exec(unit.text);
    return m ? { shape: "tsconfig-setting", key: m[1]! } : null;
  }
  if (unit.sourceClass === "ci" || unit.sourceClass === "hooks" || unit.sourceClass === "scripts") return { shape: "gate-link" };
  if (unit.unitKind !== "sentence") return null;
  const t = unit.text;
  let m: RegExpExecArray | null;
  if ((m = S1[0]!.exec(t))) return { shape: "forbid-import", a: m[1]!, b: m[2]! };
  if ((m = S1[1]!.exec(t)) || (m = S1[2]!.exec(t))) return { shape: "forbid-import", a: m[2]!, b: m[1]! };
  if ((m = S3[0]!.exec(t)) || (m = S3[1]!.exec(t))) return SCAN_TOKEN.test(m[1]!) && SCAN_TOKEN.test(m[2]!) ? { shape: "prefer-over", x: m[1]!, y: m[2]! } : null;
  if ((m = S2[0]!.exec(t)) || (m = S2[1]!.exec(t))) return SCAN_TOKEN.test(m[1]!) ? { shape: "forbid-token", t: m[1]! } : null;
  if ((m = S6.exec(t))) return { shape: "test-framework", f: m[1]! };
  return null;
}

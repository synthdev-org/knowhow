// Freshness re-verification (docs/plans/plan-conventions-sourced-rules.md R25). A stored rule is FRESH only when its quote is still in the file:
// at the cited lines, or (the file was edited above it) at the nearest window of the same length that holds the exact normalised text.
// Anything else, or a file that is gone or unreadable, is STALE and must not be rendered. Pure; same normalisation as the harvest.
import { MAX_RULE_SPAN_LINES } from "../caps.js";
import { verifyVerbatim } from "./normalise.js";

export interface CitedRule { path: string; text: string; startLine: number; endLine: number }
export type Freshness = { state: "fresh"; startLine: number; endLine: number } | { state: "stale" };

/** Start line of the nearest window of `len` lines (to the cited start) that holds the exact text, or null. */
function nearestWindow(rule: CitedRule, content: string, len: number): number | null {
  const total = content.split("\n").length;
  const dist = (s: number): number => Math.abs(s - rule.startLine);
  let best: number | null = null;
  for (let s = 1; s + len - 1 <= total; s++) {
    if (best !== null && s > rule.startLine && dist(s) >= dist(best)) break;
    const holds = verifyVerbatim(content, { text: rule.text, startLine: s, endLine: s + len - 1 });
    if (holds && (best === null || dist(s) < dist(best))) best = s;
  }
  return best;
}

export function reverifyRule(rule: CitedRule, content: string | undefined): Freshness {
  if (content === undefined || rule.text === "") return { state: "stale" };
  if (verifyVerbatim(content, rule)) return { state: "fresh", startLine: rule.startLine, endLine: rule.endLine };
  const len = rule.endLine - rule.startLine + 1;
  if (len < 1 || len > MAX_RULE_SPAN_LINES) return { state: "stale" };
  const best = nearestWindow(rule, content, len);
  return best === null ? { state: "stale" } : { state: "fresh", startLine: best, endLine: best + len - 1 };
}

/** The rules that are fresh against the current files (path -> content), with relocated line numbers; stale ones are returned separately. */
export function reverifyRules<T extends CitedRule>(rules: readonly T[], contentOf: (path: string) => string | undefined): { fresh: T[]; stale: T[] } {
  const fresh: T[] = [];
  const stale: T[] = [];
  for (const r of rules) {
    const f = reverifyRule(r, contentOf(r.path));
    if (f.state === "fresh") fresh.push({ ...r, startLine: f.startLine, endLine: f.endLine });
    else stale.push(r);
  }
  return { fresh, stale };
}

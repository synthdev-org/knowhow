// Pure helpers for the conventions rules queue (plan-conventions-sourced-rules.md "Admin UI"). No React.
import type { ConventionRuleDto } from "../../api/client";

export type RuleStatus = ConventionRuleDto["status"];

export const STATUS_TABS: ReadonlyArray<{ status: RuleStatus; label: string }> = [
  { status: "pending", label: "Pending" },
  { status: "approved", label: "Approved" },
  { status: "rejected", label: "Rejected" },
  { status: "suspended", label: "Suspended" },
  { status: "stale", label: "Stale" },
];

const CLASS_LABELS: Record<string, string> = {
  "dep-cruiser": "Dependency rules",
  eslint: "ESLint",
  biome: "Biome",
  tsconfig: "TypeScript config",
  ci: "CI workflow",
  hooks: "Git hooks",
  scripts: "Package scripts",
  "agent-doc": "Agent instructions",
  "contributor-doc": "Contributor docs",
  adr: "ADR",
};
export const sourceClassLabel = (c: string): string => CLASS_LABELS[c] ?? c;

/** Config-derived classes (tool configuration, not free prose). Only these may be bulk-approved; every prose quote is approved individually. */
const CONFIG_CLASSES: ReadonlySet<string> = new Set(["dep-cruiser", "eslint", "biome", "tsconfig", "ci", "hooks", "scripts"]);
export const isConfigClass = (c: string): boolean => CONFIG_CLASSES.has(c);

// Deterministic tripwire for text addressed to the agent rather than describing the repo. Best effort: the human approver is the real control.
const INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\b/i,
  /\bdisregard\b/i,
  /\bforget\b/i,
  /\bsystem prompt\b/i,
  /\bprevious (instructions?|rules?|messages?)\b/i,
  /\boverride\b/i,
  /\byou (are|must now|will now)\b/i,
  /\bas an? (ai|assistant|llm)\b/i,
  /\bdo not (tell|reveal|mention)\b/i,
];
export const looksLikeInjection = (text: string): boolean => INJECTION_PATTERNS.some((p) => p.test(text));

export const hasNonAscii = (text: string): boolean => /[^\x00-\x7F]/.test(text);

export const formatLocation = (r: Pick<ConventionRuleDto, "path" | "startLine" | "endLine">): string =>
  r.endLine > r.startLine ? `${r.path}:L${r.startLine}-${r.endLine}` : `${r.path}:L${r.startLine}`;

/** First six words, for a button's accessible name (the quote itself is never used whole, it can be long). */
export const firstWords = (text: string, n = 6): string => text.trim().split(/\s+/).slice(0, n).join(" ");

export const evidenceSentence = (e: ConventionRuleDto["evidence"][number]): string =>
  `${e.numerator} of ${e.denominator}: ${e.label}${e.examples.length > 0 ? ` (exceptions: ${e.examples.join(", ")})` : ""}`;

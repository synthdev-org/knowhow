// What a model may return (PRD R39, R42): per selected evidence item only a name and a one-sentence gloss. Every fact
// (quantifier, numbers, direction) is system-rendered (`render-claim.ts`); `guardModelText` deterministically rejects
// any model text that tries to state one anyway, or that names something the cited evidence does not contain.
import { redact } from "./redaction.js";
import type { RenderedClaim } from "./render-claim.js";

export const MAX_SELECTED_ITEMS = 12;
export const MAX_NAME_CHARS = 60;
export const MAX_HOW_TO_FOLLOW_CHARS = 160;

export interface ConventionSelectionEntry {
  itemId: string;
  name: string;
  howToFollow: string;
}
export interface ConventionSelection {
  items: readonly ConventionSelectionEntry[];
}

/** Quantifiers, absolutes and hedges: the system alone states how many. */
export const FORBIDDEN_QUANTIFIER_WORDS: readonly string[] = [
  "all", "every", "everything", "everywhere", "everyone", "each", "both", "never", "neither", "always", "ever", "only", "most", "mostly", "some", "sometimes", "none", "no", "nothing", "nobody", "nowhere",
  "strict", "strictly", "entire", "entirely", "whole", "wholly", "fully", "completely", "totally", "universally", "universal", "exclusively", "exclusive", "solely", "invariably", "consistently", "uniformly",
  "almost", "nearly", "virtually", "practically", "essentially", "majority", "minority", "many", "few", "several", "generally", "typically", "usually", "often", "rarely", "seldom", "commonly", "frequently",
  "mainly", "primarily", "largely", "predominantly", "overwhelmingly", "enforce", "enforces", "enforced", "enforcing", "enforcement", "percent", "percentage", "half", "dozen", "dozens", "hundreds", "thousands", "twice",
];
/** Words about direction between layers or packages: the system alone states which way an edge goes. */
export const FORBIDDEN_DIRECTION_WORDS: readonly string[] = [
  "import", "imports", "imported", "importing", "depend", "depends", "depended", "depending", "dependency", "dependencies", "dependent", "above", "below", "upstream", "downstream", "leaf", "leaves",
  "inward", "outward", "inbound", "outbound", "toward", "towards", "beneath", "underneath", "lowest", "highest", "uppermost",
];

export type GuardReason =
  | "empty"
  | "too_long"
  | "multi_line"
  | "multi_sentence"
  | "code_fence"
  | "backtick"
  | "markdown_link"
  | "url"
  | "digits"
  | "disallowed_character"
  | "quantifier_word"
  | "direction_word"
  | "unknown_identifier"
  | "secret_like";
export type GuardResult = { ok: true } | { ok: false; reason: GuardReason; message: string };

const QUANTIFIERS = new Set(FORBIDDEN_QUANTIFIER_WORDS);
const DIRECTIONS = new Set(FORBIDDEN_DIRECTION_WORDS);
const fail = (reason: GuardReason, message: string): GuardResult => ({ ok: false, reason, message });

/** Identifiers the cited item's evidence contains: its id parts, examples, and their path/`#`/space-separated pieces. */
export function citedIdentifiers(claim: Pick<RenderedClaim, "evidenceItemId" | "examples">): Set<string> {
  const out = new Set<string>();
  const add = (raw: string): void => {
    for (const piece of raw.split(/[\s,;()<>]+/)) {
      if (piece === "") continue;
      out.add(piece);
      for (const part of piece.split(/[/#]/)) {
        if (part !== "") out.add(part);
        const stem = part.replace(/\.[^.]+$/, "");
        if (stem !== "") out.add(stem);
      }
    }
  };
  add(claim.evidenceItemId.replace(/:/g, " "));
  for (const e of claim.examples) add(e);
  return out;
}

/** An identifier-looking token: path, dotted, snake_case, kebab with a digit-free scope, `@scope`, `#member` or camelCase. */
const identifierLike = (t: string): boolean => /[/_@#]|\w\.\w|[a-z][A-Z]|::/.test(t);

/**
 * Deterministic rejector for model-written text. `field` selects the length cap (name 60, howToFollow 160) and
 * howToFollow must be one sentence. `allowed` is `citedIdentifiers(claim)` of the item the text is attached to.
 */
export function guardModelText(text: string, field: "name" | "howToFollow", allowed: ReadonlySet<string>): GuardResult {
  if (text.trim() === "") return fail("empty", `${field} is empty`);
  if (text.length > (field === "name" ? MAX_NAME_CHARS : MAX_HOW_TO_FOLLOW_CHARS)) return fail("too_long", `${field} exceeds ${field === "name" ? MAX_NAME_CHARS : MAX_HOW_TO_FOLLOW_CHARS} characters`);
  if (text.includes("```")) return fail("code_fence", `${field} contains a code fence`);
  if (/[\r\n]/.test(text)) return fail("multi_line", `${field} contains a line break`);
  if (text.includes("`")) return fail("backtick", `${field} contains a backtick`);
  if (/[[\]]/.test(text)) return fail("markdown_link", `${field} contains markdown link or image syntax`);
  if (/https?:|\/\/|\bwww\.|\b[a-z0-9-]+\.(com|org|net|io|dev|ai|app|co|edu|gov)\b/i.test(text)) return fail("url", `${field} contains a URL`);
  if (/\d/.test(text)) return fail("digits", `${field} contains a digit; the system states every number`);
  if (/[^A-Za-z .,;:'\-/_@#]/.test(text)) return fail("disallowed_character", `${field} contains a character outside letters, spaces and basic punctuation`);
  if (field === "howToFollow" && /[.!?;]\s+\S/.test(text)) return fail("multi_sentence", "howToFollow must be one sentence");
  const tokens = text.split(/\s+/).map((t) => t.replace(/^[^A-Za-z@#/_]+|[.,;:'-]+$/g, "")).filter((t) => t !== "");
  for (const token of tokens) {
    const word = token.toLowerCase();
    if (QUANTIFIERS.has(word)) return fail("quantifier_word", `'${token}' is a quantifier or absolute; the system states how many`);
    if (DIRECTIONS.has(word)) return fail("direction_word", `'${token}' states a direction; the system states every direction`);
  }
  for (const token of tokens) {
    if (identifierLike(token) && !allowed.has(token)) return fail("unknown_identifier", `'${token}' is not in the cited evidence`);
  }
  const r = redact(text, field);
  if (r.status === "skipped_too_large" || Object.keys(r.redactions).length > 0) return fail("secret_like", `${field} looks like a secret`);
  return { ok: true };
}

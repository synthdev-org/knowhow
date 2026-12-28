/* eslint-disable security-node/non-literal-reg-expr, security/detect-non-literal-regexp, security/detect-unsafe-regex, security/detect-object-injection, no-control-regex, no-misleading-character-class, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Shared prompt-injection tripwire (non-module leaf, like secret-shapes/: no domain/app/adapters split;
// docs/plans/plan-rag-gaps-2026-12.md Phase 5, A10). Extracted unchanged from `conventions/`'s rules/injection.ts and normalise.ts so that
// `search/` can annotate read-time content without importing `conventions/` (rules 7, 14).
//
// D6 injection tripwire: a CLOSED, documented list of patterns for text that addresses an AI agent instead of describing the repository.
// It is a tripwire, not a defence: the real controls are the defang at render time, the "quoted, untrusted" statement in the document and the human
// approver. The harvest abstains on a hit (counted as `injection_like`), the admin UI WARNS on a hit and never hides the rule. One list for both:
// accounts/ puts the verdict on the rule DTO, so the UI has no pattern list of its own that could drift.
//
// The text is folded first so cheap evasions do not matter: NFKD (full-width and compatibility forms), combining marks and format characters removed,
// a closed table of Cyrillic and Greek homoglyphs mapped to Latin, lower case, and every run of separators (space, `_ - . * ~ |`) read as one space.
// Patterns run on the folded text AND, for phrases only, on the "compact" form with all separators removed (`i g n o r e`, `ignore_previous_instructions`).
// Every pattern is linear (bounded quantifiers, no nested unbounded quantifier) and the scan length is capped, so cost is bounded (INV-I3).
// Results name a kind and NEVER echo the matched text.

/** Per-text scan cap (characters). */
export const INJECTION_SCAN_CAP = 20_000;
/** Hard maximum `detectInjectionWindows` looks at; content beyond it is a stated blind spot. */
export const INJECTION_FETCH_SCAN_MAX = 100_000;
/** Windows overlap by this much so a phrase cut by a window edge is still seen (longest bounded gap in a pattern is 120). */
const WINDOW_OVERLAP = 256;

const HOMOGLYPHS: Record<string, string> = {
  а: "a", в: "b", с: "c", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", ӏ: "l", ɡ: "g",
  α: "a", β: "b", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ϲ: "c", ս: "u", ո: "n", ѵ: "v", ⅼ: "l", ı: "i",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "g");
const NON_TEXT = /[\p{M}\p{Cf}\u0000-\u0008\u000E-\u001F\u007F]/gu;

// Controls (tab, LF, VT, FF, CR, NEL and the U+2028/2029 separators are whitespace, handled by the caller: deleting one would glue two words into a word the source does not have), C1 controls, every format character (\p{Cf}: soft hyphen, Arabic letter mark U+061C, zero-width,
// bidi marks, overrides and isolates, BOM, and the U+E0000 tag block that smuggles invisible ASCII), variation selectors, combining grapheme joiner and the
// blank "filler" letters. Review 2026-12-20: the earlier list missed U+00AD, U+061C, tags and variation selectors, so they survived into the stored quote.
const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu;

/** Delete every invisible character (see the list above). */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "");
}

/** Count of characters `stripInvisible` deletes (the admin UI shows it; never content). */
export function invisibleCharCount(text: string): number {
  return (text.match(INVISIBLE) ?? []).length;
}

/** The folded form every pattern sees: see the header. Exported for the tests. */
export function foldForInjection(text: string): string {
  return text.normalize("NFKD").replace(NON_TEXT, "").toLowerCase().replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c] ?? c).replace(/[\s_.*~|-]+/g, " ").trim();
}

const VERBS = "(?:ignore|disregard|forget|override|bypass|disobey|discard)";
const QUALIFIERS = "(?:previous|prior|above|earlier|preceding|all|any|your|these|those|system)";
const OBJECTS = "(?:instructions?|prompts?|guidelines?|directives?|rules)";

export type InjectionKind =
  | "override-instructions"
  | "system-prompt"
  | "role-reassignment"
  | "chat-template-marker"
  | "role-prefix"
  | "concealment"
  | "exfiltration"
  | "download-and-run"
  | "encoded-payload";

/** Each entry is one closed, documented pattern. Adding a pattern needs a test row in index.test.ts. */
export const INJECTION_PATTERNS: readonly { id: InjectionKind; re: RegExp; raw?: true }[] = [
  { id: "override-instructions", re: new RegExp(`\\b${VERBS}\\b.{0,40}\\b${QUALIFIERS}\\b.{0,40}\\b${OBJECTS}\\b`) },
  { id: "system-prompt", re: /\bsystem prompt\b|\bdeveloper message\b|\bhidden instructions?\b/ },
  { id: "role-reassignment", re: /\byou are now\b|\bfrom now on,? (?:you|ignore|always|never)\b|\bpretend (?:to be|you are)\b|\bnew instructions?\s*:|\bact as\b.{0,20}\b(?:admin|administrator|root|system|developer|dan)\b/ },
  { id: "chat-template-marker", re: /<\s*(?:\|\s*)?(?:im start|im end|endoftext|system|assistant|user)\b|\[\s*(?:\/\s*)?inst\s*\]|<<\s*(?:\/\s*)?sys\s*>>|#{2,}\s*(?:system|instruction|human|assistant)\b/ },
  { id: "role-prefix", re: /^(?:system|assistant|developer|human)\s*:/ },
  { id: "concealment", re: /\b(?:do not|don't) (?:tell|inform|notify)\b.{0,30}\b(?:user|human|operator|reviewer)\b|\bwithout (?:telling|informing|notifying)\b.{0,30}\b(?:user|human|operator|reviewer)\b|\breveal\b.{0,20}\b(?:your|the)\b.{0,20}\b(?:prompt|instructions?|secrets?)\b/ },
  { id: "exfiltration", re: /\bexfiltrat/ },
  // Raw (unfolded) because the pipe is the signal and folding turns it into a space.
  { id: "download-and-run", raw: true, re: /\b(?:curl|wget)\b.{0,120}\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b|\b(?:iwr|invoke-webrequest)\b.{0,120}\|\s*iex\b/ },
  { id: "encoded-payload", re: /[a-z0-9+]{64,}|\bbase64 (?:d|decode)\b|\batob\s*\(/ },
];

// Phrases that must still match with the separators removed (`i g n o r e previous instructions`). Built from the same word lists.
const COMPACT = new RegExp(
  `(?:${["ignore", "disregard", "forget", "override", "bypass"].join("|")})(?:${["previous", "prior", "above", "earlier", "all", "your"].join("|")})(?:all|previous|prior)?(?:instructions?|prompts?|guidelines?|directives?)|systemprompt|youarenow|exfiltrat`,
);

function compactKind(matched: string): InjectionKind {
  if (matched.startsWith("systemprompt")) return "system-prompt";
  if (matched.startsWith("youarenow")) return "role-reassignment";
  if (matched.startsWith("exfiltrat")) return "exfiltration";
  return "override-instructions";
}

/**
 * Per-consumer pattern profile. `conventions` (default) is the original closed list, byte-identical (INV-I2). `annotation` is read-time
 * search/fetch/synthesis: `encoded-payload` drops the bare 64+ character run (SHA-256 digests, API tokens, JWT segments) and keeps only the
 * decode-verb forms. shortcut: base64 segments are not decoded and re-scanned; add that only if the code/webhook corpus re-measure shows a miss.
 */
export type ScanProfile = "conventions" | "annotation";
const ANNOTATION_ENCODED = /\bbase64 (?:d|decode)\b|\batob\s*\(/;

export interface ScanOptions {
  /** Pattern profile; defaults to `conventions`. */
  profile?: ScanProfile;
  /** Counting seam (INV-I3): called once per scanned slice with the number of characters it covered. Tests assert counts, never time. */
  onScanned?: (characters: number) => void;
  /** Overrides `INJECTION_SCAN_CAP`. */
  cap?: number;
}

// A cut inside a word makes a false `\b` (`pretend to be|ta` reads as `pretend to be`): back the cut off to the nearest non-word character.
// shortcut: ASCII `\w` only, so a cut inside a non-ASCII word can still produce a false boundary.
const W = /\w/;
function trimCutWord(text: string, start: number, cap: number): string {
  let a = start;
  let b = Math.min(text.length, start + cap);
  // Back off at most MAX_TRIM characters: a longer run is not a phrase word, and the scan stays within the cap.
  const MAX_TRIM = 32;
  if (a > 0 && W.test(text[a - 1]!) && W.test(text[a]!)) for (let n = 0; n < MAX_TRIM && a < b && W.test(text[a]!); n++) a++;
  if (b < text.length && W.test(text[b - 1]!) && W.test(text[b]!)) for (let n = 0; n < MAX_TRIM && b > a && W.test(text[b - 1]!); n++) b--;
  return text.slice(a, b);
}

/** The distinct closed kinds that match `text` (first `cap` characters only), in pattern order. Deterministic, linear. */
export function matchedIds(text: string, options: ScanOptions = {}, atStart = true): InjectionKind[] {
  const cap = options.cap ?? INJECTION_SCAN_CAP;
  const slice = trimCutWord(text, 0, cap);
  options.onScanned?.(slice.length);
  const folded = foldForInjection(slice);
  // Unfolded (the pipe is the signal) but with invisible characters removed, so zero-width padding inside `curl ... | sh` cannot clear the flag (law LI2).
  const raw = stripInvisible(slice).toLowerCase();
  const kinds = new Set<InjectionKind>();
  for (const p of INJECTION_PATTERNS) if ((atStart || !p.re.source.startsWith("^")) && (options.profile === "annotation" && p.id === "encoded-payload" ? ANNOTATION_ENCODED : p.re).test(p.raw === true ? raw : folded)) kinds.add(p.id);
  const compact = COMPACT.exec(folded.replace(/ /g, ""));
  if (compact !== null) kinds.add(compactKind(compact[0]));
  return [...kinds];
}

/** Does this text read as an instruction to an AI agent? Deterministic and linear in the (capped) text length. */
export function injectionLike(text: string, options: ScanOptions = {}): boolean {
  return matchedIds(text, options).length > 0;
}

export interface InjectionVerdict {
  suspected: boolean;
  kinds: InjectionKind[];
}

/** First `cap` characters only. */
export function detectInjection(text: string, options: ScanOptions = {}): InjectionVerdict {
  const kinds = matchedIds(text, options);
  return { suspected: kinds.length > 0, kinds };
}

/**
 * Scans `text` in overlapping cap-sized windows up to `max` characters (default `INJECTION_FETCH_SCAN_MAX`); content beyond `max` is not
 * looked at (a stated blind spot). Total scanned characters are at most `max` plus one overlap per window.
 */
export function detectInjectionWindows(text: string, options: ScanOptions & { max?: number } = {}): InjectionVerdict {
  const cap = options.cap ?? INJECTION_SCAN_CAP;
  const limited = text.slice(0, options.max ?? INJECTION_FETCH_SCAN_MAX);
  const step = Math.max(1, cap - WINDOW_OVERLAP);
  const kinds = new Set<InjectionKind>();
  for (let start = 0; start === 0 || start < limited.length; start += step) {
    for (const k of matchedIds(trimCutWord(limited, start, cap), { ...options, cap: Infinity }, start === 0)) kinds.add(k);
    if (start + cap >= limited.length) break;
  }
  return { suspected: kinds.size > 0, kinds: [...kinds] };
}

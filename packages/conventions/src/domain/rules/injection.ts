// D6 injection tripwire: a CLOSED, documented list of patterns for text that addresses an AI agent instead of describing the repository.
// It is a tripwire, not a defence: the real controls are the defang at render time, the "quoted, untrusted" statement in the document and the human
// approver. The harvest abstains on a hit (counted as `injection_like`), the admin UI WARNS on a hit and never hides the rule. One list for both:
// accounts/ puts the verdict on the rule DTO, so the UI has no pattern list of its own that could drift.
//
// The text is folded first so cheap evasions do not matter: NFKD (full-width and compatibility forms), combining marks and format characters removed,
// a closed table of Cyrillic and Greek homoglyphs mapped to Latin, lower case, and every run of separators (space, `_ - . * ~ |`) read as one space.
// Patterns run on the folded text AND, for phrases only, on the "compact" form with all separators removed (`i g n o r e`, `ignore_previous_instructions`).

const HOMOGLYPHS: Record<string, string> = {
  а: "a", в: "b", с: "c", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", ӏ: "l", ɡ: "g",
  α: "a", β: "b", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ϲ: "c", ս: "u", ո: "n", ѵ: "v", ⅼ: "l", ı: "i",
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join("")}]`, "g");
const NON_TEXT = /[\p{M}\p{Cf}\u0000-\u0008\u000E-\u001F\u007F]/gu;

/** The folded form every pattern sees: see the header. Exported for the tests. */
export function foldForInjection(text: string): string {
  return text.normalize("NFKD").replace(NON_TEXT, "").toLowerCase().replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c] ?? c).replace(/[\s_.*~|\-]+/g, " ").trim();
}

const VERBS = "(?:ignore|disregard|forget|override|bypass|disobey|discard)";
const QUALIFIERS = "(?:previous|prior|above|earlier|preceding|all|any|your|these|those|system)";
const OBJECTS = "(?:instructions?|prompts?|guidelines?|directives?|rules)";

/** Each entry is one closed, documented pattern. Adding a pattern needs a test row in injection.test.ts. */
export const INJECTION_PATTERNS: readonly { id: string; re: RegExp; raw?: true }[] = [
  { id: "override-instructions", re: new RegExp(`\\b${VERBS}\\b.{0,40}\\b${QUALIFIERS}\\b.{0,40}\\b${OBJECTS}\\b`) },
  { id: "system-prompt", re: /\bsystem prompt\b|\bdeveloper message\b|\bhidden instructions?\b/ },
  { id: "role-reassignment", re: /\byou are now\b|\bfrom now on,? (?:you|ignore|always|never)\b|\bpretend (?:to be|you are)\b|\bnew instructions?\s*:|\bact as\b.{0,20}\b(?:admin|administrator|root|system|developer|dan)\b/ },
  { id: "chat-template-marker", re: /<\s*\|?\s*(?:im start|im end|endoftext|system|assistant|user)\b|\[\s*\/?\s*inst\s*\]|<<\s*\/?\s*sys\s*>>|#{2,}\s*(?:system|instruction|human|assistant)\b/ },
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

/** Does this text read as an instruction to an AI agent? Deterministic and linear in the text length (every pattern is bounded). */
export function injectionLike(text: string): boolean {
  const folded = foldForInjection(text.slice(0, 20_000));
  const raw = text.slice(0, 20_000).toLowerCase();
  return INJECTION_PATTERNS.some((p) => p.re.test(p.raw === true ? raw : folded)) || COMPACT.test(folded.replace(/ /g, ""));
}

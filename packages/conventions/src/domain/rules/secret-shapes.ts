// A rule-specific secret tripwire on top of `redact` (review 2026-12-20): `redact`'s named shapes and entropy scan miss AWS key ids, `ghs_`/`gho_`
// tokens, GitLab/npm tokens, `password=value` and `--password value`. A quote that matches ANY of these is abstained whole, never published redacted.
// Every pattern is linear (bounded quantifiers, no nesting). Shared with the heading path, which is stored but never rendered.
const KEYWORD = String.raw`(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|auth)`;
const SHAPES: readonly RegExp[] = [
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,255}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,255}/,
  /\bglpat-[A-Za-z0-9_-]{12,100}/,
  /\bnpm_[A-Za-z0-9]{20,100}/,
  /\bxox[abprs]-[A-Za-z0-9-]{8,200}/i,
  /\bAIza[A-Za-z0-9_-]{30,60}/,
  /\b(?:sk|pk|rk)[_-](?:live|test|proj|ant)[A-Za-z0-9_-]{8,200}/,
  /\bsk-[A-Za-z0-9_-]{20,200}/,
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/,
  /\beyJ[A-Za-z0-9_-]{8,500}\.[A-Za-z0-9_-]{8,500}\./,
  new RegExp(String.raw`\b${KEYWORD}[ \t]{0,3}=[ \t]{0,3}["']?[^\s"']{4,}`, "i"),
  new RegExp(String.raw`\b${KEYWORD}:["'][^\s"']{4,}`, "i"),
  new RegExp(String.raw`--[a-z-]{0,20}${KEYWORD}[ =]["']?[^\s"'-][^\s"']{3,}`, "i"),
];

export const secretShaped = (text: string): boolean => text.length <= 20_000 && SHAPES.some((re) => re.test(text));

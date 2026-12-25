// N1, D and the rule id (plan-conventions-sourced-rules.md "Normalisation and defang"). One pair of functions shared by the harvest, the
// verbatim check and the renderer, so "verbatim" always means "equal after the same normalisation".
import { createHash } from "node:crypto";

import { invisibleCharCount as countInvisible, stripInvisible } from "@knowhow/injection-shapes";

// Controls (tab, LF, VT, FF, CR, NEL and the U+2028/2029 separators are whitespace, handled by step 3: deleting one would glue two words into a word the source does not have), C1 controls, every format character (\p{Cf}: soft hyphen, Arabic letter mark U+061C, zero-width,
// bidi marks, overrides and isolates, BOM, and the U+E0000 tag block that smuggles invisible ASCII), variation selectors, combining grapheme joiner and the
// blank "filler" letters. Review 2026-12-20: the earlier list missed U+00AD, U+061C, tags and variation selectors, so they survived into the stored quote.
const LIST_MARKER = /^(?:[-*+]|\d{1,3}[.)])\s+/;
const RULE_LABEL = /^Rule\s+\d{1,3}\s*:\s*/i;

/** N1: the only transformations between source text and a quote. NFC, drop invisible characters, collapse whitespace runs to one space,
 *  drop one leading list marker, one whole-span `**`/`__` wrapper, a lone dangling leading or trailing `**`/`__` and one leading `Rule N:` label, trim. No case or punctuation change. */
export function normaliseRuleSpan(span: string): string {
  // Strip BEFORE composing (a hidden joiner between a base and a mark would otherwise leave the result not NFC-stable); U+2028/2029 are line breaks.
  // eslint-disable-next-line no-control-regex -- VT/FF are whitespace the caller must collapse (see the comment above).
  let s = stripInvisible(span).normalize("NFC").replace(/[ \t\r\n\u000B\u000C\u0085\u2028\u2029]+/g, " ").trim();
  s = s.replace(LIST_MARKER, "");
  const wrapped = /^(\*\*|__)(.+)\1$/.exec(s);
  if (wrapped) s = wrapped[2]!.trim();
  // A sentence cut out of a wholly emphasised paragraph keeps one dangling marker: drop a lone leading or trailing `**`/`__` (its partner is outside the span).
  for (const tok of ["**", "__"]) {
    if (s.split(tok).length === 2) {
      if (s.startsWith(tok)) s = s.slice(2).trim();
      else if (s.endsWith(tok)) s = s.slice(0, -2).trim();
    }
  }
  return s.replace(RULE_LABEL, "").trim();
}

/** Count of characters N1 deletes as invisible (the admin UI shows it; never content). */
export function invisibleCharCount(span: string): number {
  return countInvisible(span);
}

const DEFANG_UNSAFE = /[^A-Za-z0-9 ._/@+:=,#~$%*()'"!?;&-]/g;

/** D: the rendered quote. `safeText`'s rule widened by `( ) ' " ! ? ; &`, no length cut, and `"` becomes `'` so a quote can never close its own
 *  delimiter and forge the provenance suffix. Backticks, angle brackets, brackets, backslash, pipe and braces become `?`. */
export function defangRuleText(text: string): string {
  return text.replace(DEFANG_UNSAFE, "?").replace(/"/g, "'").replace(/:\/\//g, ":?/").replace(/www\./gi, "www?");
}

/** `sha256("rules-v1\0" + path + "\0" + headingPath + "\0" + text)`, first 32 hex (R9). */
export function ruleIdOf(path: string, headingPath: string, text: string): string {
  return createHash("sha256").update(`rules-v1\0${path}\0${headingPath}\0${text}`).digest("hex").slice(0, 32);
}

/** Opaque key of a path: the bundle carries this (never the path) for a file removed by the skip verdict, so its path can surface nowhere (S-N2) while sync can
 *  still find the rules stored from it. `sha256("rules-path-v1\0" + path)`, first 32 hex. */
export const pathKeyOf = (path: string): string => createHash("sha256").update(`rules-path-v1\0${path}`).digest("hex").slice(0, 32);

/** The verbatim check (Law "Verbatim"): the lines `startLine..endLine` of `content`, normalised, must contain `text` (equal for a whole list item or
 *  setting; a sentence inside a paragraph is a substring of its span). Both sides use `normaliseRuleSpan`. */
export function verifyVerbatim(content: string, unit: { text: string; startLine: number; endLine: number }): boolean {
  const lines = content.split("\n").slice(unit.startLine - 1, unit.endLine);
  const span = normaliseRuleSpan(lines.join("\n"));
  return unit.text.length > 0 && span.includes(unit.text);
}

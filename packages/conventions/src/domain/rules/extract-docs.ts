// Doc-rule extractors D1-D3 (plan-conventions-sourced-rules.md): one raw unit per sentence or list-item sentence that the closed grammar accepts.
import { MAX_RULE_SPAN_LINES } from "../caps.js";
import { classifySentence, parseProse, splitSentences, type ProseBlock, type ProseDoc } from "./grammar.js";
import { normaliseRuleSpan } from "./normalise.js";
import type { RawUnit } from "./extract-config.js";

export interface DocResult {
  units: RawUnit[];
  /** Rule-shaped sentences dropped as example / other exclusions (class-level total only, never per sentence). */
  grammarExcluded: number;
  /** Rule-shaped sentences dropped as historical, changelog or non-normative. */
  nonNormative: number;
  tooLong: number;
}

const NON_NORMATIVE_TITLE = /\b(?:proposals?|drafts?|rfcs?|plans?|roadmaps?)\b/i;
const ADR_SECTION = /^(?:Decisions?|Decision Outcome|Consequences|Rules?|Guidelines?)\b/i;

/** ADR `Status` (section or line) says Accepted/Adopted and none of Superseded/Deprecated/Rejected/Proposed/Draft. */
export function adrAccepted(lines: readonly string[]): boolean {
  const at = lines.findIndex((l) => /^\s*(?:#{1,6}\s*)?[*_]*status[*_]*\s*(?::|$)/i.test(l));
  if (at < 0) return false;
  const text = [lines[at]!, ...lines.slice(at + 1).filter((l) => l.trim() !== "").slice(0, 1)].join(" ");
  const first = /^\s*(?:#{1,6}\s*)?[*_]*status[*_]*\s*:/i.test(lines[at]!) ? lines[at]! : text;
  return /\b(?:accepted|adopted)\b/i.test(first) && !/\b(?:superseded|deprecated|rejected|proposed|draft)\b/i.test(first);
}

function lineOf(block: ProseBlock, offsets: number[], at: number): number {
  let k = 0;
  while (k + 1 < offsets.length && offsets[k + 1]! <= at) k++;
  return block.lines[k]!.no;
}

export function extractDocRules(content: string, opts: { adr: boolean }): DocResult {
  const doc: ProseDoc = parseProse(content);
  const res: DocResult = { units: [], grammarExcluded: 0, nonNormative: 0, tooLong: 0 };
  const nonNormativeDoc =
    (doc.firstHeading !== null && NON_NORMATIVE_TITLE.test(doc.firstHeading)) || (opts.adr && !adrAccepted(doc.lines));
  for (const block of doc.blocks) {
    if (opts.adr && !block.headings.some((h) => h.level <= 4 && ADR_SECTION.test(h.text))) continue;
    const joined: string[] = [];
    const offsets: number[] = [];
    let pos = 0;
    for (const l of block.lines) { offsets.push(pos); joined.push(l.text); pos += l.text.length + 1; }
    const s = joined.join(" ");
    const headingPath = block.headings.map((h) => normaliseRuleSpan(h.text)).join(" > ");
    for (const [a, b] of splitSentences(s)) {
      const v = classifySentence(s.slice(a, b));
      if (v.kind === "none") continue;
      if (v.kind === "too_long") { res.tooLong++; continue; }
      if (v.kind === "excluded") { if (v.reason === "historical") res.nonNormative++; else res.grammarExcluded++; continue; }
      if (nonNormativeDoc || block.context === "changelog") { res.nonNormative++; continue; }
      if (block.context === "example") { res.grammarExcluded++; continue; }
      const startLine = lineOf(block, offsets, a);
      const endLine = lineOf(block, offsets, b - 1);
      if (endLine - startLine + 1 > MAX_RULE_SPAN_LINES) { res.tooLong++; continue; }
      res.units.push({ text: v.text, startLine, endLine, unitKind: "sentence", modal: v.modal, headingPath });
    }
  }
  return res;
}

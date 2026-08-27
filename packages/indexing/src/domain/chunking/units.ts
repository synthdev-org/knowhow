// Per-DocumentFormat unit-splitting strategies (plan-phase-2.md "Chunker —
// per-format strategy": "paragraph/heading splitting for markdown/html,
// block/paragraph for plaintext, function/AST-boundary for code, turn/
// message-boundary for thread"). Each function splits raw content into an
// ordered list of text units; domain/chunking/packing.ts then packs those
// units into token-budgeted chunks. Pure string processing - no I/O, no
// tokenizer dependency here (token counting happens in packing.ts).

import type { DocumentFormat } from "../dtos.js";

function hasNonBlankLine(lines: string[]): boolean {
  return lines.some((l) => l.trim() !== "");
}

/** Shared paragraph splitter: splits on blank lines, and additionally forces
 * a new unit boundary whenever a line matches `headingPattern` (used for
 * markdown's `#`-heading lines and html's `<h1>`-`<h6>` tags). Passing a
 * pattern that never matches degenerates to pure blank-line paragraph
 * splitting (used directly for plaintext). */
function splitParagraphs(content: string, headingPattern: RegExp): string[] {
  const trimmed = content.trim();
  if (trimmed === "") return [];

  const units: string[] = [];
  let buffer: string[] = [];

  for (const line of trimmed.split("\n")) {
    if (headingPattern.test(line) && hasNonBlankLine(buffer)) {
      units.push(buffer.join("\n").trim());
      buffer = [];
    }
    if (line.trim() === "") {
      if (hasNonBlankLine(buffer)) {
        units.push(buffer.join("\n").trim());
        buffer = [];
      }
      continue;
    }
    buffer.push(line);
  }
  if (hasNonBlankLine(buffer)) {
    units.push(buffer.join("\n").trim());
  }
  return units.filter((u) => u !== "");
}

const MARKDOWN_HEADING = /^#{1,6}\s+\S/;
const HTML_HEADING = /<h[1-6][ >]/i;
const NEVER_MATCHES = /(?!)/; // plaintext has no heading-forced boundary

/** Paragraph/heading splitting for markdown - a heading line always starts a
 * new unit, in addition to blank-line paragraph breaks. */
export function splitMarkdownUnits(content: string): string[] {
  return splitParagraphs(content, MARKDOWN_HEADING);
}

/** Paragraph/heading splitting for html - `<h1>`-`<h6>` opening tags force a
 * boundary the same way markdown `#` headings do; otherwise identical
 * blank-line paragraph splitting. JUDGMENT CALL: connectors normalize html
 * content before it reaches indexing (spec-connectors.md "Normalization
 * contract"), so this deliberately does not attempt full DOM/tag parsing -
 * only the heading-boundary heuristic that improves on plain paragraph
 * splitting. */
export function splitHtmlUnits(content: string): string[] {
  return splitParagraphs(content, HTML_HEADING);
}

/** Block/paragraph splitting for plaintext - blank-line boundaries only, no
 * heading awareness. */
export function splitPlaintextUnits(content: string): string[] {
  return splitParagraphs(content, NEVER_MATCHES);
}

// Heuristic function/AST-boundary detection across common languages. Not a
// real parser (no AST dependency in domain/, rules 2/4) - a line matching one
// of these patterns always starts a new unit, in addition to blank-line
// breaks (a function body's internal blank lines don't fragment it, since
// they don't themselves match a boundary pattern).
// Split into a leading-modifier prefix plus a list of single-purpose keyword
// patterns (rather than one regex with an 11-way alternation nested under
// optional modifier groups) so no single regex exceeds SonarQube's
// regex-complexity threshold (S5843) — `isCodeFunctionBoundary` below
// recombines them with the exact same accept/reject behavior as the single
// combined pattern this replaced.
const CODE_MODIFIER_PREFIX = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?/;
const CODE_BOUNDARY_KEYWORD_PATTERNS: readonly RegExp[] = [
  /^function\b/,
  /^class\b/,
  /^def\s/,
  /^func\s/,
  /^interface\s/,
  /^type\s+\w+\s*=/,
  /^const\s+\w+\s*=\s*(?:async\s*)?\(/,
  /^public\s/,
  /^private\s/,
  /^protected\s/,
];

function isCodeFunctionBoundary(line: string): boolean {
  const afterModifiers = line.replace(CODE_MODIFIER_PREFIX, "");
  return CODE_BOUNDARY_KEYWORD_PATTERNS.some((pattern) => pattern.test(afterModifiers));
}

/** Function/AST-boundary splitting for code. JUDGMENT CALL: no real AST
 * parser is used (that would pull a per-language parser dependency into
 * domain/, violating rules 2/4) - this is a line-pattern heuristic covering
 * common function/class/method declaration shapes across JS/TS, Python, and
 * Go. A connector-specific real-AST chunker (if ever needed) would be a
 * different Chunker strategy behind the same port, not a change here. */
export function splitCodeUnits(content: string): string[] {
  const trimmed = content.trim();
  if (trimmed === "") return [];

  const units: string[] = [];
  let buffer: string[] = [];

  for (const line of trimmed.split("\n")) {
    if (isCodeFunctionBoundary(line) && hasNonBlankLine(buffer)) {
      units.push(buffer.join("\n").trim());
      buffer = [];
    }
    buffer.push(line);
  }
  if (hasNonBlankLine(buffer)) {
    units.push(buffer.join("\n").trim());
  }
  return units.filter((u) => u !== "");
}

/** Turn/message-boundary splitting for thread-formatted content. JUDGMENT
 * CALL: spec-connectors.md fixes `thread` as a DocumentFormat value but does
 * not yet fix the normalized-text convention a connector (e.g. Slack, Phase
 * 3) uses to delimit individual messages within one normalized document.
 * Absent that convention, this treats blank-line-separated blocks as turns -
 * identical mechanically to plaintext's paragraph splitting today, kept as a
 * distinct named strategy so a real turn delimiter (e.g. a per-message
 * header line) can be added here later without touching the plaintext
 * strategy or the Chunker's dispatch. */
export function splitThreadUnits(content: string): string[] {
  return splitParagraphs(content, NEVER_MATCHES);
}

export function splitIntoUnits(format: DocumentFormat, content: string): string[] {
  switch (format) {
    case "markdown":
      return splitMarkdownUnits(content);
    case "html":
      return splitHtmlUnits(content);
    case "plaintext":
      return splitPlaintextUnits(content);
    case "code":
      return splitCodeUnits(content);
    case "thread":
      return splitThreadUnits(content);
    default: {
      // Exhaustiveness guard: if a sixth DocumentFormat value is ever added
      // without updating this dispatcher, fail loudly at compile time (the
      // `never` assignment) and at runtime, rather than silently returning
      // no units for an unrecognized format.
      const exhaustiveCheck: never = format;
      throw new Error(`splitIntoUnits: unhandled DocumentFormat ${String(exhaustiveCheck)}`);
    }
  }
}

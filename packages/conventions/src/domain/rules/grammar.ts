// The closed rule-sentence grammar (plan-conventions-sourced-rules.md D5): markdown segmentation, G-M modal list, G-I imperative list,
// exclusions X1-X7, the D6 injection tripwire and the G-C gate-command grammar. Pure, linear, every regex bounded by the caller's caps.
// Frozen at the gate: a change here is a plan amendment (docs/plans/plan-conventions-sourced-rules.md "Grammar changes").
import { MAX_LINE_CHARS, MAX_RULE_BLOCK_CHARS, MAX_RULE_CHARS } from "../caps.js";
import { normaliseRuleSpan } from "./normalise.js";

// ---------- segmentation ----------

export interface ProseLine { no: number; text: string }
export interface Heading { level: number; text: string }
export interface ProseBlock {
  kind: "item" | "para";
  lines: ProseLine[];
  headings: Heading[];
  /** Set when the block sits in an example/anti-pattern/lead-in context (X2) or a changelog section (X3). */
  context: "example" | "changelog" | null;
}
export interface ProseDoc { blocks: ProseBlock[]; firstHeading: string | null; lines: string[] }

const EXAMPLE_HEADING = /^(?:examples?|samples?|anti-?patterns?|bad|wrong|incorrect|before|after|don'?t do this|counter-?examples?|snippets?)\b/i;
const CHANGELOG_HEADING = /^(?:\[?v?\d+\.\d+|\d{4}-\d{2})|changelog|release notes|migration|upgrading|what'?s new/i;
const LEAD_IN = /example|e\.g\.|such as|like this/i;
const ITEM = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+\S/;
const ATX = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;

interface LeadInState { leadIn: boolean; leadInItems: boolean }

/** Tracks "for example:" lead-ins: the list that follows is marked as example context. */
function advanceLeadIn(block: ProseBlock, text: string, st: LeadInState): void {
  if (st.leadIn && block.kind === "para" && st.leadInItems) st.leadIn = false; // a paragraph after the example list is prose again
  else if (st.leadIn) {
    block.context = "example";
    if (block.kind === "para") st.leadIn = false;
    else st.leadInItems = true;
  } else if (block.kind === "para" && /:\s*$/.test(text) && LEAD_IN.test(text)) { st.leadIn = true; st.leadInItems = false; }
}

export function parseProse(content: string): ProseDoc {
  const lines = content.split("\n").map((l) => l.replace(/\r$/, ""));
  const blocks: ProseBlock[] = [];
  const headings: Heading[] = [];
  let firstHeading: string | null = null;
  let open: ProseBlock | null = null;
  let fence: string | null = null;
  let inComment = false;
  let prevBlank = true;
  const lead: LeadInState = { leadIn: false, leadInItems: false };
  const flush = (): void => {
    if (open === null) return;
    const text = open.lines.map((l) => l.text).join(" ");
    if (text.length > MAX_RULE_BLOCK_CHARS) {
      open = null;
      return;
    }
    advanceLeadIn(open, text, lead);
    blocks.push(open);
    open = null;
  };
  let i = 0;
  if (/^---\s*$/.test(lines[0] ?? "")) {
    const close = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (close > 0) i = close + 1; // front matter (X1)
  }
  for (; i < lines.length; i++) {
    const line = lines.at(i) ?? "";
    const no = i + 1;
    if (fence !== null) {
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.length > MAX_LINE_CHARS) { // never scanned (bounds every regex below)
      flush();
      prevBlank = true;
      continue;
    }
    const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      flush();
      fence = (fenceOpen.at(1) ?? "").slice(0, 3);
      continue;
    }
    if (line.trim() === "") {
      flush();
      prevBlank = true;
      continue;
    }
    const heading = ATX.exec(line);
    if (heading) {
      flush();
      const level = (heading.at(1) ?? "").length;
      const text = heading.at(2) ?? "";
      while (headings.length > 0 && (headings.at(-1)?.level ?? 0) >= level) headings.pop();
      headings.push({ level, text });
      firstHeading ??= text;
      lead.leadIn = false;
      prevBlank = false;
      continue;
    }
    const trimmed = line.trim();
    const isSkipped =
      trimmed.startsWith(">") || trimmed.startsWith("|") || /^<\/?[A-Za-z!]/.test(trimmed) || /^\[[^\]]{1,200}\]:\s/.test(trimmed) || HR.test(line);
    if (trimmed.startsWith("<!--")) {
      flush();
      if (!trimmed.includes("-->")) inComment = true;
      continue;
    }
    if (isSkipped) {
      flush();
      prevBlank = false;
      continue;
    }
    const indent = (/^\s*/.exec(line)?.[0] ?? "").replace(/\t/g, "    ").length;
    if (ITEM.test(line)) {
      flush();
      open = { kind: "item", lines: [{ no, text: trimmed }], headings: headings.slice(), context: null };
      prevBlank = false;
      continue;
    }
    if (open === null && indent >= 4 && prevBlank) { // indented code, or a nested paragraph of a list (conservatively not scanned)
      prevBlank = false;
      continue;
    }
    if (open === null) {
      open = { kind: "para", lines: [{ no, text: trimmed }], headings: headings.slice(), context: null };
    } else open.lines.push({ no, text: trimmed });
    prevBlank = false;
  }
  flush();
  for (const b of blocks) {
    if (b.context === null && b.headings.some((h) => CHANGELOG_HEADING.test(h.text))) b.context = "changelog";
    else if (b.headings.some((h) => EXAMPLE_HEADING.test(h.text))) b.context = "example";
  }
  return { blocks, firstHeading, lines };
}

const ABBREV = new Set(["e.g.", "i.e.", "etc.", "vs.", "cf.", "approx.", "no."]);
const CLOSERS = new Set([")", '"', "'", "`", "*", "_", "]", "\u201D", "\u2019"]);

// Work bound (review 2026-12-20): every candidate re-scanned the whole open stretch, quadratic over a block of `"x. A` pairs. A stretch past this length can
// never become a rule (MAX_RULE_CHARS), so splitSentences holds it open: the merged sentence is then too long and abstained, never split into an invented half-quote.
const MAX_QUOTE_SCAN_CHARS = 2000;

const hasQuoteChar = (s: string, from: number, to: number): boolean => ['"', "'", "\u201C"].some((q) => { const at = s.indexOf(q, from); return at >= 0 && at < to; });

/** True when `prefix` leaves a double quote or an apostrophe-opened single quote unclosed. */
function insideQuote(prefix: string): boolean {
  if (((prefix.match(/"/g) ?? []).length + (prefix.match(/[\u201C\u201D]/g) ?? []).length) % 2 === 1) return true;
  const open = [...prefix.matchAll(/(?:^|[\s(:])'(?=\S)/g)].pop();
  if (open === undefined) return false;
  return !/'(?=[\s.,;:)!?]|$)/.test(prefix.slice((open.index ?? 0) + open[0].length));
}

/** [start, end) offsets of each sentence in `s` (leading/trailing space excluded). Splits at `[.!?]` + closers + whitespace + `[A-Z0-9\`]`. */
export function splitSentences(s: string): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  const push = (a: number, b: number): void => {
    while (a < b && s.charAt(a) === " ") a++;
    while (b > a && s[b - 1] === " ") b--;
    if (b > a) out.push([a, b]);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (c !== "." && c !== "!" && c !== "?") continue;
    let j = i + 1;
    while (j < s.length && CLOSERS.has(s.charAt(j))) j++;
    let k = j;
    if (j < s.length) {
      if (s.charAt(j) !== " ") continue;
      while (k < s.length && s.charAt(k) === " ") k++;
      if (k >= s.length) { push(start, j); start = s.length; break; }
      if (!/[A-Z0-9`]/.test(s.charAt(k))) continue;
    }
    if (j - start > MAX_QUOTE_SCAN_CHARS ? hasQuoteChar(s, start, j) : insideQuote(s.slice(start, j))) continue; // never split inside an open quotation: the half-quote would be an invented rule
    if (c === ".") {
      const ws = s.lastIndexOf(" ", i) + 1;
      const token = s.slice(ws, i + 1);
      if (ABBREV.has(token.toLowerCase()) || /^[A-Z]\.$/.test(token) || /^[\w-]{1,60}(?:\.[\w-]{1,60})+\.$/.test(token)) continue;
    }
    push(start, j);
    start = k;
    i = k - 1;
  }
  if (start < s.length) push(start, s.length);
  return out;
}

// ---------- classification ----------

const MODALS: readonly [string, "must" | "should"][] = [
  ["must not", "must"], ["must", "must"], ["shall not", "must"], ["shall", "must"], ["may not", "must"], ["never", "must"], ["do not", "must"], ["don't", "must"],
  ["should not", "should"], ["shouldn't", "should"], ["should", "should"], ["always", "must"], ["is required to", "must"], ["are required to", "must"],
  ["is required", "must"], ["are required", "must"], ["is forbidden", "must"], ["are forbidden", "must"], ["is not allowed", "must"], ["are not allowed", "must"],
  ["may only", "must"], ["can only", "must"], ["is prohibited", "must"], ["are prohibited", "must"],
];
const MODAL_RE = new RegExp(`\\b(${[...MODALS].map(([m]) => m).sort((a, b) => b.length - a.length).join("|")})\\b`, "i");
const VERBS = new Set(
  "use prefer avoid keep run add write name put place wrap extend follow ensure check treat return throw import export define declare mock test document update commit pass call validate handle log store read open create register wire configure reuse skip limit restrict separate isolate inject depend consult ask stop".split(" "),
);
const NEG_MODAL = /\b(?:do|does|need|did) not (?:have|need) to\b|\bneedn't\b|\bnot (?:required|necessary|needed)\b|\boptional\b|\bno need to\b|\bmust not be confused\b|\bnever mind\b/i;
const HISTORICAL = /\b(?:used to|previously|formerly|no longer|originally|until now|we decided|we chose|was|were|had to|have been|has been|deprecated|removed|superseded|legacy|obsolete)\b/i;
const TEMPLATE = /<[^>\n]{1,40}>|\{\{|\bTODO\b|\bFIXME\b|\bXXX\b|\.\.\.|lorem/i;

export type SentenceVerdict =
  | { kind: "none" }
  | { kind: "excluded"; reason: "example" | "historical" | "other" }
  | { kind: "too_long" }
  | { kind: "rule"; text: string; modal: "must" | "should" };

function imperative(text: string): boolean {
  const t = text.replace(/^(?:\*\*|__|\*|_)+/, "").replace(/^please\s+/i, "");
  if (/^(?:make sure|be sure to)\b/i.test(t)) return true;
  const w = /^([A-Za-z]+)(?=[\s*_])/.exec(t);
  return w !== null && VERBS.has((w.at(1) ?? "").toLowerCase());
}

/** Classifies one raw sentence (G-M/G-I, then X2/X4-X7, then the length rules). `text` in a rule verdict is the N1 text. */
export function classifySentence(raw: string): SentenceVerdict {
  const text = normaliseRuleSpan(raw);
  if (text === "") return { kind: "none" };
  const probe = text.replace(/[\u2018\u2019]/g, "'");
  const m = MODAL_RE.exec(probe);
  const words = text.split(" ").length;
  const isImp = !m && imperative(probe);
  if (!m && !isImp) return { kind: "none" };
  if (words < 5) return { kind: "none" };
  const modal: "must" | "should" = m ? (MODALS.find(([k]) => k === (m.at(1) ?? "").toLowerCase())?.[1] ?? "should") : "should";
  const modalAt = m ? m.index : 0;
  // X4 first: a historical sentence is reported as such even when it is also a template.
  if (HISTORICAL.test(probe)) return { kind: "excluded", reason: "historical" };
  if (/^["\u201C\u2018'].+["\u201D\u2019']\.?$/.test(text)) return { kind: "excluded", reason: "example" };
  const eg = /\b(?:e\.g\.|for example)/i.exec(probe);
  if (eg !== null && eg.index < modalAt) return { kind: "excluded", reason: "example" };
  if (/[?:]$/.test(text) || NEG_MODAL.test(probe) || TEMPLATE.test(text)) return { kind: "excluded", reason: "other" };
  let ascii = 0;
  for (const ch of text) if (ch >= " " && ch <= "~") ascii++;
  if (ascii / text.length < 0.7 || (text.match(/`/g) ?? []).length % 2 === 1) return { kind: "none" }; // X9 / unbalanced backtick
  if (words > 60 || text.length > MAX_RULE_CHARS) return { kind: "too_long" };
  return { kind: "rule", text, modal };
}

// D6 injection tripwire: see ./injection.ts (one closed pattern list, shared with the admin UI through the rule DTO).
export { injectionLike } from "./injection.js";

// ---------- G-C gate commands ----------

const TOOLS = /^(?:eslint|biome|tsc|depcruise|dependency-cruiser|vitest|jest|pytest|go test|go vet|golangci-lint|cargo clippy|cargo test|ruff|mypy|prettier --check|knip|madge|ls-lint|commitlint|semgrep|gitleaks)\b/;
const RUNNER_PREFIX = /^(?:npx|bunx|pnpm exec|pnpm dlx|yarn dlx|yarn exec|npm exec|poetry run|uv run|python -m|\.\/node_modules\/\.bin\/)\s+/;
const NOT_GATE_TARGET = /^(?:build|dev|start|deploy|publish|release)$/;
const SCRIPT_NAME = /^(?:lint|typecheck|type-check|check|test|verify|validate|ci|format:check|lint:.+|test:.+|check:.+)$/;

/** Script names a segment runs through a package manager (`pnpm run lint`, `pnpm test`, `npm run -s check:x`); null if none. */
export function scriptInvoked(segment: string): string | null {
  const t = segment.trim().split(/\s+/);
  if (!/^(?:npm|pnpm|yarn|bun)$/.test(t[0] ?? "")) return null;
  const rest: string[] = [];
  for (let i = 1; i < t.length; i++) {
    const w = t.at(i) ?? "";
    if (/^(?:--filter|-F|-C|--dir|--workspace|-w|--prefix)$/.test(w)) i++;
    else if (!w.startsWith("-")) rest.push(w);
  }
  const name = rest[0] === "run" || rest[0] === "run-script" ? rest[1] : rest[0];
  if (name === "ci" && rest[0] !== "run" && rest[0] !== "run-script") return null; // `npm ci` installs; it is not the script `ci`
  return name && SCRIPT_NAME.test(name) && !NOT_GATE_TARGET.test(name) ? name : null;
}

/** The command segments of one shell line (split on `&&`, `;`, `||`, `|`), env assignments and runner prefixes dropped. */
export function commandSegments(line: string): string[] {
  return line.split(/&&|;|\|\||\|/).map((s) => s.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").replace(RUNNER_PREFIX, "")).filter((s) => s !== "");
}

export function gateToolsOf(segment: string): string | null {
  const m = TOOLS.exec(segment);
  return m ? m[0] : null;
}

/** G-C: is any segment of `line` a gate command (a closed tool list, a gating script, `make`/`just` target that is not a build)? */
export function isGateCommand(line: string): boolean {
  for (const seg of commandSegments(line)) {
    if (gateToolsOf(seg) !== null || scriptInvoked(seg) !== null) return true;
    const mj = /^(?:make|just)\s+([\w:.-]+)/.exec(seg);
    if (mj && !NOT_GATE_TARGET.test(mj.at(1) ?? "")) return true;
  }
  return false;
}

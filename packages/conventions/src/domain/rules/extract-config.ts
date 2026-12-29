// Enforced-config extractors E1-E7 (plan-conventions-sourced-rules.md "Source classes"). TEXT SCANS ONLY: a config is hostile repository content
// and is never executed or evaluated. Each extractor takes one file's lines and returns raw units (text, 1-based line numbers). Linear scans.
import { MAX_RULE_CHARS } from "../caps.js";
import { isGateCommand } from "./grammar.js";
import { normaliseRuleSpan } from "./normalise.js";

export interface RawUnit {
  text: string;
  startLine: number;
  endLine: number;
  unitKind: "sentence" | "setting" | "command";
  modal: "must" | "should" | null;
  headingPath: string;
}
/** `scoped`: entries abstained because their enclosing config object is limited to some files (`files:`), so the rule is not repository-wide. */
export interface ExtractResult { units: RawUnit[]; tooBroad: boolean; tooLong: number; scoped?: number }

const STRING = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const clean = (line: string): string => line.replace(STRING, '""').replace(/\/\/.*$/, "");
// Like `clean`, but a string that is an object KEY (followed by `:`) survives, so `files:` / `"files":` can still be seen in a structural scan.
const clean2 = (line: string): string =>
  line.replace(STRING, (m, off: number) => (/^\s*:/.test(line.slice(off + m.length)) ? m : '""')).replace(/\/\/.*$/, "");
const MAX_REGION_LINES = 3000;
const ln = (lines: readonly string[], i: number): string => lines.at(i) ?? "";
function memoGet(cache: Map<number, string>, k: number, make: () => string): string {
  let v = cache.get(k);
  if (v === undefined) { v = make(); cache.set(k, v); }
  return v;
}
const MAX_RUN_LINES = 1000;
const MAX_STEP_LINES = 150;

/** [start, end] line indexes of the bracket region opened on or after `from`: until depth returns to zero. */
function region(lines: readonly string[], from: number, col = 0): [number, number] | null {
  let depth = 0;
  let seen = false;
  for (let i = from; i < lines.length && i < from + MAX_REGION_LINES; i++) {
    for (const ch of clean(i === from ? ln(lines, i).slice(col) : ln(lines, i))) {
      if (ch === "{" || ch === "[") { depth++; seen = true; } else if (ch === "}" || ch === "]") depth--;
    }
    if (seen && depth <= 0) return [from, i];
    if (!seen && i > from + 1) return null;
  }
  return seen ? [from, Math.min(lines.length - 1, from + MAX_REGION_LINES)] : null;
}

/** The plain one-line string literal value of `key` on this line (no escapes, no templates), or null. */
function quotedValue(line: string, key: string): string | null {
  const m = new RegExp(`(?:^|[\\s{,])["']?${key}["']?\\s*:\\s*(["'])((?:(?!\\1)[^\\\\])+)\\1`).exec(line);
  return m ? (m.at(2) ?? "") : null;
}

/** A line that is only one plain quoted string (no escapes), optionally followed by `,` and a `//` comment: its inner text, or null. */
function plainQuoted(line: string): string | null {
  let t = line.trim();
  const comment = t.indexOf("//");
  if (comment > 0) {
    const head = t.slice(0, comment).trimEnd().replace(/,$/, "").trimEnd();
    if (head.length > 1 && head.endsWith(t.charAt(0))) t = head;
  }
  if (t.endsWith(",")) t = t.slice(0, -1).trimEnd();
  const q = t.charAt(0);
  if ((q !== '"' && q !== "'") || t.length < 3 || !t.endsWith(q)) return null;
  const inner = t.slice(1, -1);
  return inner.includes(q) || inner.includes("\\") ? null : inner;
}

/** A `run:` line of a workflow: the column of `run` and the inline value, or null. */
function runLine(line: string): { keyCol: number; value: string } | null {
  const idx = line.indexOf("run");
  if (idx < 0) return null;
  const lead = line.slice(0, idx).trimStart();
  if (lead !== "" && !(lead.length > 1 && lead.startsWith("-") && lead.slice(1).trim() === "")) return null;
  const rest = line.slice(idx + 3).trimStart();
  return rest.startsWith(":") ? { keyCol: idx, value: rest.slice(1).trim() } : null;
}

const finish = (units: RawUnit[], extra: Partial<ExtractResult> = {}): ExtractResult => ({ units, tooBroad: false, tooLong: 0, ...extra });
const wordsOk = (t: string): boolean => t.split(" ").length >= 3 && t.split(" ").length <= 60;

function sentenceUnits(lines: readonly string[], from: number, to: number, key: string, skip?: (idx: number) => boolean): ExtractResult {
  const units: RawUnit[] = [];
  let tooLong = 0;
  const keyOnly = new RegExp(`(?:^|[\\s{,])["']?${key}["']?\\s*:\\s*$`);
  for (let i = from; i <= to; i++) {
    // Prettier puts a long value on the NEXT line (`message:\n  'text',`): then the value is that one line, and the unit points at it.
    let at = i;
    let v = quotedValue(ln(lines, i), key);
    if (v === null && keyOnly.test(clean2(ln(lines, i)))) {
      let k = i + 1;
      while (k <= to && k < i + 4 && (ln(lines, k).trim() === "" || /^\s*\/\//.test(ln(lines, k)))) k++;
      const next = k <= to ? plainQuoted(ln(lines, k)) : null;
      if (next !== null) { v = next; at = k; }
    }
    if (v === null || (skip && skip(i))) continue;
    const text = normaliseRuleSpan(v);
    if (!wordsOk(text)) continue;
    if (text.length > MAX_RULE_CHARS) { tooLong++; continue; }
    units.push({ text, startLine: at + 1, endLine: at + 1, unitKind: "sentence", modal: null, headingPath: "" });
  }
  return finish(units, { tooLong });
}

/** E1: `comment:` literals inside the `forbidden` array, unless their object is severity ignore/info. */
export function extractDepCruiser(lines: readonly string[]): ExtractResult {
  const at = lines.findIndex((l) => /(?:^|[\s{,])["']?forbidden["']?\s*:\s*\[/.test(l));
  const r = at < 0 ? null : region(lines, at);
  if (r === null) return finish([]);
  // Bounded (review 2026-12-20): the enclosing object is looked for only within MAX_OBJECT_LINES lines and, on the comment's own line, only LEFT of the key,
  // so a file of one-line objects is linear, not quadratic. Not found within the bound => treated as ignore/info (the unit is skipped, never published).
  const MAX_OBJECT_LINES = 40;
  const cleaned = new Map<number, string>();
  const cl = (k: number): string => memoGet(cleaned, k, () => clean(ln(lines, k)));
  const objectOf = (idx: number): [number, number] | null => {
    let d = 0;
    let start = -1;
    const keyAt = ln(lines, idx).search(/["']?comment["']?\s*:/);
    outer: for (let k = idx; k >= Math.max(r[0], idx - MAX_OBJECT_LINES); k--) {
      const c = k === idx && keyAt >= 0 ? clean(ln(lines, idx).slice(0, keyAt)) : cl(k);
      for (let x = c.length - 1; x >= 0; x--) {
        if (c.charAt(x) === "}") d++;
        else if (c.charAt(x) === "{") { if (d === 0) { start = k; break outer; } d--; }
      }
    }
    if (start < 0) return null;
    let depth = 0;
    for (let k = start; k <= Math.min(r[1], start + MAX_OBJECT_LINES); k++) {
      for (const ch of cl(k)) { if (ch === "{") depth++; else if (ch === "}") depth--; }
      if (depth <= 0) return [start, k];
    }
    return null;
  };
  return sentenceUnits(lines, r[0], r[1], "comment", (idx) => {
    const o = objectOf(idx);
    if (o === null) return true;
    return lines.slice(o[0], o[1] + 1).some((l) => /["']?severity["']?\s*:\s*["'](?:ignore|info)["']/.test(l));
  });
}

const MAX_ESLINT_KEYS = 200;
const MAX_SCOPE_LINES = 400;

/** The nearest bracket opened before (line, col) and not yet closed, searching back at most MAX_SCOPE_LINES lines; null when none within the bound. */
function openerBefore(cl: (k: number) => string, line: number, col: number): { line: number; col: number; ch: string } | null {
  let d = 0;
  for (let k = line; k >= Math.max(0, line - MAX_SCOPE_LINES); k--) {
    const c = k === line ? cl(k).slice(0, col) : cl(k);
    for (let x = c.length - 1; x >= 0; x--) {
      const ch = c.charAt(x);
      if (ch === "}" || ch === "]") d++;
      else if (ch === "{" || ch === "[") { if (d === 0) return { line: k, col: x, ch }; d--; }
    }
  }
  return null;
}

/** Text of the object opened at `at` that sits at its own top level (nested brackets and their content dropped); null if it does not close within the bound. */
function topLevelText(cl: (k: number) => string, at: { line: number; col: number }): string | null {
  let depth = 0;
  let out = "";
  for (let k = at.line; k < at.line + MAX_SCOPE_LINES; k++) {
    const c = cl(k);
    for (let x = k === at.line ? at.col : 0; x < c.length; x++) {
      const ch = c.charAt(x);
      if (ch === "{" || ch === "[") { depth++; if (depth === 1) continue; }
      else if (ch === "}" || ch === "]") { depth--; if (depth === 0) return out; }
      if (depth === 1) out += ch;
    }
    out += "\n";
  }
  return null;
}

/** The severity word right after `key:` on this line or (Prettier) the next non-blank one: `active` only for "error" / 2, `array` when it is `[`-wrapped. */
function ruleLevel(lines: readonly string[], i: number, col: number): { active: boolean; array: boolean; col: number } {
  let rest = ln(lines, i).slice(col).replace(/^[^:]*:/, "");
  let k = i;
  while (rest.trim() === "" && k + 1 < lines.length && k < i + 3) rest = ln(lines, ++k);
  const m = /^\s*(\[)?\s*(?:(["'])(error|warn|off)\2|([012])\b)/.exec(rest);
  const arrayOnly = /^\s*\[\s*$/.test(rest);
  if (m === null && arrayOnly && k + 1 < lines.length) { const n = /^\s*(?:(["'])(error|warn|off)\1|([012])\b)/.exec(ln(lines, k + 1)); return { active: n?.[2] === "error" || n?.[3] === "2", array: true, col }; }
  return { active: m !== null && (m[3] === "error" || m[4] === "2"), array: m?.[1] === "[", col };
}

/**
 * E2: `message:` literals inside ACTIVE `no-restricted-*` entries of an eslint config (flat `eslint.config.*` or legacy `.eslintrc.*`, JS/CJS/MJS/TS/JSON).
 * Text scan only. An entry is read only when its level is "error"/2 (a "warn", "off", 0 or 1 entry does not block a merge, so it is not an enforced rule) and
 * its enclosing config object has no `files:` key (a rule scoped to some files is not repository-wide, so it abstains and is counted in `scoped`).
 */
export function extractEslint(lines: readonly string[]): ExtractResult {
  const out: RawUnit[] = [];
  let tooLong = 0;
  let scoped = 0;
  const cache = new Map<number, string>();
  const cl = (k: number): string => k < lines.length ? memoGet(cache, k, () => clean2(ln(lines, k))) : "";
  let keys = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /(?:^|[\s{,])["']?no-restricted-(?:imports|syntax|properties|globals|exports)["']?\s*:/.exec(ln(lines, i));
    if (m === null || /^\s*(?:\/\/|\*|\/\*)/.test(ln(lines, i)) || ++keys > MAX_ESLINT_KEYS) continue;
    const col = m.index + m[0].search(/\S/);
    const lvl = ruleLevel(lines, i, col);
    if (!lvl.active || !lvl.array) continue;
    const r = region(lines, i, col);
    if (r === null) continue;
    const rulesObj = openerBefore(cl, i, col);
    const config = rulesObj === null ? null : openerBefore(cl, rulesObj.line, rulesObj.col);
    const top = config !== null && config.ch === "{" ? topLevelText(cl, config) : null;
    if (config !== null && config.ch === "{" && (top === null || /(?:^|[\s,{])["']?files["']?\s*:/.test(top))) {
      scoped++;
      i = r[1];
      continue;
    }
    const got = sentenceUnits(lines, r[0], r[1], "message");
    out.push(...got.units);
    tooLong += got.tooLong;
    i = r[1];
  }
  const seen = new Set<number>();
  const units = out.filter((u) => {
    if (seen.has(u.startLine)) return false;
    seen.add(u.startLine);
    return true;
  });
  return finish(units, { tooLong, scoped });
}

/**
 * E3: rules at level "error" under linter.rules, in either biome form (`"rule": "error"` or `"rule": { "level": "error", ... }`, on one line or over a few
 * lines, several to a line, trailing `//` comments allowed); more than `maxUnits` means a rule-set, not a curated list.
 */
export function extractBiome(lines: readonly string[], maxUnits: number): ExtractResult {
  const linter = lines.findIndex((l) => /["']linter["']\s*:/.test(l));
  const rulesAt = linter < 0 ? -1 : lines.findIndex((l, i) => i >= linter && /["']rules["']\s*:/.test(l));
  const r = rulesAt < 0 ? null : region(lines, rulesAt);
  if (r === null) return finish([]);
  const units: RawUnit[] = [];
  const ONE_LINE = /"([A-Za-z0-9_]{1,80})"\s*:\s*(?:"error"|\{[^{}]{0,200}?"level"\s*:\s*"error"[^{}]{0,200}\})/g;
  const unit = (text: string, start: number, end: number): RawUnit => ({ text: normaliseRuleSpan(text), startLine: start, endLine: end, unitKind: "setting", modal: null, headingPath: "" });
  for (let i = r[0]; i <= r[1]; i++) {
    const line = ln(lines, i).replace(/\s\/\/.*$/, "");
    for (const m of line.matchAll(ONE_LINE)) if (m[1] !== "level") units.push(unit(m[0], i + 1, i + 1));
    // The same object spread over lines: `"rule": {` ... `"level": "error"` ... `}`, no nested object and no comment inside.
    if (/^\s*"[A-Za-z0-9_]{1,80}"\s*:\s*\{\s*$/.test(line)) {
      let k = i + 1;
      const body = [line.trim()];
      while (k <= r[1] && k < i + 8 && !/[{}]|\/\//.test(ln(lines, k))) body.push(ln(lines, k)), k++;
      if (k <= r[1] && /^\s*\}\s*,?\s*$/.test(ln(lines, k)) && /"level"\s*:\s*"error"/.test(body.join("\n"))) units.push(unit(`${body.join("\n")}\n}`, i + 1, k + 1));
    }
  }
  return units.length > maxUnits ? finish([], { tooBroad: true }) : finish(units);
}

const TSC_KEYS = new Set(
  "strict noImplicitAny strictNullChecks noUncheckedIndexedAccess exactOptionalPropertyTypes noImplicitOverride noImplicitReturns noFallthroughCasesInSwitch noUnusedLocals noUnusedParameters verbatimModuleSyntax noPropertyAccessFromIndexSignature".split(" "),
);
/** E4: the single line `"<key>": true` for a key in the closed allowlist. `extends` is not resolved. */
export function extractTsconfig(lines: readonly string[]): ExtractResult {
  const units: RawUnit[] = [];
  lines.forEach((l, i) => {
    const m = /^\s*"([A-Za-z]+)"\s*:\s*true\s*,?\s*(?:\/\/.*)?$/.exec(l);
    if (m && TSC_KEYS.has(m[1])) units.push({ text: `"${m[1]}": true`, startLine: i + 1, endLine: i + 1, unitKind: "setting", modal: null, headingPath: "" });
  });
  return finish(units);
}

/** True when the line is whitespace for `col` columns, then `-` and a whitespace character (a YAML list-item dash). */
function isDashAt(line: string, col: number): boolean {
  return line.slice(0, col).trim() === "" && line.charAt(col) === "-" && /\s/.test(line.charAt(col + 1));
}

const commandUnit = (text: string, line: number): RawUnit => ({ text: normaliseRuleSpan(text), startLine: line, endLine: line, unitKind: "command", modal: null, headingPath: "" });
const unquote = (v: string): string => v.trim().replace(/^(["'])(.*)\1$/, "$2");

/** E5: gate `run:` lines of a workflow that runs on pull_request/push/merge_group (step without continue-on-error, job without `if: false`), or GitLab `script:` items. */
export function extractCi(lines: readonly string[], gitlab: boolean): ExtractResult {
  const units: RawUnit[] = [];
  const push = (cmd: string, line: number): void => {
    if (cmd !== "" && units.length < 200 && units[units.length - 1]?.startLine !== line && isGateCommand(cmd)) units.push(commandUnit(cmd, line));
  };
  if (gitlab) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:before_)?script:\s*$/.exec(ln(lines, i));
      if (!m) continue;
      const base = m[1].length;
      for (let k = i + 1; k < lines.length; k++) {
        const l = ln(lines, k);
        if (l.trim() === "") continue;
        if (leadingWs(l) <= base && !/^\s*-/.test(l)) break;
        const it = /^\s*-\s+(.+?)\s*$/.exec(l);
        if (it) push(unquote(it[1]), k + 1);
        else if (leadingWs(l) <= base) break;
      }
    }
    return finish(units.slice(0, 200));
  }
  const onAt = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (onAt < 0) return finish([]);
  let onText = ln(lines, onAt);
  for (let k = onAt + 1; k < lines.length && (ln(lines, k).trim() === "" || /^\s/.test(ln(lines, k))); k++) onText += `\n${ln(lines, k)}`;
  if (!/\b(?:pull_request|push|merge_group)\b/.test(onText)) return finish([]);
  const jobsAt = lines.findIndex((l) => /^jobs\s*:/.test(l));
  if (jobsAt < 0) return finish([]);
  const jobIndent = lines.slice(jobsAt + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("#"))?.search(/\S/) ?? 2;
  const indentOf = (l: string): number => l.search(/\S/);
  let jobEnd = -1;
  let jobDisabled = false;
  let examined = 0;
  for (let i = jobsAt + 1; i < lines.length; i++) {
    const m = runLine(ln(lines, i));
    if (m === null) continue;
    // Work bound (review 2026-12-20): at most MAX_RUN_LINES `run:` lines per file and MAX_STEP_LINES lines scanned around each, so no file is quadratic.
    if (++examined > MAX_RUN_LINES || units.length >= 200) break;
    const keyCol = m.keyCol;
    // step bounds: from the dash line (column keyCol-2) to the next line at or left of it
    let s = i;
    if (!/^\s*-\s/.test(ln(lines, i))) { const col = Math.max(0, keyCol - 2); while (s > jobsAt && i - s < MAX_STEP_LINES && !isDashAt(ln(lines, s), col)) s--; }
    let e = i;
    for (let k = i + 1; k < lines.length && k - i <= MAX_STEP_LINES; k++) { if (ln(lines, k).trim() !== "" && indentOf(ln(lines, k)) <= keyCol - 2) break; e = k; }
    if (lines.slice(s, e + 1).some((l) => /continue-on-error\s*:\s*true/.test(l))) continue;
    // The enclosing job is found once per job (review 2026-12-20: a per-step scan of the whole job was quadratic), reused while `i` stays inside it.
    {
      let j = i;
      while (j > jobsAt && !(ln(lines, j).trim() !== "" && indentOf(ln(lines, j)) === jobIndent)) j--;
      jobEnd = i;
      for (let k = i + 1; k < lines.length; k++) { if (ln(lines, k).trim() !== "" && indentOf(ln(lines, k)) <= jobIndent) break; jobEnd = k; }
      jobDisabled = lines.slice(j, jobEnd + 1).some((l) => indentOf(l) === jobIndent + 2 && /^\s*if\s*:\s*false\s*$/.test(l));
    }
    if (jobDisabled) continue;
    const val = m.value;
    if (/^[|>][+-]?\s*$/.test(val)) {
      let n = 0;
      for (let k = i + 1; k < lines.length && n < 5; k++) {
        const l = ln(lines, k);
        if (l.trim() === "") continue;
        if (indentOf(l) <= keyCol) break;
        if (l.trim().startsWith("#")) continue;
        push(l.trim().replace(/\s*(?:\\|&&|\|\||;)$/, ""), k + 1);
        n++;
      }
    } else push(unquote(val.replace(/\s+#.*$/, "")), i + 1);
  }
  return finish(units.slice(0, 200));
}

/** E6: lefthook `run:`, pre-commit `entry:`, husky script lines that are gate commands. */
export function extractHooks(lines: readonly string[], husky: boolean): ExtractResult {
  const units: RawUnit[] = [];
  lines.forEach((l, i) => {
    let cmd: string | null = null;
    if (husky) {
      const t = l.trim();
      if (t !== "" && !t.startsWith("#") && !/^(?:\.|source)\s/.test(t) && !/^exit\b/.test(t)) cmd = t;
    } else {
      const m = /^\s*(?:-\s+)?(?:run|entry)\s*:(.*)$/.exec(l);
      const v = m?.[1]?.trim() ?? "";
      if (v !== "" && !/^[|>][+-]?$/.test(v)) cmd = unquote(v.replace(/\s+#.*$/, ""));
    }
    if (cmd !== null && isGateCommand(cmd)) units.push(commandUnit(cmd, i + 1));
  });
  return finish(units);
}

const SCRIPT_KEY = /^(?:lint|typecheck|type-check|check|test|verify|validate|ci|format:check|lint:.+|test:.+|check:.+)$/;
/** E7: `"key": "value"` entries of `scripts` whose key is a gate name; at most 12 per file. */
export function extractScripts(lines: readonly string[]): ExtractResult {
  const at = lines.findIndex((l) => /^\s*"scripts"\s*:\s*\{/.test(l));
  const r = at < 0 ? null : region(lines, at);
  if (r === null) return finish([]);
  const units: RawUnit[] = [];
  for (let i = r[0] + 1; i < r[1] && units.length < 12; i++) {
    const m = /^\s*"([^"\\]{1,80})"\s*:\s*"((?:[^"\\]|\\.){1,1000})"\s*,?\s*$/.exec(ln(lines, i));
    if (m && SCRIPT_KEY.test(m[1])) units.push(commandUnit(`"${m[1]}": "${m[2]}"`, i + 1));
  }
  return finish(units);
}

function leadingWs(s: string): number {
  return s.length - s.trimStart().length;
}

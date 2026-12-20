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
export interface ExtractResult { units: RawUnit[]; tooBroad: boolean; tooLong: number }

const STRING = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const clean = (line: string): string => line.replace(STRING, '""').replace(/\/\/.*$/, "");
const MAX_REGION_LINES = 3000;
const MAX_RUN_LINES = 1000;
const MAX_STEP_LINES = 150;

/** [start, end] line indexes of the bracket region opened on or after `from`: until depth returns to zero. */
function region(lines: readonly string[], from: number): [number, number] | null {
  let depth = 0;
  let seen = false;
  for (let i = from; i < lines.length && i < from + MAX_REGION_LINES; i++) {
    for (const ch of clean(lines[i]!)) {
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
  return m ? m[2]! : null;
}

const finish = (units: RawUnit[], extra: Partial<ExtractResult> = {}): ExtractResult => ({ units, tooBroad: false, tooLong: 0, ...extra });
const wordsOk = (t: string): boolean => t.split(" ").length >= 3 && t.split(" ").length <= 60;

function sentenceUnits(lines: readonly string[], from: number, to: number, key: string, skip?: (idx: number) => boolean): ExtractResult {
  const units: RawUnit[] = [];
  let tooLong = 0;
  for (let i = from; i <= to; i++) {
    const v = quotedValue(lines[i]!, key);
    if (v === null || (skip && skip(i))) continue;
    const text = normaliseRuleSpan(v);
    if (!wordsOk(text)) continue;
    if (text.length > MAX_RULE_CHARS) { tooLong++; continue; }
    units.push({ text, startLine: i + 1, endLine: i + 1, unitKind: "sentence", modal: null, headingPath: "" });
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
  const cl = (k: number): string => cleaned.get(k) ?? (cleaned.set(k, clean(lines[k]!)), cleaned.get(k)!);
  const objectOf = (idx: number): [number, number] | null => {
    let d = 0;
    let start = -1;
    const keyAt = lines[idx]!.search(/["']?comment["']?\s*:/);
    outer: for (let k = idx; k >= Math.max(r[0], idx - MAX_OBJECT_LINES); k--) {
      const c = k === idx && keyAt >= 0 ? clean(lines[idx]!.slice(0, keyAt)) : cl(k);
      for (let x = c.length - 1; x >= 0; x--) {
        if (c[x] === "}") d++;
        else if (c[x] === "{") { if (d === 0) { start = k; break outer; } d--; }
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

/** E2: `message:` literals inside no-restricted-* entries. */
export function extractEslint(lines: readonly string[]): ExtractResult {
  const out: RawUnit[] = [];
  let tooLong = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/no-restricted-(?:imports|syntax|properties|globals|exports)/.test(lines[i]!)) continue;
    const r = region(lines, i);
    if (r === null) continue;
    const got = sentenceUnits(lines, r[0], r[1], "message");
    out.push(...got.units);
    tooLong += got.tooLong;
    i = r[1];
  }
  const seen = new Set<number>();
  const units = out.filter((u) => !seen.has(u.startLine) && seen.add(u.startLine));
  return finish(units, { tooLong });
}

/** E3: `"<rule>": "error"` lines under linter.rules; more than 40 means a rule-set, not a curated list. */
export function extractBiome(lines: readonly string[], maxUnits: number): ExtractResult {
  const linter = lines.findIndex((l) => /["']linter["']\s*:/.test(l));
  const rulesAt = linter < 0 ? -1 : lines.findIndex((l, i) => i >= linter && /["']rules["']\s*:/.test(l));
  const r = rulesAt < 0 ? null : region(lines, rulesAt);
  if (r === null) return finish([]);
  const units: RawUnit[] = [];
  for (let i = r[0]; i <= r[1]; i++) {
    const m = /^\s*"([A-Za-z0-9_]{1,80})"\s*:\s*"error"\s*,?\s*$/.exec(lines[i]!);
    if (m) units.push({ text: `"${m[1]}": "error"`, startLine: i + 1, endLine: i + 1, unitKind: "setting", modal: null, headingPath: "" });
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
    const m = /^\s*"([A-Za-z]{1,60})"\s*:\s*true\s*,?\s*(?:\/\/.*)?$/.exec(l);
    if (m && TSC_KEYS.has(m[1]!)) units.push({ text: `"${m[1]}": true`, startLine: i + 1, endLine: i + 1, unitKind: "setting", modal: null, headingPath: "" });
  });
  return finish(units);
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
      const m = /^(\s*)(?:before_)?script:\s*$/.exec(lines[i]!);
      if (!m) continue;
      const base = m[1]!.length;
      for (let k = i + 1; k < lines.length; k++) {
        const l = lines[k]!;
        if (l.trim() === "") continue;
        if (/^\s*/.exec(l)![0].length <= base && !/^\s*-/.test(l)) break;
        const it = /^\s*-\s+(.+?)\s*$/.exec(l);
        if (it) push(unquote(it[1]!), k + 1);
        else if (/^\s*/.exec(l)![0].length <= base) break;
      }
    }
    return finish(units.slice(0, 200));
  }
  const onAt = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  if (onAt < 0) return finish([]);
  let onText = lines[onAt]!;
  for (let k = onAt + 1; k < lines.length && (lines[k]!.trim() === "" || /^\s/.test(lines[k]!)); k++) onText += `\n${lines[k]}`;
  if (!/\b(?:pull_request|push|merge_group)\b/.test(onText)) return finish([]);
  const jobsAt = lines.findIndex((l) => /^jobs\s*:/.test(l));
  if (jobsAt < 0) return finish([]);
  const jobIndent = lines.slice(jobsAt + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("#"))?.search(/\S/) ?? 2;
  const indentOf = (l: string): number => l.search(/\S/);
  let jobEnd = -1;
  let jobDisabled = false;
  let examined = 0;
  for (let i = jobsAt + 1; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    // Work bound (review 2026-12-20): at most MAX_RUN_LINES `run:` lines per file and MAX_STEP_LINES lines scanned around each, so no file is quadratic.
    if (++examined > MAX_RUN_LINES || units.length >= 200) break;
    const keyCol = m[0].indexOf("run");
    // step bounds: from the dash line (column keyCol-2) to the next line at or left of it
    let s = i;
    if (!/^\s*-\s/.test(lines[i]!)) { const dash = new RegExp(`^\\s{${Math.max(0, keyCol - 2)}}-\\s`); while (s > jobsAt && i - s < MAX_STEP_LINES && !dash.test(lines[s]!)) s--; }
    let e = i;
    for (let k = i + 1; k < lines.length && k - i <= MAX_STEP_LINES; k++) { if (lines[k]!.trim() !== "" && indentOf(lines[k]!) <= keyCol - 2) break; e = k; }
    if (lines.slice(s, e + 1).some((l) => /continue-on-error\s*:\s*true/.test(l))) continue;
    // The enclosing job is found once per job (review 2026-12-20: a per-step scan of the whole job was quadratic), reused while `i` stays inside it.
    if (true) {
      let j = i;
      while (j > jobsAt && !(lines[j]!.trim() !== "" && indentOf(lines[j]!) === jobIndent)) j--;
      jobEnd = i;
      for (let k = i + 1; k < lines.length; k++) { if (lines[k]!.trim() !== "" && indentOf(lines[k]!) <= jobIndent) break; jobEnd = k; }
      jobDisabled = lines.slice(j, jobEnd + 1).some((l) => indentOf(l) === jobIndent + 2 && /^\s*if\s*:\s*false\s*$/.test(l));
    }
    if (jobDisabled) continue;
    const val = m[2]!.trim();
    if (/^[|>][+-]?\s*$/.test(val)) {
      let n = 0;
      for (let k = i + 1; k < lines.length && n < 5; k++) {
        const l = lines[k]!;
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
      const m = /^\s*(?:-\s+)?(?:run|entry)\s*:\s*(.+?)\s*$/.exec(l);
      if (m && !/^[|>][+-]?$/.test(m[1]!)) cmd = unquote(m[1]!.replace(/\s+#.*$/, ""));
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
    const m = /^\s*"([^"\\]{1,80})"\s*:\s*"((?:[^"\\]|\\.){1,1000})"\s*,?\s*$/.exec(lines[i]!);
    if (m && SCRIPT_KEY.test(m[1]!)) units.push(commandUnit(`"${m[1]}": "${m[2]}"`, i + 1));
  }
  return finish(units);
}

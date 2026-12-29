// Entry 12: serverless, function-per-handler (plan-conventions-pattern-catalog.md). Deterministic, text scan (Phase 0 V3: arrow-function
// exports are not units). Decisions marked agent-assessed 2026-12-19; owner may overrule.
//  - Handler signals per line: TS/JS `export (const|async function|function) handler`, `exports.handler =`, `module.exports.handler =`,
//    `export default { fetch`; Python `def lambda_handler(` / `def handler(event`; Go `lambda.Start(`. A file's handler count is its
//    matching lines (shortcut: a multi-line `export default {\n fetch` is invisible).
//  - Functions-root = the IMMEDIATE directory of >= 3 handler-bearing files (shortcut: `functions/<name>/handler.ts` layouts, one file
//    per directory, are not roots; upgrade by grouping on the nearest common ancestor).
//  - Config entries: `handler:` in serverless.y(a)ml; `Handler:` in template.y(a)ml that mentions AWS::Serverless or AWS::Lambda::Function.
//    A value with no `.`, a `::` (Java), a `${` or `!` (variable/intrinsic) is excluded from M. Resolution = path before the last `.`
//    under the config directory (or a `CodeUri:` of the same file) plus a source extension.
//  - Kill switch ids: `serverless:*` (CONVENTIONS_DISABLED_ITEMS).
import type { MeasuredItem } from "../dtos.js";
import { isSensitivePath } from "../sensitive-names.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { getOrSet, item } from "./shared.js";

const MIN_FUNCTIONS_ROOT = 3;
const MAX_CONFIG_ENTRIES = 500;
const HANDLER_LINES = [
  /^\s*export\s+(?:const|async\s+function|function)\s+handler\b/,
  /\b(?:module\.)?exports\.handler\s*=/,
  /^\s*export\s+default\s*\{\s*(?:async\s+)?fetch\b/,
  /^\s*def\s+lambda_handler\s*\(/,
  /^\s*def\s+handler\s*\(\s*event\b/,
  /\blambda\.Start\(/,
];
const CONFIG_FILE = /(?:^|\/)(?:serverless\.ya?ml|template\.ya?ml)$/;
const SOURCE_EXTS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rb", "php", "cs", "kt"];

const dirOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/")));
const normalize = (p: string): string => {
  const out: string[] = [];
  for (const s of p.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};
const unquote = (s: string): string => s.replace(/^["']|["']$/g, "");

function handlerFiles(ctx: MeasureContext): { path: string; count: number }[] {
  const out: { path: string; count: number }[] = [];
  for (const f of ctx.view.parsedSources) {
    if (isSensitivePath(f.path)) continue;
    let count = 0;
    for (const line of ctx.view.linesOf(f)) if (HANDLER_LINES.some((re) => re.test(line))) count++;
    if (count > 0) out.push({ path: f.path, count });
  }
  return out;
}

function handlerTarget(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const h = unquote(raw);
  const dot = h.lastIndexOf(".");
  if (dot <= 0 || h.includes("::") || h.includes("${") || h.startsWith("!")) return undefined;
  return h.slice(0, dot);
}

function handlerKey(isSam: boolean): RegExp {
  return isSam ? /^\s*Handler:\s*(\S+)\s*$/ : /^\s*handler:\s*(\S+)\s*$/;
}

function configBases(dir: string, lines: readonly string[]): string[] {
  const uris = lines.flatMap((l) => /^\s*CodeUri:\s*(\S+)\s*$/.exec(l)?.[1] ?? []);
  return [dir, ...uris.map((c) => normalize(`${dir}/${unquote(c)}`))];
}

function isConfigCandidate(f: { path: string; content?: string | undefined }, lines: readonly string[], isSam: boolean): boolean {
  if (!CONFIG_FILE.test(f.path) || isSensitivePath(f.path) || f.content === undefined) return false;
  return !isSam || lines.some((l) => /AWS::(?:Serverless|Lambda::Function)/.test(l));
}

function configEntries(ctx: MeasureContext, paths: ReadonlySet<string>): { config: string; resolved: boolean }[] {
  const out: { config: string; resolved: boolean }[] = [];
  for (const f of ctx.view.files) {
    const lines = f.content === undefined ? [] : ctx.view.linesOf(f);
    const isSam = /(?:^|\/)template\.ya?ml$/.test(f.path);
    if (!isConfigCandidate(f, lines, isSam)) continue;
    const key = handlerKey(isSam);
    const bases = configBases(dirOf(f.path), lines);
    for (const l of lines) {
      const target = handlerTarget(key.exec(l)?.[1]);
      if (target === undefined) continue;
      const resolved = bases.some((b) => SOURCE_EXTS.some((e) => paths.has(normalize(`${b}/${target}`) + `.${e}`)));
      out.push({ config: f.path, resolved });
      if (out.length >= MAX_CONFIG_ENTRIES) return out;
    }
  }
  return out;
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const byDir = new Map<string, { path: string; count: number }[]>();
  for (const h of handlerFiles(ctx)) getOrSet(byDir, dirOf(h.path), () => []).push(h);
  const inRoots = [...byDir.values()].filter((g) => g.length >= MIN_FUNCTIONS_ROOT).flat();
  if (inRoots.length > 0) {
    const single = inRoots.filter((h) => h.count === 1);
    out.push(item("serverless:handler-files-exporting-one-handler", "handler-bearing source files in function directories that export exactly one request handler", single.length, inRoots.length, single.map((h) => h.path)));
  }
  const entries = configEntries(ctx, new Set(ctx.view.files.map((f) => f.path)));
  if (entries.length > 0) {
    const ok = entries.filter((e) => e.resolved);
    out.push(item("serverless:config-handlers-resolving-to-files", "function entries declared in deployment config that point at an existing source file", ok.length, entries.length, ok.map((e) => e.config)));
  }
  return out;
}

const templates: readonly ClaimTemplate[] = [
  { match: "serverless:handler-files-exporting-one-handler", kind: "serverless-one-handler", title: "Function per handler", subject: "source files in function directories", rest: "export exactly one request handler", exampleKind: "satisfying", nonDiscoverable: true },
  { match: "serverless:config-handlers-resolving-to-files", kind: "serverless-config-wiring", title: "Function wiring", subject: "function entries declared in deployment config", rest: "point at an existing source file", exampleKind: "satisfying", nonDiscoverable: true },
];

export const serverlessModule: MeasureModule = {
  id: "serverless",
  family: "serverless",
  languages: ["typescript", "javascript", "python", "go"],
  readPaths: /(?:^|\/)(?:serverless|template)\.ya?ml$/,
  status: "experimental",
  maxItems: 2,
  measure,
  templates,
};

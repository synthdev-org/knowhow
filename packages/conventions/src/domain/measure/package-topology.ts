// Measure module `package-topology` (catalog entries 5, 14, 18; plan-conventions-pattern-catalog.md): monorepo manifest hygiene, package entry
// barrels, and leaf packages with high fan-in. Deterministic, no model call. Decisions are agent-assessed 2026-12-19; owner may overrule.
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import type { FrameworkProbe } from "../extract-frameworks.js";
import { getOrSet, byString, item } from "./shared.js";
import type { MeasureContext, MeasureModule } from "./module.js";

const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
/** Fixed absolute thresholds, stated in the sentence (kill-switch: `kernel:*`). */
export const KERNEL_MIN_FAN_IN = 3;
export const KERNEL_MAX_FAN_OUT = 1;

const manifestOf = (view: MeasureContext["view"], root: string): Record<string, unknown> | undefined => {
  const f = view.files.find((x) => x.path === (root === "." ? "package.json" : `${root}/package.json`));
  if (f?.content === undefined || f.content.length > MAX_STRING_CHARS) return undefined;
  try {
    const v: unknown = JSON.parse(f.content);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** Packages that have a readable npm manifest and are units of this repository. */
const unitPackages = (ctx: MeasureContext) => ctx.workspacePackages.filter((p) => ctx.units.has(p.root));

function importsDeclared(ctx: MeasureContext): MeasuredItem[] {
  const byRoot = new Map(unitPackages(ctx).map((p) => [p.root, p] as const));
  const pairs = new Map<string, boolean>();
  for (const i of ctx.workspaceImports) {
    const from = byRoot.get(i.fromPackage);
    const to = byRoot.get(i.toPackage);
    if (!from || !to || !TS_JS.test(i.fromPath)) continue; // npm manifests only: other ecosystems give no item
    pairs.set(`${i.fromPackage}\0${i.toPackage}`, from.dependencies.includes(to.name));
  }
  const keys = [...pairs.keys()].sort(byString);
  const ok = keys.filter((k) => pairs.get(k));
  return keys.length === 0 ? [] : [item("monorepo:imports-declared-in-manifest", "Package import pairs declared in the importing manifest", ok.length, keys.length, ok.map((k) => k.replace("\0", " -> ")))];
}

function declaredEntry(ctx: MeasureContext): MeasuredItem[] {
  const pkgs = unitPackages(ctx);
  const declares = (m: Record<string, unknown> | undefined): boolean => {
    if (m === undefined) return false;
    if (["main", "module", "types"].some((k) => typeof m[k] === "string" && m[k] !== "")) return true;
    const e = m.exports;
    return typeof e === "string" ? e !== "" : e !== null && typeof e === "object" && Object.keys(e).length > 0;
  };
  const ok = pkgs.filter((p) => declares(manifestOf(ctx.view, p.root)));
  return pkgs.length === 0 ? [] : [item("monorepo:packages-with-declared-entry", "Workspace packages declaring a public entry", ok.length, pkgs.length, ok.map((p) => p.root))];
}

const EXT_STRIP = /\.(d\.ts|d\.mts|tsx?|mts|cts|jsx?|mjs|cjs)$/;
/** Source text with comments replaced by a space; string literals are kept whole. Linear; an unterminated string ends the scan. */
export function withoutComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && (next === "/" || next === "*")) {
      i = next === "/" ? lineEnd(text, i) : blockEnd(text, i);
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const lineEnd = (text: string, from: number): number => {
  const nl = text.indexOf("\n", from);
  return nl < 0 ? text.length : nl;
};
const blockEnd = (text: string, from: number): number => {
  const end = text.indexOf("*/", from + 2);
  return end < 0 ? text.length : end + 2;
};
/** Index just past the closing quote (or past the text when unterminated). */
const stringEnd = (text: string, from: number): number => {
  let j = from + 1;
  while (j < text.length && text.charAt(j) !== text.charAt(from)) j += text.charAt(j) === "\\" ? 2 : 1;
  return j + 1;
};

const REEXPORT = /\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^{}]*\})\s*(?:from\s*(?:"[^"\n]*"|'[^'\n]*'))?\s*;?/y;
/** True when the file's only statements are `export ... from`, `export *`, `export type {..}` (and comments); an empty file is not one. */
export function onlyReexports(content: string): boolean {
  const text = withoutComments(content);
  let pos = 0;
  let statements = 0;
  for (;;) {
    REEXPORT.lastIndex = pos; // a failed sticky exec resets lastIndex, so the position is kept here
    const m = REEXPORT.exec(text);
    if (!m || m[0].length === 0) break;
    statements++;
    pos += m[0].length;
  }
  return statements > 0 && text.slice(pos).trim() === "";
}

function barrels(ctx: MeasureContext): MeasuredItem[] {
  const stems = new Set(unitPackages(ctx).flatMap((p) => p.entryStems));
  const entries: RepoFile[] = ctx.view.parsedSources.filter((f) => !f.path.endsWith(".d.ts") && stems.has(f.path.replace(EXT_STRIP, "")) && f.content !== undefined && f.content.length <= MAX_STRING_CHARS);
  const ok = entries.filter((f) => onlyReexports((f.content ?? "")));
  return entries.length === 0 ? [] : [item("barrel:entry-files-with-only-reexports", "Package entry files with only re-exports", ok.length, entries.length, ok.map((f) => f.path))];
}

function leafKernels(ctx: MeasureContext): MeasuredItem[] {
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  for (const e of ctx.packageEdges) {
    if (e.from === e.to) continue;
    getOrSet(fanOut, e.from, () => new Set()).add(e.to);
    getOrSet(fanIn, e.to, () => new Set()).add(e.from);
  }
  const hits = [...ctx.units].sort(byString).filter((u) => (fanIn.get(u)?.size ?? 0) >= KERNEL_MIN_FAN_IN && (fanOut.get(u)?.size ?? 0) <= KERNEL_MAX_FAN_OUT);
  return ctx.units.size === 0 ? [] : [item("kernel:leaf-packages-with-high-fan-in", "Leaf packages imported by many packages", hits.length, ctx.units.size, hits.map((u) => `${u} (fan-in ${fanIn.get(u)?.size ?? 0}, fan-out ${fanOut.get(u)?.size ?? 0})`))];
}

/** Presence of a workspace tool, proof path only (never content in the detail). */
const workspaceProbe: FrameworkProbe = ({ base, content, file, add }) => {
  const byName: Record<string, string> = { "pnpm-workspace.yaml": "pnpm-workspace", "go.work": "go-work", "lerna.json": "lerna", "nx.json": "nx", "turbo.json": "turbo" };
  const name = byName[base];
  if (name) add("workspace", name, file.path);
  else if (base === "package.json" && content !== undefined && /"workspaces"\s*:\s*[[{]/.test(content)) add("workspace", "npm-workspaces", file.path);
  else if (base === "Cargo.toml" && content !== undefined && /^\s*\[workspace\]/m.test(content)) add("workspace", "cargo-workspace", file.path);
};

export const packageTopologyModule: MeasureModule = {
  id: "package-topology",
  family: "monorepo",
  languages: ["typescript", "javascript"],
  status: "experimental",
  maxItems: 4,
  readPaths: /(^|\/)Cargo\.toml$/,
  measure: (ctx) => [...importsDeclared(ctx), ...declaredEntry(ctx), ...barrels(ctx), ...leafKernels(ctx)],
  frameworkProbes: [workspaceProbe],
  templates: [
    { match: "monorepo:imports-declared-in-manifest", kind: "monorepo-declared-deps", title: "Declared package dependencies", subject: "package-to-package import pairs", rest: "are declared as a dependency in the importing package's manifest", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
    { match: "monorepo:packages-with-declared-entry", kind: "monorepo-declared-entry", title: "Declared package entries", subject: "workspace packages", rest: "declare a public entry in their manifest (main, module, types or exports)", exampleKind: "satisfying", nonDiscoverable: false, // read only from package.json fields, which are tree files (FLAG-7)
      packageScoped: true },
    { match: "barrel:entry-files-with-only-reexports", kind: "package-barrel", title: "Package entry barrels", subject: "package entry files", rest: "contain only re-export statements", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
    { match: "kernel:leaf-packages-with-high-fan-in", kind: "shared-leaf-packages", title: "Shared leaf packages", subject: "packages", rest: `are imported by at least ${KERNEL_MIN_FAN_IN} other packages while importing at most ${KERNEL_MAX_FAN_OUT} package themselves`, exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true, presenceFloor: 1 },
  ],
};

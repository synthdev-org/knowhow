// The facts a hypothesis is measured over (Propose-and-Measure). Built from the same `RepoFile`s the deterministic
// extractors read, reduced to IDENTIFIER-LEVEL facts per file: which role (directory below `src/`) and package it
// is in, what kind of module it imports (a third-party name, a workspace package, a role of its own package), the
// provenance of each base type it extends or implements, the kinds of symbol it declares and exports, its name suffix
// and sibling-file suffixes, and which roles import it. No source line is kept: this is what may be shown to a
// model (as aggregates) and what the evaluator counts. Pure and order-independent.
//
// shortcut: only TypeScript and JavaScript files are read (other languages resolve imports differently and would be
// measured wrongly); "imported by" follows relative imports only (a workspace-name import reaches a package entry,
// not a file). Upgrade per language when the spike shows it matters.
import { builtinModules } from "node:module";

import { MAX_STRING_CHARS } from "./caps.js";
import type { RepoFile } from "./dtos.js";
import { classHierarchy } from "./group-structural-idioms.js";
import type { Provenance, SymbolKindName } from "./hypothesis.js";
import { isTestPath, layerOf } from "./layering.js";
import { normalize, resolveSpecifier, specifierContext, unitOf, type WorkspacePackage } from "./workspace-packages.js";

export type ImportTarget =
  | { kind: "external"; name: string }
  | { kind: "builtin" }
  | { kind: "package"; unit: string }
  | { kind: "local"; role: string | null }
  | { kind: "unresolved" };

export interface CorpusClass {
  name: string;
  bases: { type: "extends" | "implements"; provenance: Provenance | null }[];
}

export interface CorpusFile {
  path: string;
  /** Package unit root. */
  unit: string;
  role: string;
  /** True for a non-test, non-generated source file: only these are measured as units. */
  counts: boolean;
  /** Last word of the file name (`pg-order-store.ts` -> `store`), or null. */
  suffix: string | null;
  imports: ImportTarget[];
  classes: CorpusClass[];
  interfaces: string[];
  declared: SymbolKindName[];
  exports: SymbolKindName[];
  /** Suffixes of the other files in the same directory that share this file's first name segment (`test`, `sql`, `d`). */
  siblings: string[];
  importedBy: { unit: string; role: string }[];
}

export interface HypothesisCorpus {
  files: CorpusFile[];
  /** Unit root -> display name (the manifest `name`, else the root). */
  packageNames: Record<string, string>;
}

const SOURCE = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/;
const GENERATED = /(^|\/)(dist|build|out|node_modules|coverage|\.next|generated)\/|\.d\.ts$|\.min\.js$/;
const PLAIN_EXT = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"]);
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));
const REEXPORT_FROM = /^\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*["']([^"'\n]+)["']/gm;
const EXPORT_LIST = /^[ \t]*export\s+(?:type\s+)?(?:\*|\{)/gm;
const EXPORT_DECL = /^[ \t]*export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|function|const|let|var|enum|type(?!\s*[{*]))\b/gm;

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const stripJs = (p: string): string => p.replace(/\.(m|c)?jsx?$/, "");

export function externalName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

export function nameSuffix(path: string): string | null {
  const base = (path.split("/").pop() ?? path).replace(/\.[^.]+$/, "");
  const tokens = base.split(/[-._]|(?<=[a-z0-9])(?=[A-Z])/).filter((t) => t !== "");
  const last = tokens.length >= 2 ? tokens[tokens.length - 1]!.toLowerCase() : "";
  return /^[a-z]{2,20}$/.test(last) ? last : null;
}

function exportKinds(content: string | undefined): SymbolKindName[] {
  if (content === undefined || content.length > MAX_STRING_CHARS) return [];
  const out = new Set<SymbolKindName>();
  if (new RegExp(EXPORT_LIST.source, "m").test(content)) out.add("reexport");
  for (const m of content.matchAll(EXPORT_DECL)) {
    const k = m[1]!;
    out.add(k === "class" || k === "interface" || k === "function" || k === "type" ? k : "value");
  }
  return [...out].sort(byString);
}

function siblingIndex(paths: readonly string[]): Map<string, string[]> {
  const byGroup = new Map<string, { path: string; rest: string | null }[]>();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const base = path.slice(slash + 1);
    const dot = base.indexOf(".");
    if (dot <= 0) continue;
    let rest: string | null = base.slice(dot + 1);
    const lastDot = rest.lastIndexOf(".");
    if (PLAIN_EXT.has(rest)) rest = null; // the file itself (`foo.ts`): a member of the group, never a sibling suffix
    else if (lastDot > 0 && PLAIN_EXT.has(rest.slice(lastDot + 1))) rest = rest.slice(0, lastDot);
    const key = `${path.slice(0, slash + 1)}${base.slice(0, dot)}`;
    (byGroup.get(key) ?? byGroup.set(key, []).get(key)!).push({ path, rest });
  }
  const out = new Map<string, string[]>();
  for (const [, group] of byGroup) for (const g of group) out.set(g.path, group.flatMap((o) => (o.path !== g.path && o.rest !== null ? [o.rest] : [])));
  return out;
}

export function buildHypothesisCorpus(files: readonly RepoFile[], roots: ReadonlySet<string>, packages: readonly WorkspacePackage[]): HypothesisCorpus {
  const ctx = specifierContext(files, roots, packages);
  const sources = [...files].filter((f) => SOURCE.test(f.path) && (f.language === "typescript" || f.language === "javascript") && unitOf(f.path, roots) !== null).sort((a, b) => byString(a.path, b.path));
  const pathByStem = new Map<string, string>();
  for (const f of sources) pathByStem.set(stripJs(f.path.replace(/\.(tsx?|jsx?|mjs|cjs|mts|cts)$/, "")), f.path);
  const siblings = siblingIndex(sources.map((f) => f.path));
  const packageNames: Record<string, string> = {};
  for (const p of packages) packageNames[p.root] = p.name;

  const resolvePath = (target: string): string | undefined => pathByStem.get(target) ?? pathByStem.get(`${target}/index`);
  const importers = new Map<string, { unit: string; role: string }[]>();

  const out: CorpusFile[] = sources.map((f) => {
    const unit = unitOf(f.path, roots)!;
    const role = layerOf(f.path, unit);
    const counts = !isTestPath(f.path) && !GENERATED.test(f.path);
    const dir = f.path.split("/").slice(0, -1).join("/");
    const specs = new Set((f.analysis?.imports ?? []).map((i) => i.fromModule));
    if (f.content !== undefined && f.content.length <= MAX_STRING_CHARS) for (const m of f.content.matchAll(REEXPORT_FROM)) specs.add(m[1]!);

    const imports: ImportTarget[] = [];
    for (const raw of [...specs].sort(byString)) {
      const spec = raw.startsWith(".") ? stripJs(raw) : raw;
      const r = resolveSpecifier(f.path, spec, ctx);
      let targetPath: string | undefined;
      if (spec.startsWith(".")) {
        const t = normalize(dir === "" ? spec : `${dir}/${spec}`);
        targetPath = t === null ? undefined : resolvePath(t);
      }
      if (targetPath !== undefined && counts) (importers.get(targetPath) ?? importers.set(targetPath, []).get(targetPath)!).push({ unit, role });
      if (r) {
        if (r.toUnit !== unit) imports.push({ kind: "package", unit: r.toUnit });
        else imports.push({ kind: "local", role: targetPath !== undefined ? layerOf(targetPath, unit) : null });
      } else if (spec.startsWith(".")) imports.push({ kind: "unresolved" });
      else if (spec.startsWith("node:") || BUILTINS.has(spec.split("/")[0]!)) imports.push({ kind: "builtin" });
      else imports.push({ kind: "external", name: externalName(spec) });
    }

    const provenanceOf = (name: string): Provenance | null => {
      const head = name.split(".")[0]!;
      const imp = f.analysis?.imports.find((i) => i.importedName === head);
      if (imp) {
        const spec = imp.fromModule.startsWith(".") ? stripJs(imp.fromModule) : imp.fromModule;
        const r = resolveSpecifier(f.path, spec, ctx);
        if (r) return r.toUnit === unit ? "same-package" : "other-package";
        return spec.startsWith(".") ? null : "external";
      }
      return f.analysis?.units.some((u) => u.symbol?.name === head) ? "same-package" : null;
    };

    const classes: CorpusClass[] = [];
    const interfaces: string[] = [];
    const declared = new Set<SymbolKindName>();
    for (const u of f.analysis?.units ?? []) {
      const s = u.symbol;
      if (!s) continue;
      if (s.kind === "class") {
        classes.push({ name: s.name, bases: classHierarchy(f.path, u.content).filter((h) => h.type !== "methods").map((h) => ({ type: h.type as "extends" | "implements", provenance: provenanceOf(h.value) })) });
        declared.add("class");
      } else if (s.kind === "interface") {
        interfaces.push(s.name);
        declared.add("interface");
      } else if (s.kind === "type" || s.kind === "function") declared.add(s.kind);
    }
    const exports = exportKinds(f.content);
    for (const k of exports) if (k === "value" || k === "reexport") declared.add(k);

    return { path: f.path, unit, role, counts, suffix: counts ? nameSuffix(f.path) : null, imports, classes, interfaces, declared: [...declared].sort(byString), exports, siblings: [...new Set(siblings.get(f.path) ?? [])].sort(byString), importedBy: [] };
  });
  const byPath = new Map(out.map((f) => [f.path, f] as const));
  for (const [target, list] of importers) byPath.get(target)!.importedBy = list.filter((i, n) => list.findIndex((j) => j.unit === i.unit && j.role === i.role) === n).sort((a, b) => byString(a.unit, b.unit) || byString(a.role, b.role));
  return { files: out, packageNames };
}

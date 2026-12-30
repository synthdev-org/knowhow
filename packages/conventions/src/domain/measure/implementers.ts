// Entries 20, 21, 22, 16 (DI part), 9 (inputs), 8: what implements repo-declared interfaces and how classes are wired, from class headers
// and constructor text (TypeScript only: Go interfaces are structural and Kotlin does not parse, Phase 0 V4, so those give no item).
// Test-support paths (`test-support.ts`, `fake-*`, `testing/`) are excluded everywhere except the one class-name-only read for
// repository test doubles. Every decision: agent-assessed 2026-12-19; owner may overrule.
// Kill switches: `strategy:*`, `repository:*`, `decorator:*`, `inherit:*`, `di:*`, `plugin:*` in CONVENTIONS_DISABLED_ITEMS.
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { classHierarchy } from "../group-structural-idioms.js";
import { resolveSpecifier } from "../workspace-packages.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { byString, declarations, declaringPackage, getOrSet, isTestSupportPath, item, key, stripComments, type ClassDecl } from "./shared.js";

const TS_FILE = /\.(tsx?|mts|cts)$/;
const CONSTRUCTOR_OPEN = /(?:^|[\s;{}])constructor\s*\(/g;
const MAX_CONSTRUCTOR_CHARS = 2_000;
const REPOSITORY_NAME = /(?:Repository|Repo|Store|Dao|Gateway)$/;
const TEST_DOUBLE_NAME = /^(?:InMemory|Fake|Stub|Mock|Fixture)/;
const WRAPPER_NAME = /Decorator|Wrapper|Proxy|Instrumented|Logging|Caching|Retrying|Tracing|Metered|Cached/;
const MIN_PLUGIN_PACKAGES = 3;
const MIN_SIBLING_PACKAGES = 3;

// ---- constructor parsing ---------------------------------------------------------------------------------

/** Index of the `)` closing the parenthesis opened just before `open`, or -1 when unbalanced or over the cap. */
function closingParen(text: string, open: number): number {
  let depth = 1;
  for (let i = open; i < text.length && i - open <= MAX_CONSTRUCTOR_CHARS; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The text between the parentheses of the class's constructor IMPLEMENTATION (the one followed by a body), or null (none, unbalanced, over the cap). */
export function constructorParams(classContent: string): string | null {
  const text = stripComments(classContent);
  for (const m of text.matchAll(CONSTRUCTOR_OPEN)) {
    const open = m.index + m[0].length;
    const close = closingParen(text, open);
    if (close < 0) return null; // unbalanced or too long: never guessed
    if (/^\s*\{/.test(text.slice(close + 1, close + 40))) return text.slice(open, close); // an overload signature ends in `;`
  }
  return null;
}

/** +1 for an opening bracket, -1 for a closing one, else 0; with `arrowAware`, the `>` of `=>` is not a closing bracket. */
function bracketDelta(s: string, i: number, arrowAware: boolean): number {
  const c = s.charAt(i);
  if ("([{<".includes(c)) return 1;
  if (")]}".includes(c) || (c === ">" && !(arrowAware && s.charAt(i - 1) === "="))) return -1;
  return 0;
}

/** Split on commas outside any bracket pair; `=>` is not a closing angle bracket. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const delta = bracketDelta(s, i, true);
    if (delta !== 0) depth = Math.max(0, depth + delta);
    else if (s.charAt(i) === "," && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((p) => p.trim()).filter(Boolean);
}

/** Index just past a leading `@Decorator(...)` in `s`. */
function decoratorEnd(s: string): number {
  let i = 1;
  while (i < s.length && /[\w.$]/.test(s.charAt(i))) i++;
  if (s.charAt(i) !== "(") return i;
  let depth = 0;
  for (; i < s.length; i++) {
    if (s.charAt(i) === "(") depth++;
    else if (s.charAt(i) === ")" && --depth === 0) return i + 1;
  }
  return i;
}

function stripParamDecorators(p: string): string {
  let s = p.trim();
  while (s.startsWith("@")) s = s.slice(decoratorEnd(s)).trim();
  return s;
}

/** Index of the first top-level `:` (the type annotation), or -1. */
function typeColon(s: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const delta = bracketDelta(s, i, false);
    if (delta !== 0) depth = Math.max(0, depth + delta);
    else if (s.charAt(i) === ":" && depth === 0) return i;
  }
  return -1;
}

/** The declared type text after `colon`, up to a top-level default `=`. */
function typeText(s: string, colon: number): string {
  let type = "";
  let depth = 0;
  for (let i = colon + 1; i < s.length; i++) {
    const delta = bracketDelta(s, i, true);
    if (delta !== 0) depth = Math.max(0, depth + delta);
    else if (s.charAt(i) === "=" && depth === 0 && s.charAt(i + 1) !== ">") break;
    type += s.charAt(i);
  }
  return type;
}

/** The leading identifier of a parameter's declared type (`Repo`, `Repo<T>`, `Repo | undefined`), or null when untyped or not a plain named type (arrays, unions of two types, literals). */
export function paramTypeName(param: string): string | null {
  const s = stripParamDecorators(param).replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, "");
  const colon = typeColon(s);
  if (colon < 0) return null;
  const bare = typeText(s, colon).trim().replace(/\s*\|\s*(?:undefined|null)\b/g, "").replace(/^\s*(?:undefined|null)\s*\|\s*/, "").trim();
  return /^([A-Za-z_$][\w$]*)(?:<[\s\S]*>)?$/.exec(bare)?.[1] ?? null;
}

// ---- model -------------------------------------------------------------------------------------------------

interface ClassInfo extends ClassDecl {
  file: RepoFile;
  extendsName: string | null;
  /** Parameters of the constructor implementation; null when there is none or it could not be read. */
  params: string[] | null;
}

interface Model {
  ctx: MeasureContext;
  infos: ClassInfo[];
  specCtx: ReturnType<typeof declarations>["ctx"];
  ifaceDeclaring: ReturnType<typeof declarations>["ifaceDeclaring"];
  ifaceRoles: Map<string, Set<string>>;
  implementersOf: Map<string, ClassInfo[]>;
  implemented: string[];
}

const display = (k: string): string => k.split("\0")[1] ?? k;
const where = (c: ClassInfo): string => `${c.path}#${c.name}`;

function buildInfos(considered: RepoFile[], classes: ClassDecl[]): ClassInfo[] {
  const byPath = new Map(considered.map((f) => [f.path, f] as const));
  const contentOf = new Map<string, string>();
  for (const f of considered) for (const u of f.analysis?.units ?? []) if (u.symbol?.kind === "class" && TS_FILE.test(f.path) && !contentOf.has(`${f.path}\0${u.symbol.name}`)) contentOf.set(`${f.path}\0${u.symbol.name}`, u.content);
  return classes.flatMap((c) => {
    const file = byPath.get(c.path);
    if (file === undefined) return [];
    const content = contentOf.get(`${c.path}\0${c.name}`) ?? "";
    const raw = constructorParams(content);
    return [{
      ...c,
      file,
      extendsName: classHierarchy(c.path, content).find((h) => h.type === "extends")?.value ?? null,
      params: raw === null ? null : splitTopLevel(raw),
    }];
  });
}

function strategyItems(m: Model): MeasuredItem[] {
  const { implemented, implementersOf } = m;
  if (implemented.length === 0) return [];
  const distinct = (k: string): number => new Set((implementersOf.get(k) ?? []).map(where)).size;
  const multi = implemented.filter((k) => distinct(k) >= 2);
  const three = implemented.filter((k) => distinct(k) >= 3);
  const ex = (ks: string[]): string[] => ks.map((k) => `${display(k)} (${distinct(k)} classes)`);
  return [
    item("strategy:interfaces-with-multiple-implementers", "repo-declared interfaces with two or more implementing classes", multi.length, implemented.length, ex(multi)),
    item("strategy:interfaces-with-three-or-more-implementers", "repo-declared interfaces with three or more implementing classes", three.length, implemented.length, ex(three)),
  ];
}

/** Interface keys a test-support file's double classes implement. */
function doubledInFile(m: Model, f: RepoFile, pkg: string): string[] {
  const out: string[] = [];
  for (const u of f.analysis?.units ?? []) {
    if (u.symbol?.kind !== "class" || !TEST_DOUBLE_NAME.test(u.symbol.name)) continue;
    for (const h of classHierarchy(f.path, u.content)) {
      const owner = h.type === "implements" ? declaringPackage(f, pkg, h.value, m.ifaceDeclaring, m.specCtx) : null;
      if (owner !== null) out.push(key(owner, h.value));
    }
  }
  return out;
}

/** The one allowed read of test-path classes: names and `implements` headers only, never content. */
function testDoubledKeys(m: Model): Set<string> {
  const doubled = new Set<string>();
  for (const f of m.ctx.view.files) {
    if (!TS_FILE.test(f.path) || !isTestSupportPath(f.path) || f.analysis === undefined) continue;
    const pkg = m.ctx.view.unitOf(f.path);
    if (pkg !== null) for (const k of doubledInFile(m, f, pkg)) doubled.add(k);
  }
  return doubled;
}

function repositoryItems(m: Model): MeasuredItem[] {
  const named = [...m.ifaceRoles.keys()].filter((k) => REPOSITORY_NAME.test(display(k))).sort(byString);
  if (named.length === 0) return [];
  const adapter = named.filter((k) => (m.implementersOf.get(k) ?? []).some((c) => !m.ifaceRoles.get(k)?.has(c.role)));
  // Non-test-path in-memory classes (`InMemory*` outside test paths) are implementers too and count as doubles of a kind the sentence does not claim: only test-support paths do.
  const doubled = testDoubledKeys(m);
  const withDouble = named.filter((k) => doubled.has(k));
  return [
    item("repository:named-interfaces-with-adapter-implementer", "repo-declared interfaces named like a repository with an implementing class in a different directory role", adapter.length, named.length, adapter.map(display)),
    item("repository:named-interfaces-with-test-double", "repo-declared interfaces named like a repository with an in-memory or fake implementing class in test code", withDouble.length, named.length, withDouble.map(display)),
  ];
}

function decoratorItems(m: Model): MeasuredItem[] {
  const implementing = m.infos.filter((c) => c.implementsKeys.some((k) => m.ifaceRoles.has(k)));
  if (implementing.length === 0) return [];
  const wrapping = implementing.filter((c) => (c.params ?? []).some((p) => {
    const name = paramTypeName(p);
    if (name === null) return false;
    const owner = declaringPackage(c.file, c.pkg, name, m.ifaceDeclaring, m.specCtx);
    return owner !== null && c.implementsKeys.includes(key(owner, name));
  }));
  const out = [item("decorator:implementers-taking-own-interface", "classes implementing a repo-declared interface that take an instance of an interface they implement as a constructor parameter", wrapping.length, implementing.length, wrapping.map((c) => `${c.name} implements ${c.implementsNames.join(", ")}`))];
  if (wrapping.length > 0) {
    const named2 = wrapping.filter((c) => WRAPPER_NAME.test(c.name));
    out.push(item("decorator:wrapping-classes-with-wrapper-name", "wrapping classes with a wrapper-style name", named2.length, wrapping.length, named2.map((c) => c.name)));
  }
  return out;
}

function inheritItems(m: Model): MeasuredItem[] {
  const { infos } = m;
  if (infos.length === 0) return [];
  const classPkgs = new Map<string, Set<string>>();
  for (const c of infos) getOrSet(classPkgs, c.name, () => new Set<string>()).add(c.pkg);
  const crossBase = (c: ClassInfo): boolean => {
    const base = c.extendsName;
    if (base === null || base.includes(".")) return false;
    const declaring = classPkgs.get(base);
    if (!declaring) return false;
    const imp = c.file.analysis?.imports.find((i) => i.importedName === base);
    if (!imp) return false; // own-package or unresolved base: not cross-package
    const r = resolveSpecifier(c.path, imp.fromModule, m.specCtx);
    return r !== null && r.toUnit !== c.pkg && declaring.has(r.toUnit);
  };
  const cross = infos.filter(crossBase);
  return [item("inherit:classes-extending-base-from-other-package", "classes extending a base class declared in another package", cross.length, infos.length, cross.map((c) => `${c.name} extends ${c.extendsName}`))];
}

function diItems(m: Model): MeasuredItem[] {
  const withParams = m.infos.filter((c) => c.params !== null && c.params.length > 0);
  if (withParams.length === 0) return [];
  const injected = withParams.filter((c) => (c.params ?? []).some((p) => {
    const name = paramTypeName(p);
    return name !== null && declaringPackage(c.file, c.pkg, name, m.ifaceDeclaring, m.specCtx) !== null;
  }));
  return [item("di:classes-with-interface-typed-constructor-param", "classes with a constructor parameter that take a repo-declared interface", injected.length, withParams.length, injected.map(where))];
}

function parentDirItem(m: Model, spi: string[]): MeasuredItem {
  const implementing2 = new Set<string>();
  for (const k of spi) for (const c of m.implementersOf.get(k) ?? []) if (c.pkg !== k.split("\0")[0]) implementing2.add(c.pkg);
  const parent = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const siblings = new Map<string, number>();
  for (const u of m.ctx.units) siblings.set(parent(u), (siblings.get(parent(u)) ?? 0) + 1);
  const grouped = [...implementing2].filter((p) => (siblings.get(parent(p)) ?? 1) - 1 >= MIN_SIBLING_PACKAGES).sort(byString);
  return item("plugin:implementing-packages-sharing-parent-dir", "packages implementing a repo-declared interface that three or more packages implement, that sit in a directory with at least 3 sibling packages", grouped.length, implementing2.size, grouped);
}

function pluginItems(m: Model): MeasuredItem[] {
  const { implemented, implementersOf } = m;
  const out: MeasuredItem[] = [];
  const spi = implemented.filter((k) => new Set((implementersOf.get(k) ?? []).map((c) => c.pkg).filter((p) => p !== k.split("\0")[0])).size >= MIN_PLUGIN_PACKAGES);
  if (implemented.length > 0) {
    out.push(item("plugin:interfaces-implemented-in-three-or-more-packages", "implemented repo-declared interfaces implemented by classes in three or more other packages", spi.length, implemented.length, spi.map(display)));
  }
  if (spi.length > 0) out.push(parentDirItem(m, spi));
  return out;
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const considered = ctx.view.files.filter((f) => (TS_FILE.test(f.path) && !isTestSupportPath(f.path)) || /(^|\/)tsconfig[^/]*\.json$/.test(f.path));
  const { interfaces, classes, ctx: specCtx, ifaceDeclaring } = declarations(considered, ctx.units, ctx.workspacePackages);
  if (interfaces.length === 0 && classes.length === 0) return [];
  const infos = buildInfos(considered, classes);
  const ifaceRoles = new Map<string, Set<string>>();
  for (const i of interfaces) getOrSet(ifaceRoles, key(i.pkg, i.name), () => new Set<string>()).add(i.role);
  const implementersOf = new Map<string, ClassInfo[]>();
  for (const c of infos) for (const k of new Set(c.implementsKeys)) if (ifaceRoles.has(k)) getOrSet(implementersOf, k, (): ClassInfo[] => []).push(c);
  const implemented = [...implementersOf.keys()].sort(byString);
  const m: Model = { ctx, infos, specCtx, ifaceDeclaring, ifaceRoles, implementersOf, implemented };
  return [...strategyItems(m), ...repositoryItems(m), ...decoratorItems(m), ...inheritItems(m), ...diItems(m), ...pluginItems(m)];
}

const t = (match: string, kind: string, title: string, subject: string, rest: string, nonDiscoverable = true, extra: Partial<ClaimTemplate> = {}): ClaimTemplate => ({
  match, kind, title, subject, rest, exampleKind: "satisfying", nonDiscoverable, ...extra,
});

const templates: readonly ClaimTemplate[] = [
  t("strategy:interfaces-with-multiple-implementers", "strategy-multiple", "Interfaces with several implementations", "repo-declared interfaces that have an implementing class", "have two or more implementing classes"),
  t("strategy:interfaces-with-three-or-more-implementers", "strategy-three", "Interfaces with several implementations", "repo-declared interfaces that have an implementing class", "have three or more implementing classes"),
  t("repository:named-interfaces-with-adapter-implementer", "repository-adapter", "Repository-style interfaces", "repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway", "have an implementing class in a different directory role than their declaration"),
  t("repository:named-interfaces-with-test-double", "repository-double", "Repository-style interfaces", "repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway", "have an in-memory or fake implementing class in test-support code"),
  t("decorator:implementers-taking-own-interface", "decorator-wrap", "Wrapper classes", "classes implementing a repo-declared interface", "take an instance of an interface they implement as a constructor parameter", true, { presenceFloor: 3 }),
  t("decorator:wrapping-classes-with-wrapper-name", "decorator-name", "Wrapper classes", "wrapping classes", "have a name containing Decorator, Wrapper, Proxy, Instrumented, Logging, Caching, Retrying, Tracing, Metered or Cached"),
  t("inherit:classes-extending-base-from-other-package", "inherit-cross-package", "Cross-package inheritance", "classes", "extend a base class declared in another package", true, { packageScoped: true }),
  t("di:classes-with-interface-typed-constructor-param", "di-interface-param", "Constructor injection of interfaces", "classes with a constructor parameter", "take at least one repo-declared interface as a constructor parameter"),
  t("plugin:interfaces-implemented-in-three-or-more-packages", "plugin-spi", "Shared extension interfaces", "implemented repo-declared interfaces", "are implemented by classes in three or more other packages", true, { presenceFloor: 1 }),
  t("plugin:implementing-packages-sharing-parent-dir", "plugin-parent-dir", "Shared extension interfaces", "packages that implement a repo-declared interface that three or more packages implement", "sit in a directory with at least 3 sibling packages", false, { packageScoped: true }),
];

export const implementersModule: MeasureModule = {
  id: "implementers",
  family: "strategy",
  languages: ["typescript"],
  status: "experimental",
  maxItems: 12,
  measure,
  templates,
};

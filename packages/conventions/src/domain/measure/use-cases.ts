// Entry 23: use-case / interactor classes (plan-conventions-pattern-catalog.md). TS/JS only (Go and Kotlin classes give no item, Phase 0 V4).
// Decisions below are "agent-assessed 2026-12-19; owner may overrule". Kill switch: `usecase:*` (or one exact item id) in CONVENTIONS_DISABLED_ITEMS.
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { isSensitivePath } from "../sensitive-names.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { isTestSupportPath, item } from "./shared.js";

const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const APP_ROLES: ReadonlySet<string> = new Set(["app", "application", "usecases", "use-cases", "interactors", "services"]);
const ENTRY_NAMES: ReadonlySet<string> = new Set(["execute", "handle", "run", "invoke", "call", "perform"]);
// agent-assessed 2026-12-19; owner may overrule: the plan sets M >= 3 for the first item; the other two follow it so no item is "1 of 1".
const MIN_M = 3;
// shortcut: leading decorators are skipped by a flat `@name(...)` pattern (no nested parentheses); a method with a nested-paren decorator reads as non-public-looking text only if it starts `private`, so the worst case is one counted method.
const DECORATORS = /^(?:\s*@[\w.$]+(?:\([^()]*\))?)+\s*/;
const NON_PUBLIC = /^(?:private|protected|#)/;

const eligible = (f: RepoFile): boolean => TS_JS.test(f.path) && !isSensitivePath(f.path) && !isTestSupportPath(f.path);

interface ClassFact {
  name: string;
  path: string;
  publicMethods: string[];
}

/** Top-level classes of one parsed file with their public methods (a method unit is owned by the class whose qualifiedName prefixes its own). */
function classesOf(file: RepoFile): ClassFact[] {
  const units = file.analysis?.units ?? [];
  const classes = units.flatMap((u) => (u.symbol?.kind === "class" && !u.symbol.qualifiedName.slice(u.symbol.qualifiedName.indexOf("#") + 1).includes(".") ? [{ u, qn: u.symbol.qualifiedName, name: u.symbol.name }] : []));
  return classes.map(({ qn, name }) => {
    const publicMethods = units.flatMap((m) => {
      const s = m.symbol;
      if (s?.kind !== "method" || s.qualifiedName !== `${qn}.${s.name}` || s.name === "constructor" || s.name.startsWith("_")) return [];
      return NON_PUBLIC.test(m.content.replace(DECORATORS, "")) ? [] : [s.name];
    });
    return { name, path: file.path, publicMethods: [...new Set(publicMethods)] };
  });
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const { view } = ctx;
  const classes: ClassFact[] = [];
  const perFile: { path: string; classes: number }[] = [];
  for (const f of view.parsedSources) {
    const role = view.roleOf(f.path);
    if (role === null || !APP_ROLES.has(role) || !eligible(f)) continue;
    const cs = classesOf(f);
    if (cs.length > 0) perFile.push({ path: f.path, classes: cs.length });
    classes.push(...cs);
  }
  const out: MeasuredItem[] = [];
  const single = classes.filter((c) => c.publicMethods.length === 1);
  if (classes.length >= MIN_M) out.push(item("usecase:app-classes-with-single-public-method", "classes in application-layer directories exposing exactly one public method", single.length, classes.length, single.map((c) => c.path)));
  if (single.length >= MIN_M) {
    const named = single.filter((c) => ENTRY_NAMES.has(c.publicMethods[0]!));
    out.push(item("usecase:single-method-classes-with-entry-name", "single-public-method classes whose method is named execute, handle, run, invoke, call or perform", named.length, single.length, named.map((c) => c.path)));
  }
  if (perFile.length >= MIN_M) {
    const one = perFile.filter((f) => f.classes === 1);
    out.push(item("usecase:app-files-with-single-class", "files in application-layer directories declaring exactly one class", one.length, perFile.length, one.map((f) => f.path)));
  }
  return out;
}

const templates: ClaimTemplate[] = [
  {
    match: "usecase:app-classes-with-single-public-method",
    kind: "usecase-single-method",
    title: "Use-case classes",
    subject: "classes in application-layer directories (app, application, usecases, use-cases, interactors, services)",
    rest: "expose exactly one public method",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "usecase:single-method-classes-with-entry-name",
    kind: "usecase-entry-name",
    title: "Use-case entry method",
    subject: "single-public-method classes in application-layer directories",
    rest: "name that method execute, handle, run, invoke, call or perform",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
  {
    match: "usecase:app-files-with-single-class",
    kind: "usecase-single-class-file",
    title: "Use-case filing",
    subject: "files in application-layer directories that declare a class",
    rest: "declare exactly one class",
    exampleKind: "satisfying",
    nonDiscoverable: true,
  },
];

export const useCasesModule: MeasureModule = { id: "use-cases", family: "usecase", languages: ["typescript", "javascript"], status: "experimental", maxItems: 3, templates, measure };

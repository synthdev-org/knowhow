// R3: group symbols by structural shape (same implemented interface or base type, or same method-name
// set) within the same directory role, and report groups of at least 3 as candidate idioms.
// Pure and order-independent.
//
// shortcut: `CodeFileAnalysis` carries no type hierarchy, so `implements`/`extends` are read from the
// declaration header text of each class unit (TS/JS/Java/Kotlin/PHP `implements`/`extends`, Python
// `class X(Base)`), and "exported" is not checked (every method counts). Upgrade by having the parser
// emit the hierarchy if the spike shows header parsing misses real idioms.
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { CandidateIdiom, IdiomMember, IdiomShapeType } from "./dtos.js";
import { isTestPath, layerOf, packageOf } from "./layering.js";

export const MIN_IDIOM_MEMBERS = 3;
const MAX_EXEMPLARS = 3;
const HEADER_CHARS = 400;

export interface AnalyzedFile {
  path: string;
  analysis: CodeFileAnalysis;
}

const IDENT = "[A-Za-z_][A-Za-z0-9_.]{0,100}";
const IMPLEMENTS = new RegExp(`\\bimplements\\s+(${IDENT}(?:\\s*,\\s*${IDENT}){0,9})`);
const EXTENDS = new RegExp(`\\bextends\\s+(${IDENT})`);
const PY_BASES = new RegExp(`^\\s*class\\s+${IDENT}\\s*\\(([^)]{0,300})\\)`);

function headerOf(content: string): string {
  const brace = content.indexOf("{");
  return content.slice(0, brace === -1 ? HEADER_CHARS : Math.min(brace, HEADER_CHARS));
}

/** Implemented interfaces and base type read from a class unit's header (shared with the interface-placement extractor). */
export function classHierarchy(path: string, content: string): { type: IdiomShapeType; value: string }[] {
  const header = headerOf(content);
  const out: { type: IdiomShapeType; value: string }[] = [];
  if (path.endsWith(".py")) {
    const bases = PY_BASES.exec(content)?.[1];
    for (const base of (bases ?? "").split(",").map((b) => b.trim()).filter((b) => /^[A-Za-z_][\w.]*$/.test(b) && b !== "object")) {
      out.push({ type: "extends", value: base });
    }
    return out;
  }
  const impl = IMPLEMENTS.exec(header)?.[1];
  for (const name of (impl ?? "").split(",").map((n) => n.trim()).filter(Boolean)) out.push({ type: "implements", value: name });
  const ext = EXTENDS.exec(header)?.[1];
  if (ext) out.push({ type: "extends", value: ext });
  return out;
}

/** `roots` are the container's package roots (`packageRootsFrom` over ALL its paths, not just the parsed ones). */
export function groupStructuralIdioms(files: readonly AnalyzedFile[], roots: ReadonlySet<string>): CandidateIdiom[] {
  const groups = new Map<string, { role: string; shapeType: IdiomShapeType; shape: string; members: IdiomMember[] }>();
  const add = (role: string, shapeType: IdiomShapeType, shape: string, member: IdiomMember): void => {
    const key = `${role}\0${shapeType}\0${shape}`;
    const group = groups.get(key) ?? { role, shapeType, shape, members: [] };
    group.members.push(member);
    groups.set(key, group);
  };

  for (const { path, analysis } of files) {
    if (isTestPath(path)) continue; // tests are reported as test-framework facts, never as idioms
    const role = layerOf(path, packageOf(path, roots));
    const methodsByClass = new Map<string, Set<string>>();
    for (const unit of analysis.units) {
      const symbol = unit.symbol;
      if (symbol?.kind !== "method") continue;
      const hash = symbol.qualifiedName.indexOf("#");
      const owner = hash === -1 ? "" : symbol.qualifiedName.slice(hash + 1).split(".").slice(0, -1).join(".");
      if (!owner) continue;
      (methodsByClass.get(owner) ?? methodsByClass.set(owner, new Set()).get(owner)!).add(symbol.name);
    }
    for (const unit of analysis.units) {
      const symbol = unit.symbol;
      if (symbol?.kind !== "class") continue;
      const member = { path, name: symbol.name };
      for (const h of classHierarchy(path, unit.content)) add(role, h.type, h.value, member);
      const methods = methodsByClass.get(symbol.name);
      if (methods && methods.size >= 2) add(role, "methods", [...methods].sort().join(","), member);
    }
  }

  const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...groups.values()]
    .filter((g) => new Set(g.members.map((m) => `${m.path}\0${m.name}`)).size >= MIN_IDIOM_MEMBERS)
    .map((g) => {
      const members = [...new Map(g.members.map((m) => [`${m.path}\0${m.name}`, m])).values()].sort(
        (a, b) => byString(a.path, b.path) || byString(a.name, b.name),
      );
      return { role: g.role, shapeType: g.shapeType, shape: g.shape, memberCount: members.length, exemplars: members.slice(0, MAX_EXEMPLARS) };
    })
    .sort((a, b) => byString(a.role, b.role) || byString(a.shapeType, b.shapeType) || byString(a.shape, b.shape));
}

// Deterministic evaluator (Propose-and-Measure): counts, over the corpus, how many units of a hypothesis's scope
// satisfy its predicate, and the same for the units outside the scope (the "rest", for the contrast gate). The count
// is exact and model-free. A unit whose predicate cannot be decided (a base type whose origin is unknown, a file with
// no imports for `imports-only`) is left out of M rather than guessed. Pure and order-independent.
import type { Hypothesis, HypothesisPredicate } from "./hypothesis.js";
import type { CorpusClass, CorpusFile, HypothesisCorpus, ImportTarget } from "./hypothesis-corpus.js";
import type { TargetRef } from "./hypothesis.js";

export interface Evaluation {
  /** Units in scope with a decidable predicate. */
  m: number;
  /** Of those, units satisfying the PREDICATE (before polarity). */
  n: number;
  /** Ids (paths, `path#Name`, package names) of in-scope units for which the predicate is false / true, sorted. */
  falseIds: string[];
  trueIds: string[];
  /** The same counts for decidable units outside the scope. */
  restM: number;
  restN: number;
}

interface Unit {
  id: string;
  /** Package unit root. */
  unit: string;
  inScope: boolean;
  value: boolean | null;
}

const ALL_OPS = new Set<HypothesisPredicate["op"]>(["imports-only", "exports-only", "is-imported-only-from"]);
const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function matches(imp: ImportTarget, t: TargetRef, corpus: HypothesisCorpus): boolean {
  switch (t.t) {
    case "external":
      return imp.kind === "external" && imp.name === t.name;
    case "package":
      return imp.kind === "package" && (corpus.packageNames[imp.unit] ?? imp.unit) === t.name;
    case "role":
      return imp.kind === "local" && imp.role === t.name;
  }
}

function classValue(op: "extends-type-from" | "implements-interface-from", from: string, cls: CorpusClass): boolean | null {
  const bases = cls.bases.filter((b) => b.type === (op === "extends-type-from" ? "extends" : "implements"));
  if (bases.some((b) => b.provenance === from)) return true;
  return bases.some((b) => b.provenance === null) ? null : false;
}

function fileValue(p: HypothesisPredicate, f: CorpusFile, corpus: HypothesisCorpus): boolean | null {
  switch (p.op) {
    case "imports-any-of":
      return f.imports.some((i) => p.targets.some((t) => matches(i, t, corpus)));
    case "imports-only": {
      const imps = f.imports.filter((i) => i.kind === "external" || i.kind === "package" || i.kind === "local");
      return imps.length === 0 ? null : imps.every((i) => p.targets.some((t) => matches(i, t, corpus)));
    }
    case "imports-external":
      return f.imports.some((i) => i.kind === "external");
    case "extends-type-from":
    case "implements-interface-from": {
      const vs = f.classes.map((c) => classValue(p.op as "extends-type-from", p.from, c));
      return vs.includes(true) ? true : vs.includes(null) ? null : false;
    }
    case "declares-symbol-kind":
      return f.declared.includes(p.kind);
    case "exports-only":
      return f.exports.length === 0 ? null : f.exports.every((k) => k === p.kind);
    case "has-sibling-file":
      return f.siblings.includes(p.suffix);
    case "is-imported-by-role":
      return f.importedBy.some((i) => i.role === p.role);
    case "is-imported-only-from":
      return f.importedBy.length === 0 ? null : f.importedBy.every((i) => p.roles.includes(i.role));
  }
}

function aggregate(op: HypothesisPredicate["op"], values: (boolean | null)[]): boolean | null {
  const known = values.filter((v): v is boolean => v !== null);
  if (known.length === 0) return null;
  if (ALL_OPS.has(op)) return known.every(Boolean);
  return known.includes(true) ? true : values.includes(null) ? null : false;
}

export function evaluateHypothesis(h: Hypothesis, corpus: HypothesisCorpus): Evaluation {
  const files = corpus.files.filter((f) => f.counts);
  const { scope, predicate } = h;
  const hasRole = new Set(files.filter((f) => f.role === scope.narrowRole).map((f) => f.unit));
  const narrowOk = (unit: string): boolean => scope.narrowRole === undefined || hasRole.has(unit);

  let units: Unit[];
  if (scope.kind === "packages") {
    const byUnit = new Map<string, CorpusFile[]>();
    for (const f of files) (byUnit.get(f.unit) ?? byUnit.set(f.unit, []).get(f.unit)!).push(f);
    units = [...byUnit].map(([unit, fs]) => ({ id: corpus.packageNames[unit] ?? unit, unit, inScope: narrowOk(unit), value: aggregate(predicate.op, fs.map((f) => fileValue(predicate, f, corpus))) }));
  } else if (scope.kind === "classes-in-role" && (predicate.op === "extends-type-from" || predicate.op === "implements-interface-from")) {
    units = files.flatMap((f) => f.classes.map((c) => ({ id: `${f.path}#${c.name}`, unit: f.unit, inScope: f.role === scope.role && narrowOk(f.unit), value: classValue(predicate.op as "extends-type-from", predicate.from, c) })));
  } else if (scope.kind === "classes-in-role" || scope.kind === "interfaces-in-role") {
    const names = (f: CorpusFile): string[] => (scope.kind === "classes-in-role" ? f.classes.map((c) => c.name) : f.interfaces);
    units = files.flatMap((f) => names(f).map((n) => ({ id: `${f.path}#${n}`, unit: f.unit, inScope: f.role === scope.role && narrowOk(f.unit), value: fileValue(predicate, f, corpus) })));
  } else {
    units = files.map((f) => ({ id: f.path, unit: f.unit, inScope: (scope.kind === "files-in-role" ? f.role === scope.role : f.suffix === scope.stem) && narrowOk(f.unit), value: fileValue(predicate, f, corpus) }));
  }

  const inScope = units.filter((u) => u.inScope && u.value !== null);
  const rest = units.filter((u) => !u.inScope && u.value !== null);
  return {
    m: inScope.length,
    n: inScope.filter((u) => u.value).length,
    trueIds: inScope.filter((u) => u.value).map((u) => u.id).sort(byString),
    falseIds: inScope.filter((u) => !u.value).map((u) => u.id).sort(byString),
    restM: rest.length,
    restN: rest.filter((u) => u.value).length,
  };
}

// Hypothesis DSL (docs/specs/spec-codebase-conventions.md, decision log 2026-12-19, "Propose-and-Measure"). A hypothesis is
// a SCOPE (which units), a PREDICATE (what each unit does) and a POLARITY (the sentence claims the predicate holds, or
// lacks). It is plain data with NO free-form string: every name comes from the vocabulary sheet (`hypothesis-sheet.ts`),
// so a model that proposes one can steer which true fact is measured but cannot write a word of published text.
import { createHash } from "node:crypto";

/** The closed vocabularies. A model value outside these is dropped by `parseProposal`, never repaired. */
export const SCOPE_KINDS = ["files-in-role", "packages", "classes-in-role", "interfaces-in-role", "files-matching-stem-suffix"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];
export const PREDICATE_OPS = [
  "imports-any-of",
  "imports-only",
  "imports-external",
  "extends-type-from",
  "implements-interface-from",
  "declares-symbol-kind",
  "exports-only",
  "has-sibling-file",
  "is-imported-by-role",
  "is-imported-only-from",
] as const;
export type PredicateOp = (typeof PREDICATE_OPS)[number];
export const PROVENANCES = ["same-package", "other-package", "external"] as const;
export type Provenance = (typeof PROVENANCES)[number];
/** Fixed order and content, so an index into it never depends on the repository. */
export const SYMBOL_KINDS = ["class", "interface", "type", "function", "value", "reexport"] as const;
export type SymbolKindName = (typeof SYMBOL_KINDS)[number];
export const REF_TYPES = ["external", "package", "role"] as const;
export type RefType = (typeof REF_TYPES)[number];
export const POLARITIES = ["holds", "lacks"] as const;
export type Polarity = (typeof POLARITIES)[number];

/** An import target as named in the sheet: a third-party module, a workspace package, or a directory role of the importing package. */
export interface TargetRef {
  t: RefType;
  name: string;
}

export interface HypothesisScope {
  kind: ScopeKind;
  /** `files-in-role`, `classes-in-role`, `interfaces-in-role`. */
  role?: string;
  /** `files-matching-stem-suffix`. */
  stem?: string;
  /** `in-packages-having`: only units of packages that have a directory role of this name. */
  narrowRole?: string;
}

export type HypothesisPredicate =
  | { op: "imports-any-of" | "imports-only"; targets: TargetRef[] }
  | { op: "imports-external" }
  | { op: "extends-type-from" | "implements-interface-from"; from: Provenance }
  | { op: "declares-symbol-kind" | "exports-only"; kind: SymbolKindName }
  | { op: "has-sibling-file"; suffix: string }
  | { op: "is-imported-by-role"; role: string }
  | { op: "is-imported-only-from"; roles: string[] };

export interface Hypothesis {
  scope: HypothesisScope;
  predicate: HypothesisPredicate;
  polarity: Polarity;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Order-free form of a hypothesis (target sets sorted and de-duplicated), so equal hypotheses written in a different order are one. */
export function canonicalHypothesis(h: Hypothesis): Hypothesis {
  const p = h.predicate;
  const predicate: HypothesisPredicate =
    p.op === "imports-any-of" || p.op === "imports-only"
      ? { op: p.op, targets: [...new Map(p.targets.map((t) => [`${t.t}\0${t.name}`, t] as const)).values()].sort((a, b) => byString(a.t, b.t) || byString(a.name, b.name)) }
      : p.op === "is-imported-only-from"
        ? { op: p.op, roles: [...new Set(p.roles)].sort(byString) }
        : p;
  return { scope: h.scope, predicate, polarity: h.polarity };
}

/** Stable id over the canonical hypothesis; independent of sheet order and of the proposing run. */
export function hypothesisHash(h: Hypothesis): string {
  const c = canonicalHypothesis(h);
  return createHash("sha256").update(JSON.stringify([c.scope.kind, c.scope.role ?? null, c.scope.stem ?? null, c.scope.narrowRole ?? null, c.predicate, c.polarity])).digest("hex").slice(0, 12);
}

export const hypothesisItemId = (h: Hypothesis): string => `hyp:${hypothesisHash(h)}`;

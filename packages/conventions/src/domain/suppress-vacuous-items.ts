// Vacuity suppression (PRD R40). A claim that is true for every possible repository of that size says nothing about
// THIS repository: the failed run's 14 trivial claims on a 2-package repo ("every env var is read by one package",
// "neither package has a barrel") were exactly that. The rule is generic (no item or repo names), applied in order:
//   1. few_packages   a package-scoped item on a repo with fewer than MIN_PACKAGES (3) packages: with 1-2 packages
//                     "read by one package", "has a barrel", "no cycle" hold or fail by construction.
//   2. min_population fewer than MIN_UNITS (3) units measured (M < 3, or a pair/layering with fewer than 3 edges).
//   3. small_unanimous N = 0 or N = M over fewer than MIN_UNANIMOUS_UNITS (5) units: all-or-none is what chance
//                     gives at that size, so it is no evidence of a convention.
//   4. no_edges       a package graph with no edges.
//   5. small_direction a direction pair with 3 or 4 edges in total (fewer than MIN_UNANIMOUS_UNITS), whatever its shape: a one-way
//                     3-of-3 or 4-of-4 is the direction-pair twin of rule 3 (judge defect 3, v2 run: K031 4, K039 3, H019 3 were
//                     scored TRIVIAL-TRUE), and a 3:1 or 2:2 split over 4 edges is no better evidence. Pairs under 3 edges are rule 2.
//   (new) below_presence_floor  a template with `presenceFloor: n` (an "at least one X" item, e.g. leaf packages with high fan-in) whose numerator is
//                     under n; it only suppresses and never changes a word. Checked after rules 1-2 and before rule 3, so a tiny population is still
//                     reported as such. Items with no template are unaffected, so every pre-registry claim is judged exactly as before.
//   (T6) restates_directory_name  a template's `vacuousTail(tail)` says the tail (a class suffix) restates the directory it sits in. Unlike the rules
//                     above it drops only the SENTENCE: the item stays in `kept` (the pattern engine reads it) and is listed in `sentenceSuppressed`.
//   (T5) duplicate_fact  set by assembly (not here): of two claims stating one fact over two populations, the built-in family's is kept.
// Everything else is kept; discoverable-but-large facts (35 of 35 packages have tests) are NOT vacuous, they are
// ranked last by `rankClaims` instead.
import { findTemplate, type ClaimTemplate } from "./measure/module.js";
import { registryTemplates } from "./measure/registry.js";
import type { ClaimSubject } from "./render-claim.js";
import { subjectId } from "./render-claim.js";

export const MIN_PACKAGES = 3;
export const MIN_UNITS = 3;
export const MIN_UNANIMOUS_UNITS = 5;

export type VacuityReason = "few_packages" | "min_population" | "below_presence_floor" | "small_unanimous" | "no_edges" | "small_direction" | "restates_directory_name" | "duplicate_fact";
export interface SuppressedSubject {
  id: string;
  reason: VacuityReason;
}

/** Items whose unit is a package (or a cross-package relation), so a repo with fewer than 3 packages cannot support them. */
const PACKAGE_SCOPED = /^(import-boundary:|data:|env:vars-|package:|compose:cross-package-instantiations-in-top-package$|compose:instantiations-outside-own-package$)/;

function packageScoped(s: ClaimSubject, templates: readonly ClaimTemplate[]): boolean {
  switch (s.kind) {
    case "measured": {
      const hit = findTemplate(templates, s.item.id);
      return hit ? hit.template.packageScoped === true : PACKAGE_SCOPED.test(s.item.id);
    }
    case "package-graph":
      return true;
    case "layering":
    case "direction":
      return s.scope === "package";
  }
}

type MeasuredSubject = Extract<ClaimSubject, { kind: "measured" }>;
type DirectionSubject = Extract<ClaimSubject, { kind: "direction" }>;

function measuredReason(s: MeasuredSubject, templates: readonly ClaimTemplate[]): VacuityReason | undefined {
  const { numerator: n, denominator: m } = s.item;
  if (m < MIN_UNITS) return "min_population";
  const floor = findTemplate(templates, s.item.id)?.template.presenceFloor;
  if (floor !== undefined && n < floor) return "below_presence_floor";
  if ((n === 0 || n === m) && m < MIN_UNANIMOUS_UNITS) return "small_unanimous";
  return undefined;
}

function directionReason(s: DirectionSubject): VacuityReason | undefined {
  const edges = s.pair.aToB + s.pair.bToA;
  if (edges < MIN_UNITS) return "min_population";
  return edges < MIN_UNANIMOUS_UNITS ? "small_direction" : undefined;
}

function reasonFor(s: ClaimSubject, packages: number, templates: readonly ClaimTemplate[]): VacuityReason | undefined {
  if (packageScoped(s, templates) && packages < MIN_PACKAGES) return "few_packages";
  return kindReason(s, templates);
}

function kindReason(s: ClaimSubject, templates: readonly ClaimTemplate[]): VacuityReason | undefined {
  if (s.kind === "measured") return measuredReason(s, templates);
  if (s.kind === "direction") return directionReason(s);
  if (s.kind === "package-graph") return s.graph.edges === 0 ? "no_edges" : undefined;
  return s.result.crossUnitEdges < MIN_UNITS ? "min_population" : undefined;
}

const REGISTRY_TEMPLATES: readonly ClaimTemplate[] = registryTemplates();

export function suppressVacuousItems(subjects: readonly ClaimSubject[], ctx: { packages: number; templates?: readonly ClaimTemplate[] }): { kept: ClaimSubject[]; suppressed: SuppressedSubject[]; sentenceSuppressed: SuppressedSubject[] } {
  const templates = ctx.templates ?? REGISTRY_TEMPLATES;
  const kept: ClaimSubject[] = [];
  const suppressed: SuppressedSubject[] = [];
  const sentenceSuppressed: SuppressedSubject[] = [];
  for (const s of subjects) {
    const reason = reasonFor(s, ctx.packages, templates);
    if (reason) suppressed.push({ id: subjectId(s), reason });
    else {
      kept.push(s);
      if (s.kind === "measured") {
        const hit = findTemplate(templates, s.item.id);
        if (hit?.template.vacuousTail?.(hit.tail)) sentenceSuppressed.push({ id: subjectId(s), reason: "restates_directory_name" });
      }
    }
  }
  return { kept, suppressed, sentenceSuppressed };
}

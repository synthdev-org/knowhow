// From a measured hypothesis to a published claim (Propose-and-Measure). The sentence is a FIXED TEMPLATE per
// (scope, operation, polarity) that names the unit and the scope exactly, then "(K of M)"; the only variable parts are
// vocabulary-sheet names that passed `isSheetName` and the system's own numbers. No model-originated string reaches
// it, and `renderHypothesisClaim` refuses any text `safeText` would alter. Gates, in the pre-registered order:
//   (a) vacuity (`suppressVacuousItems`) plus a floor of MIN_HYPOTHESIS_UNITS units;
//   (b) CONTRAST: |scope share - rest-of-units share| >= MIN_LIFT, else the claim is as true of everything else;
//   (c) NULL-TARGET: the predicate holds for >= MIN_TARGET_OCCURRENCES units in the repository, else it names nothing real;
//   (d) SUBSUMPTION: same N, M and exception set as an ARM-0 item or a higher-ranked hypothesis;
//   (e) DISCOVERABILITY: a name-or-path-only operation is true of the file tree already, so it is not published in ARM-1.
// Only `all` and `most` survive (`strongestQuantifier` never rounds up); the claim is checked again by `checkClaimScope`.
import { checkClaimScope, strongestQuantifier } from "./claim-scope.js";
import type { MeasuredItem } from "./dtos.js";
import { evaluateHypothesis, type Evaluation } from "./evaluate-hypothesis.js";
import { canonicalHypothesis, hypothesisHash, hypothesisItemId, type Hypothesis, type HypothesisPredicate, type HypothesisScope, type SymbolKindName } from "./hypothesis.js";
import type { HypothesisCorpus } from "./hypothesis-corpus.js";
import { isSheetName } from "./hypothesis-sheet.js";
import { safeText } from "./render-profile.js";
import type { RenderedClaim } from "./render-claim.js";
import { suppressVacuousItems, type VacuityReason } from "./suppress-vacuous-items.js";

export const MIN_HYPOTHESIS_UNITS = 5;
export const MIN_LIFT = 0.5;
export const MIN_TARGET_OCCURRENCES = 3;
export const MAX_HYPOTHESIS_CLAIMS = 15;
const MAX_EXAMPLES = 5;

export type HypothesisRejection =
  | "empty_scope"
  | `vacuous_${VacuityReason}`
  | "too_few_units"
  | "no_contrast"
  | "low_lift"
  | "null_target"
  | "weak_quantifier"
  | "unsupported"
  | "subsumed"
  | "discoverable"
  | "over_limit";

export interface MeasuredHypothesis {
  hash: string;
  hypothesis: Hypothesis;
  /** Predicate truth over the scope (before polarity). */
  n: number;
  m: number;
  /** Units satisfying the SENTENCE (n for `holds`, m - n for `lacks`). */
  k: number;
  lift: number | null;
  exceptions: string[];
  status: "kept" | "rejected";
  reason?: HypothesisRejection;
  claim?: RenderedClaim;
}

const LEAD = { all: "All", most: "Most" } as const;
const quote = (s: string): string => `'${safeText(s, 80)}'`;
/** `'domain' directories` / `the package root`: a role names a directory of every package, not one directory. */
const roleDirs = (role: string): string => (role === "." ? "the package root" : `${quote(role)} directories`);
const roleOwn = (role: string): string => (role === "." ? "the package root of their own package" : `the ${quote(role)} directory of their own package`);
const roleHave = (role: string): string => (role === "." ? "files at the package root" : `a ${quote(role)} directory`);
const joinOr = (xs: readonly string[]): string => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);
const KIND_TEXT: Record<SymbolKindName, string> = { class: "class", interface: "interface", type: "type alias", function: "function", value: "value (const, let, var or enum)", reexport: "re-export or export list" };
const KIND_A: Record<SymbolKindName, string> = { class: "a class", interface: "an interface", type: "a type alias", function: "a function", value: "a value (const, let, var or enum)", reexport: "a re-export or export list" };
const FROM_TEXT = { "same-package": "their own package", "other-package": "another workspace package", external: "a third-party module" } as const;
const FILE_LEVEL_ALL_OPS = new Set<HypothesisPredicate["op"]>(["imports-only", "exports-only", "is-imported-only-from"]);

/** The holds-form predicate phrase, plural subject, starting with an infinitive verb or `are`. */
function predicatePhrase(p: HypothesisPredicate): string {
  switch (p.op) {
    case "imports-any-of":
      return `import from ${joinOr(p.targets.map((t) => (t.t === "role" ? roleOwn(t.name) : t.t === "package" ? `package ${quote(t.name)}` : `module ${quote(t.name)}`)))}`;
    case "imports-only":
      return `import only from ${joinOr(p.targets.map((t) => (t.t === "role" ? roleOwn(t.name) : t.t === "package" ? `package ${quote(t.name)}` : `module ${quote(t.name)}`)))}`;
    case "imports-external":
      return "import a third-party module";
    case "extends-type-from":
      return `extend a base type from ${FROM_TEXT[p.from]}`;
    case "implements-interface-from":
      return `implement an interface from ${FROM_TEXT[p.from]}`;
    case "declares-symbol-kind":
      return `declare ${KIND_A[p.kind]}`;
    case "exports-only":
      return `export only ${KIND_TEXT[p.kind]} declarations`;
    case "has-sibling-file":
      return `have a sibling file with the suffix ${quote(`.${p.suffix}`)}`;
    case "is-imported-by-role":
      return `are imported by files in ${roleDirs(p.role)}`;
    case "is-imported-only-from":
      return `are imported only from files in ${joinOr(p.roles.map(roleDirs))}`;
  }
}
const negate = (phrase: string): string => (phrase.startsWith("are ") ? `are not ${phrase.slice(4)}` : `do not ${phrase}`);

function narrowText(s: HypothesisScope): string {
  return s.narrowRole === undefined ? "" : ` of packages that have ${roleHave(s.narrowRole)}`;
}

/** The scope phrase, e.g. `source files in the 'domain' directory of packages that have ...`. */
export function describeScope(s: HypothesisScope): string {
  switch (s.kind) {
    case "files-in-role":
      return `source files in ${roleDirs(s.role!)}${narrowText(s)}`;
    case "packages":
      return s.narrowRole === undefined ? "packages" : `packages that have ${roleHave(s.narrowRole)}`;
    case "classes-in-role":
      return `classes in ${roleDirs(s.role!)}${narrowText(s)}`;
    case "interfaces-in-role":
      return `interfaces declared in ${roleDirs(s.role!)}${narrowText(s)}`;
    case "files-matching-stem-suffix":
      return `source files whose name ends with the word ${quote(s.stem!)}${narrowText(s)}`;
  }
}

/** The whole sentence body for one hypothesis, without quantifier or numbers (`describeHypothesis` is also what round 2 shows the model). */
export function describeHypothesis(h: Hypothesis): string {
  const { scope, predicate: p, polarity } = h;
  const phrase = predicatePhrase(p);
  const predicateText = polarity === "holds" ? phrase : negate(phrase);
  const classLevel = (p.op === "extends-type-from" || p.op === "implements-interface-from") && scope.kind === "classes-in-role";
  if (scope.kind === "packages") {
    if (FILE_LEVEL_ALL_OPS.has(p.op)) return polarity === "holds" ? `${describeScope(scope)} whose source files all ${phrase}` : `${describeScope(scope)} containing source files that ${negate(phrase)}`;
    return polarity === "holds" ? `${describeScope(scope)} containing source files that ${phrase}` : `${describeScope(scope)} containing no source files that ${phrase}`;
  }
  if ((scope.kind === "classes-in-role" || scope.kind === "interfaces-in-role") && !classLevel) return `${describeScope(scope)} that are declared in files that ${predicateText}`;
  return `${describeScope(scope)} that ${predicateText}`;
}

/** Operations decidable from the file tree and file names alone (no file content): not published in ARM-1. */
export function isDiscoverable(h: Hypothesis): boolean {
  return h.predicate.op === "has-sibling-file";
}

/** Every vocabulary name a hypothesis refers to (all of them come from the sheet; this re-checks that at the last step). */
function namesOf(h: Hypothesis): string[] {
  const { scope: s, predicate: p } = h;
  const own = [s.role, s.stem, s.narrowRole].filter((x): x is string => x !== undefined);
  switch (p.op) {
    case "imports-any-of":
    case "imports-only":
      return [...own, ...p.targets.map((t) => t.name)];
    case "has-sibling-file":
      return [...own, p.suffix];
    case "is-imported-by-role":
      return [...own, p.role];
    case "is-imported-only-from":
      return [...own, ...p.roles];
    default:
      return own;
  }
}

export function renderHypothesisClaim(h: Hypothesis, k: number, m: number, exceptions: readonly string[]): RenderedClaim | undefined {
  const q = strongestQuantifier(k / m);
  if (m <= 0 || k < 0 || k > m || (q !== "all" && q !== "most")) return undefined;
  if (!namesOf(h).every(isSheetName)) return undefined; // a name the sheet would not have offered never reaches published text
  const text = `${LEAD[q]} ${describeHypothesis(h)} (${k} of ${m}).`;
  const id = hypothesisItemId(h);
  return { id: `claim:${id}`, evidenceItemId: id, kind: "hypothesis", text, quantifier: q, numerator: k, denominator: m, examples: exceptions.slice(0, MAX_EXAMPLES).map((e) => safeText(e, 200)), exampleKind: "exceptions", nonDiscoverable: !isDiscoverable(h) };
}

/** Ranking inside the non-discoverable tier: contrast times log of the evidence. Ties by hash. */
export const hypothesisScore = (h: MeasuredHypothesis): number => (h.lift ?? 0) * Math.log(h.m);

/** Evaluates one hypothesis and applies gates (a) to (c). Gates (d) and (e) need the whole set: `selectHypothesisClaims`. */
export function measureHypothesis(raw: Hypothesis, corpus: HypothesisCorpus, ctx: { packages: number }): MeasuredHypothesis {
  const hypothesis = canonicalHypothesis(raw);
  const hash = hypothesisHash(hypothesis);
  const ev: Evaluation = evaluateHypothesis(hypothesis, corpus);
  const k = hypothesis.polarity === "holds" ? ev.n : ev.m - ev.n;
  const exceptions = (hypothesis.polarity === "holds" ? ev.falseIds : ev.trueIds).slice(0, MAX_EXAMPLES);
  const lift = ev.m > 0 && ev.restM > 0 ? Math.abs(ev.n / ev.m - ev.restN / ev.restM) : null;
  const base = { hash, hypothesis, n: ev.n, m: ev.m, k, lift, exceptions };
  const reject = (reason: HypothesisRejection): MeasuredHypothesis => ({ ...base, status: "rejected", reason });
  if (ev.m === 0) return reject("empty_scope");

  const item: MeasuredItem = { id: hypothesisItemId(hypothesis), label: describeHypothesis(hypothesis), numerator: k, denominator: ev.m, examples: exceptions };
  const vac = suppressVacuousItems([{ kind: "measured", item }], ctx).suppressed[0];
  if (vac) return reject(`vacuous_${vac.reason}`);
  if (ev.m < MIN_HYPOTHESIS_UNITS) return reject("too_few_units");
  if (lift === null) return reject("no_contrast");
  if (lift < MIN_LIFT - 1e-9) return reject("low_lift");
  if (ev.n + ev.restN < MIN_TARGET_OCCURRENCES) return reject("null_target");
  const claim = renderHypothesisClaim(hypothesis, k, ev.m, exceptions);
  if (!claim) return reject("weak_quantifier");
  const scope = checkClaimScope({ evidenceItemId: item.id, quantifier: claim.quantifier === "all" ? "all" : "most", predicate: "holds" }, item);
  if (!scope.supported) return reject("unsupported");
  return { ...base, status: "kept", claim };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Gates (d) and (e), the cap and the ranking, over every measured hypothesis of a run (any order in, the same list out).
 * `arm0` are the deterministic items already published: a hypothesis that restates one (same N, M and exceptions) adds nothing.
 */
export function selectHypothesisClaims(measured: readonly MeasuredHypothesis[], arm0: readonly MeasuredItem[], max = MAX_HYPOTHESIS_CLAIMS): MeasuredHypothesis[] {
  const unique = new Map<string, MeasuredHypothesis>();
  for (const m of measured) if (!unique.has(m.hash)) unique.set(m.hash, m);
  const order = [...unique.values()].sort((a, b) => Number(a.status === "rejected") - Number(b.status === "rejected") || hypothesisScore(b) - hypothesisScore(a) || (a.hash < b.hash ? -1 : 1));
  const arm0Keys = arm0.map((i) => ({ n: i.numerator, m: i.denominator, ex: i.numerator === i.denominator ? [] : [...i.examples].sort() }));
  const seen: { k: number; m: number; ex: string[] }[] = [];
  let kept = 0;
  return order.map((h): MeasuredHypothesis => {
    if (h.status === "rejected") return h;
    const ex = [...h.exceptions].sort();
    const restates = arm0Keys.some((o) => o.m === h.m && o.n === h.k && sameSet(o.ex, ex)) || seen.some((o) => o.m === h.m && o.k === h.k && sameSet(o.ex, ex));
    if (restates) return { ...h, status: "rejected", reason: "subsumed" };
    if (h.claim && !h.claim.nonDiscoverable) return { ...h, status: "rejected", reason: "discoverable" };
    if (kept >= max) return { ...h, status: "rejected", reason: "over_limit" };
    seen.push({ k: h.k, m: h.m, ex });
    kept++;
    return h;
  });
}

// System-rendered claims (PRD R39). The system owns every fact: a claim's sentence is a fixed template filled from a
// measured item's N of M (or a layering pair's real edge counts), never written by a model. The quantifier is chosen
// here with the claim-scope thresholds and is never rounded up: a share under 20% that is not zero is stated only as
// "N of M". A direction is rendered from the pair's actual edge counts, so an inverted claim cannot be produced.
// Pure and order-independent; no model, no I/O.
import { strongestQuantifier, type Quantifier } from "./claim-scope.js";
import type { LayeringPair, LayeringResult, MeasuredItem, PackageGraph } from "./dtos.js";
import { findTemplate, type ClaimTemplate } from "./measure/module.js";
import { registryTemplates } from "./measure/registry.js";
import { safeText } from "./render-profile.js";

/** The kinds the built-in renderer knows (each has a fixed title in `DEFAULT_NAMES`). A registered measure module adds its own kind string through its templates. */
export type LegacyClaimKind =
  | "import-boundary"
  | "data-ownership"
  | "config-namespacing"
  | "config-dynamic-reads" // diagnostic caveat about the config items, never selected by default
  | "interface-placement"
  | "composition-root"
  | "file-conventions"
  | "test-conventions"
  | "package-graph"
  | "layering"
  | "dependency-direction";
export type ClaimKind = LegacyClaimKind | (string & {});

/** `pattern`: a published architecture-pattern line (a compression of listed signals, never a share sentence). */
export type ClaimQuantifier = Quantifier | "exact" | "direction" | "pattern";
/** `satisfying`: the examples are units that satisfy the sentence; `exceptions`: units that do not. */
export type ExampleKind = "satisfying" | "exceptions";
export type LayeringScope = "package" | "layer";

export interface ClaimEvidence {
  measured: readonly MeasuredItem[];
  packageGraph: PackageGraph;
  packageLayering: LayeringResult;
  layerLayering: LayeringResult;
}

export type ClaimSubject =
  | { kind: "measured"; item: MeasuredItem }
  | { kind: "package-graph"; graph: PackageGraph }
  | { kind: "layering"; scope: LayeringScope; result: LayeringResult }
  | { kind: "direction"; scope: LayeringScope; pair: LayeringPair };

export interface RenderedClaim {
  /** `claim:<evidenceItemId>`: stable across runs for the same evidence. */
  id: string;
  evidenceItemId: string;
  kind: ClaimKind;
  /** Plain text, system-written, with the exact numbers. */
  text: string;
  quantifier: ClaimQuantifier;
  numerator: number;
  denominator: number;
  examples: string[];
  exampleKind: ExampleKind;
  /** Cannot be derived from the file tree or file names alone (see `NON_DISCOVERABLE_RULES`). */
  nonDiscoverable: boolean;
  /** The amount of evidence behind the claim, when it is not `denominator` (a pattern line: the median M of its met signals). Ranking only. */
  mass?: number;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const roleText = (role: string): string => (role === "." ? "a package-root directory" : `a '${safeText(role, 60)}' directory`);
const LEAD: Record<Quantifier, string> = { all: "All", most: "Most", some: "Some", none: "No" };

/** `Most <subject> <rest> (N of M).`, or `N of M <subject> <rest>.` when no quantifier is supported. */
function shareSentence(n: number, m: number, subject: string, rest: string): { text: string; quantifier: ClaimQuantifier } {
  const q = strongestQuantifier(n / m);
  return q ? { text: `${LEAD[q]} ${subject} ${rest} (${n} of ${m}).`, quantifier: q } : { text: `${cap(`${n} of ${m} ${subject} ${rest}`)}.`, quantifier: "exact" };
}

interface MeasuredSpec {
  kind: ClaimKind;
  subject: string;
  rest: string;
  exampleKind: ExampleKind;
  nonDiscoverable: boolean;
  sameFact?: string;
}

const PACKAGE_FILE_RESTS: Record<string, string> = {
  "package:has-readme": "have a README at their root",
  "package:has-barrel": "have an index file at their root, src or lib",
  "package:has-errors-file": "have an errors/exceptions file",
  "package:has-tests": "have at least one test file",
  "package:has-colocated-test": "have a test file beside a source file of the same stem",
};

/**
 * One fixed template per measured item id; undefined for an id this renderer does not know (it is then not claimable:
 * the system never writes a sentence it has no template for). NON_DISCOVERABLE_RULES, by kind: facts that need file
 * CONTENT (imports, SQL, `new X(`, env reads, implemented interfaces, import graphs) are non-discoverable; facts that
 * the tree and file names already show (README/barrel/errors/test files per package or role, test naming and
 * colocation, which directory role holds interfaces or instantiation sites) are discoverable.
 */
function measuredSpec(id: string, templates: readonly ClaimTemplate[]): MeasuredSpec | undefined {
  // Registered templates first (exact id, then patterns), then the built-in switch unchanged. A repo-derived tail is escaped here, once,
  // so a template can never put an unescaped role or module name into a sentence.
  const hit = findTemplate(templates, id);
  if (hit) {
    const tail = safeText(hit.tail, 80);
    const text = (v: string | ((t: string) => string)): string => (typeof v === "string" ? v : v(tail));
    const { template: t } = hit;
    return { kind: t.kind, subject: text(t.subject), rest: text(t.rest), exampleKind: t.exampleKind, nonDiscoverable: t.nonDiscoverable, ...(t.sameFact ? { sameFact: t.sameFact(tail) } : {}) };
  }
  const s = (kind: ClaimKind, subject: string, rest: string, exampleKind: ExampleKind, nonDiscoverable: boolean): MeasuredSpec => ({ kind, subject, rest, exampleKind, nonDiscoverable });
  switch (id) {
    case "import-boundary:cross-package-via-entry":
      return s("import-boundary", "cross-package imports (distinct file and specifier)", "reach the imported package through its public entry", "exceptions", true);
    case "import-boundary:imported-packages-never-deep-imported":
      return s("import-boundary", "imported packages", "are never reached through a deep path by another package", "exceptions", true);
    case "data:tables-written-only-by-creating-package":
      return s("data-ownership", "SQL tables created in .sql files", "have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them", "exceptions", true);
    case "data:tables-referenced-by-other-packages":
      return s("data-ownership", "SQL tables created in .sql files", "are referenced in SQL statements by a package other than their creator", "satisfying", true);
    case "env:unresolved-dynamic-reads":
      return s("config-dynamic-reads", "environment reads", "use a variable name that is not a literal", "satisfying", false);
    case "env:vars-read-by-one-package":
      return s("config-namespacing", "environment variables (literal reads in non-test source)", "are read by exactly one package", "exceptions", true);
    case "env:vars-with-package-exclusive-prefix":
      return s("config-namespacing", "environment variables (literal reads in non-test source)", "have a leading PREFIX_ segment that only one package reads", "exceptions", true);
    case "interface:implemented-only-outside-declaring-role":
      return s("interface-placement", "repo-declared interfaces that have an implementing class", "have all implementations in a different directory role than the declaration", "satisfying", true);
    case "compose:instantiations-outside-own-package":
      return s("composition-root", "instantiations of interface-implementing classes", "are made from a package other than the class's own", "satisfying", true);
    case "compose:cross-package-instantiations-in-top-package":
      return s("composition-root", "cross-package instantiations of interface-implementing classes", "are made from a single package", "satisfying", true);
    case "package:has-readme":
    case "package:has-barrel":
    case "package:has-errors-file":
    case "package:has-tests":
    case "package:has-colocated-test":
      return s("file-conventions", "packages with non-test source files", PACKAGE_FILE_RESTS[id], "exceptions", false);
    case "test:colocated-with-source":
      return s("test-conventions", "test files", "sit beside a source file of the same stem", "exceptions", false);
  }
  const role = /^role:([^:]+):has-(errors|barrel)-file$/.exec(id);
  if (role) return s("file-conventions", `'${safeText(role[1], 60)}' directories (one per package)`, role[2] === "errors" ? "contain an errors/exceptions file at any depth" : "hold an index file", "exceptions", false);
  const m = /^(interface:declared-in-role|interface:implemented-in-role|compose:instantiation-sites-in-role|test:file-pattern|test:imports-module):(.+)$/.exec(id);
  if (!m) return undefined;
  const tail = m[2];
  switch (m[1]) {
    case "interface:declared-in-role":
      return s("interface-placement", "interface declarations", `are located in ${roleText(tail)}`, "satisfying", false);
    case "interface:implemented-in-role":
      return s("interface-placement", "classes implementing a repo-declared interface", `are located in ${roleText(tail)}`, "satisfying", false);
    case "compose:instantiation-sites-in-role":
      return s("composition-root", "instantiations of interface-implementing classes", `are made from ${roleText(tail)}`, "satisfying", false);
    case "test:file-pattern":
      return s("test-conventions", "test files", tail === "__tests__-dir" ? "are located in a '__tests__' directory" : tail === "other" ? "match none of the .test, .spec or __tests__ patterns" : `are named with the '${safeText(tail, 60)}' pattern`, "satisfying", false);
    default:
      return { ...s("test-conventions", "test files", `import '${safeText(tail, 80)}'`, "exceptions", true), sameFact: `test-imports\0${safeText(tail, 80)}` };
  }
}

const unitText = (scope: LayeringScope, name: string): string => (scope === "package" ? `package '${safeText(name, 80)}'` : name === "." ? "the package-root layer" : `layer '${safeText(name, 80)}'`);

/** Every claimable subject of an evidence bundle, sorted by id so input order never matters. */
export function claimSubjectsFrom(evidence: ClaimEvidence): ClaimSubject[] {
  const out: ClaimSubject[] = evidence.measured.map((item) => ({ kind: "measured", item }));
  if (evidence.packageGraph.packages > 0) out.push({ kind: "package-graph", graph: evidence.packageGraph });
  for (const [scope, result] of [["package", evidence.packageLayering], ["layer", evidence.layerLayering]] as const) {
    if (result.crossUnitEdges > 0) out.push({ kind: "layering", scope, result });
    for (const pair of result.pairs) out.push({ kind: "direction", scope, pair });
  }
  return out.sort((a, b) => byString(subjectId(a), subjectId(b)));
}

export const directionId = (scope: LayeringScope, a: string, b: string): string => {
  const [x, y] = a < b ? [a, b] : [b, a];
  return `direction:${scope}:${x}<->${y}`;
};

export function subjectId(subject: ClaimSubject): string {
  switch (subject.kind) {
    case "measured":
      return subject.item.id;
    case "package-graph":
      return "package-graph";
    case "layering":
      return `layering:${subject.scope}`;
    case "direction":
      return directionId(subject.scope, subject.pair.a, subject.pair.b);
  }
}

const examplesOf = (xs: readonly string[]): string[] => xs.slice(0, 5).map((x) => safeText(x, 200));

/** The one sentence for a pair, oriented by the pair's real edge counts (`from`/`to` of the sentence are never an input). */
function directionText(scope: LayeringScope, pair: LayeringPair): { text: string; numerator: number; denominator: number } {
  const total = pair.aToB + pair.bToA;
  const A = unitText(scope, pair.a);
  const B = unitText(scope, pair.b);
  if (total === 0) return { text: `No import edges were measured between ${A} and ${B}.`, numerator: 0, denominator: 0 };
  if (pair.aToB === pair.bToA) return { text: cap(`${A} and ${B} import each other equally (${pair.aToB} edges each way); neither direction is dominant.`), numerator: pair.aToB, denominator: total };
  const [from, to, hi, lo] = pair.aToB > pair.bToA ? [A, B, pair.aToB, pair.bToA] : [B, A, pair.bToA, pair.aToB];
  const text = lo === 0 ? `${cap(from)} imports ${to} in ${hi} edges; ${to} has 0 import edges back to ${from}.` : `${cap(from)} imports ${to} in ${hi} edges and ${to} imports ${from} in ${lo} edges; ${from} to ${to} is the dominant direction.`;
  return { text, numerator: hi, denominator: total };
}

/** Renders the direction between two units from the layering result, whichever order they are named in. */
export function renderDirectionClaim(scope: LayeringScope, x: string, y: string, result: LayeringResult): RenderedClaim {
  const [a, b] = x < y ? [x, y] : [y, x];
  const pair = result.pairs.find((p) => p.a === a && p.b === b) ?? { a, b, aToB: 0, bToA: 0, relation: "one-way" as const, violations: 0, examples: [] };
  const claim = renderClaim({ kind: "direction", scope, pair });
  if (claim === undefined) throw new Error("direction template is not registered");
  return claim;
}

const REGISTRY_TEMPLATES: readonly ClaimTemplate[] = registryTemplates();

/** Same-fact key (T5) of a measured item id: items sharing it state one fact over two populations. Kept off the claim so a claim's shape is unchanged. */
export const sameFactOf = (itemId: string, templates: readonly ClaimTemplate[] = REGISTRY_TEMPLATES): string | undefined => measuredSpec(itemId, templates)?.sameFact;

/** `templates` defaults to the registry's; a test passes its own to prove the seam without registering a module. */
export function renderClaim(subject: ClaimSubject, templates: readonly ClaimTemplate[] = REGISTRY_TEMPLATES): RenderedClaim | undefined {
  const id = subjectId(subject);
  const base = { id: `claim:${id}`, evidenceItemId: id };
  switch (subject.kind) {
    case "measured": {
      const { item } = subject;
      const spec = measuredSpec(item.id, templates);
      if (!spec || !(item.denominator > 0) || item.numerator < 0 || item.numerator > item.denominator) return undefined;
      const { text, quantifier } = shareSentence(item.numerator, item.denominator, spec.subject, spec.rest);
      return { ...base, kind: spec.kind, text, quantifier, numerator: item.numerator, denominator: item.denominator, examples: examplesOf(item.examples), exampleKind: spec.exampleKind, nonDiscoverable: spec.nonDiscoverable && item.discoverable !== true };
    }
    case "package-graph": {
      const { graph } = subject;
      const inCycle = graph.cycles.reduce((n, c) => n + c.length, 0);
      if (!(graph.packages > 0) || inCycle > graph.packages) return undefined;
      const n = graph.packages - inCycle;
      const { text, quantifier } = shareSentence(n, graph.packages, "packages", "are outside any import cycle");
      const cycles = graph.cycles.length > 0 ? ` Cycles: ${graph.cycles.slice(0, 3).map((c) => c.map((p) => safeText(p, 80)).join(", ")).join("; ")}.` : "";
      return { ...base, kind: "package-graph", text: `${text} The graph has ${graph.edges} package-to-package import edges.${cycles}`, quantifier, numerator: n, denominator: graph.packages, examples: graph.cycles.flat().slice(0, 5).map((p) => safeText(p, 200)), exampleKind: "exceptions", nonDiscoverable: true };
    }
    case "layering": {
      const { scope, result } = subject;
      const m = result.crossUnitEdges;
      if (!(m > 0) || result.violations > m) return undefined;
      const rest = scope === "package" ? "do not go against the dominant direction of their package pair" : "do not go against the dominant direction of their layer pair";
      const { text, quantifier } = shareSentence(m - result.violations, m, scope === "package" ? "cross-package import edges" : "cross-layer import edges inside packages", rest);
      return { ...base, kind: "layering", text, quantifier, numerator: m - result.violations, denominator: m, examples: [], exampleKind: "exceptions", nonDiscoverable: true };
    }
    case "direction": {
      const { scope, pair } = subject;
      const d = directionText(scope, pair);
      return { ...base, kind: "dependency-direction", text: d.text, quantifier: "direction", numerator: d.numerator, denominator: d.denominator, examples: examplesOf(pair.examples), exampleKind: "exceptions", nonDiscoverable: true };
    }
  }
}

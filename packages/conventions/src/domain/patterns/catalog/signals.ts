// Signals shared by several patterns (plan Phase 5 catalog). Sharing the OBJECT is what lets the engine check "cites a superset"
// for subsumption. Thresholds are the plan's assumptions, frozen at the Phase 7 freeze (agent-assessed 2026-12-19; owner may overrule).
// Every `item` below is an id that the built measure modules (Waves A-C) or the legacy extractors really emit.
import { bestOf, customSignal, itemSignal, atLeast, atMost, sharePct, shareBelowPct, type PatternLookup, type Resolution } from "../signal.js";

export const MOST = 70;
export const INNER_ROLE_ITEM = /^deps:role-files-without-external-imports:(?:domain|core|entities|model|models)$/;
const PORTS_ROLES = new Set(["domain", "core", "ports", "entities", "model", "models"]);

// --- layered ---
export const ROLES_INNER_OUTER = itemSignal({ id: "roles.inner-and-outer", family: "roles", phrase: "packages with both an inner-layer directory and an outer-layer directory", nonDiscoverable: false, item: "roles:packages-with-inner-and-outer-roles", test: sharePct(MOST) });
export const ROLES_UNIFORM = itemSignal({ id: "roles.modal-layer-set", family: "uniform", phrase: "packages with layer-named directories that use the most common set of them", nonDiscoverable: false, item: "roles:packages-sharing-modal-layer-set", test: sharePct(MOST) });
export const INWARD = itemSignal({ id: "direction.edges-inward", family: "direction", weight: 2, required: true, phrase: "import edges between layer-named directories that point inward", item: "layer:edges-pointing-inward", test: sharePct(90, 10) });

// --- hexagonal / clean ---
export const PORTS_OUTSIDE = itemSignal({ id: "ports.implemented-outside", family: "ports", weight: 2, required: true, phrase: "repo-declared interfaces implemented only outside the declaring directory role", item: "interface:implemented-only-outside-declaring-role", test: sharePct(MOST) });
/** Combined share of interface declarations sitting in an inner or ports directory. */
export const PORTS_INNER = customSignal({
  id: "ports.declared-inner",
  family: "ports",
  phrase: "interface declarations located in an inner-layer or ports directory",
  resolve: (l: PatternLookup): Resolution | undefined => {
    const hits = l.all(/^interface:declared-in-role:(.+)$/).filter((i) => PORTS_ROLES.has(i.id.slice("interface:declared-in-role:".length)));
    const m = l.all(/^interface:declared-in-role:/).reduce((a, i) => Math.max(a, i.denominator), 0);
    return m === 0 ? undefined : { n: hits.reduce((a, i) => a + i.numerator, 0), m, itemIds: hits.map((i) => i.id) };
  },
  test: sharePct(30),
});
export const PURITY_INNER = itemSignal({ id: "purity.inner-role-files", family: "purity", weight: 2, required: true, phrase: "inner-layer source files that import no third-party or built-in module", item: INNER_ROLE_ITEM, test: sharePct(MOST) });
export const PURITY_CONFINED = itemSignal({ id: "purity.modules-confined", family: "purity", phrase: "third-party modules imported from a single directory role", item: "deps:external-modules-confined-to-one-role", test: sharePct(MOST) });
export const PURITY_LOW = itemSignal({ id: "purity.inner-role-files-low", family: "purity", anti: true, phrase: "inner-layer source files that import no third-party or built-in module", note: "below 30 percent would contradict", item: INNER_ROLE_ITEM, test: shareBelowPct(30) });
export const COMPOSE_TOP = itemSignal({ id: "compose.cross-package-top", family: "compose", phrase: "cross-package instantiations made from a single package, counted over source files inside workspace packages", item: "compose:cross-package-instantiations-in-top-package", test: sharePct(MOST) });
// Either arm: application-layer single-method classes, or packages with an entities/usecases/interactors directory (the better share is cited).
export const USECASE_ROLES = /^roles:packages-with-role:(?:entities|usecases|use-cases|interactors)$/;
export const USECASE_EITHER = customSignal({
  id: "usecase.application-shape-or-roles",
  family: "usecase",
  phrase: "application-layer classes with exactly one public method, or packages with an entities or use-case directory",
  resolve: bestOf(["usecase:app-classes-with-single-public-method", USECASE_ROLES], sharePct(50)),
  test: sharePct(50),
});

// --- modular monolith ---
export const MM_PACKAGES = customSignal({
  id: "topology.packages",
  family: "topology",
  phrase: "workspace packages",
  resolve: (l) => (l.graph && l.graph.packages > 0 ? { n: l.graph.packages, itemIds: [] } : undefined),
  test: atLeast(3),
});
export const MM_ENTRY = itemSignal({ id: "boundary.via-entry", family: "boundary", weight: 2, required: true, phrase: "cross-package imports that reach the package through its public entry", item: "import-boundary:cross-package-via-entry", test: sharePct(MOST) });
export const MM_NO_DEEP = itemSignal({ id: "boundary.never-deep", family: "boundary", phrase: "imported packages never reached through a deep path, counted over source files inside workspace packages", item: "import-boundary:imported-packages-never-deep-imported", test: sharePct(MOST) });
export const MM_ACYCLIC = customSignal({
  id: "graph.outside-cycles",
  family: "graph",
  phrase: "packages outside any import cycle",
  resolve: (l) => {
    if (!l.graph || l.graph.packages === 0) return undefined;
    const inCycle = new Set(l.graph.cycles.flat()).size;
    return { n: Math.max(0, l.graph.packages - inCycle), m: l.graph.packages, itemIds: [] };
  },
  test: sharePct(90),
});
export const MM_DATA = itemSignal({ id: "data.written-by-creator", family: "data", weight: 2, phrase: "SQL tables written only by the package that creates them, counted over source files inside workspace packages", item: "data:tables-written-only-by-creating-package", test: sharePct(MOST) });
export const MM_CONFIG = itemSignal({ id: "config.vars-one-package", family: "config", phrase: "environment variables read by exactly one package, counted over source files inside workspace packages", item: "env:vars-read-by-one-package", test: sharePct(MOST) });
export const FEW_DEPLOYABLES = itemSignal({ id: "deploy.few", family: "deploy", phrase: "packages and the repository root containing a deployable unit, at most 2", item: "infra:deployable-dirs", test: atMost(2) });
export const MANY_DEPLOYABLES_ANTI = itemSignal({ id: "deploy.many-anti", family: "deploy", anti: true, phrase: "packages and the repository root containing a deployable unit", note: "4 or more would contradict", item: "infra:deployable-dirs", test: atLeast(4) });

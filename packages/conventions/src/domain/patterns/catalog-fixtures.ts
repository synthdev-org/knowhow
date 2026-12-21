// Test-only synthetic evidence for the pattern catalog: for each pattern, a context in which it publishes, and the one change that
// must make it stop (a required signal failing or disappearing). Never imported by production code.
import type { LayeringPair, MeasuredItem } from "../dtos.js";
import type { PatternContext } from "./engine.js";

export const mk = (id: string, n: number, m: number): MeasuredItem => ({ id, label: `label of ${id}`, numerator: n, denominator: m, examples: [] });
const pair = (a: string, b: string, aToB: number, bToA: number): LayeringPair => ({ a, b, aToB, bToA, relation: bToA === 0 ? "one-way" : "dominant", violations: bToA, examples: [] });

const LAYERED = [mk("roles:packages-with-inner-and-outer-roles", 8, 10), mk("roles:packages-sharing-modal-layer-set", 8, 10), mk("layer:edges-pointing-inward", 95, 100)];
const HEX = [
  mk("interface:implemented-only-outside-declaring-role", 9, 10), mk("interface:declared-in-role:domain", 4, 10), mk("interface:declared-in-role:adapters", 6, 10),
  mk("deps:role-files-without-external-imports:domain", 20, 24), mk("deps:external-modules-confined-to-one-role", 30, 33),
  mk("layer:edges-pointing-inward", 95, 100), mk("compose:cross-package-instantiations-in-top-package", 8, 10),
];

export interface PatternFixture {
  readonly id: string;
  readonly context: Omit<PatternContext, "isReleased">;
  /** The change that makes the pattern unpublishable: replace one item's counts, drop an item, or drop the framework/graph input. */
  readonly breakIt: { item: string; n: number; m: number } | { dropFrameworks: true } | { dropItem: string };
  /** The reason the engine must record once the change is made. */
  readonly reason: "required_unmet" | "signal_unmeasured";
}

export const FIXTURES: readonly PatternFixture[] = [
  { id: "layered", context: { items: LAYERED }, breakIt: { item: "layer:edges-pointing-inward", n: 80, m: 100 }, reason: "required_unmet" },
  { id: "hexagonal", context: { items: HEX }, breakIt: { item: "deps:role-files-without-external-imports:domain", n: 5, m: 24 }, reason: "required_unmet" },
  { id: "clean-onion", context: { items: [...HEX, mk("usecase:app-classes-with-single-public-method", 6, 10)] }, breakIt: { dropItem: "interface:implemented-only-outside-declaring-role" }, reason: "signal_unmeasured" },
  {
    id: "modular-monolith",
    context: {
      items: [mk("import-boundary:cross-package-via-entry", 40, 40), mk("import-boundary:imported-packages-never-deep-imported", 9, 10), mk("data:tables-written-only-by-creating-package", 45, 50), mk("env:vars-read-by-one-package", 140, 150), mk("compose:cross-package-instantiations-in-top-package", 8, 10), mk("infra:deployable-dirs", 1, 10)],
      packageGraph: { packages: 10, edges: 20, cycles: [] },
    },
    breakIt: { item: "import-boundary:cross-package-via-entry", n: 10, m: 40 },
    reason: "required_unmet",
  },
  {
    id: "package-per-module",
    context: { items: [mk("package:has-barrel", 9, 10), mk("monorepo:packages-with-declared-entry", 9, 10), mk("monorepo:imports-declared-in-manifest", 20, 20), mk("package:has-tests", 10, 10)], frameworks: [{ kind: "workspace" }] },
    breakIt: { dropFrameworks: true },
    reason: "signal_unmeasured",
  },
  {
    id: "mvc",
    context: {
      items: [mk("roles:files-in-role:models", 10, 200), mk("roles:files-in-role:views", 12, 200), mk("roles:files-in-role:controllers", 15, 200), mk("naming:class-suffix:controllers:Controller", 13, 15)],
      layerLayering: { crossUnitEdges: 20, violations: 0, violationShare: 0, pairs: [pair("controllers", "models", 20, 0)] },
    },
    breakIt: { item: "roles:files-in-role:views", n: 2, m: 200 },
    reason: "required_unmet",
  },
  {
    id: "plugin-microkernel",
    context: { items: [mk("plugin:interfaces-implemented-in-three-or-more-packages", 2, 5), mk("plugin:implementing-packages-sharing-parent-dir", 8, 10), mk("compose:cross-package-instantiations-in-top-package", 9, 10), mk("strategy:interfaces-with-three-or-more-implementers", 3, 5)] },
    breakIt: { item: "plugin:interfaces-implemented-in-three-or-more-packages", n: 0, m: 5 },
    reason: "required_unmet",
  },
  { id: "multi-deployable", context: { items: [mk("infra:deployable-dirs", 4, 6)], frameworks: [{ kind: "container" }, { kind: "orchestrator" }] }, breakIt: { item: "infra:deployable-dirs", n: 1, m: 6 }, reason: "required_unmet" },
  {
    id: "serverless",
    context: { items: [mk("serverless:handler-files-exporting-one-handler", 8, 10), mk("serverless:config-handlers-resolving-to-files", 10, 10)], frameworks: [{ kind: "serverless" }] },
    breakIt: { item: "serverless:handler-files-exporting-one-handler", n: 3, m: 10 },
    reason: "required_unmet",
  },
  {
    id: "vertical-slice",
    context: { items: [mk("slice:features-with-own-layers", 8, 10), mk("slice:cross-feature-imports-via-feature-index", 9, 10), mk("slice:features-with-own-tests", 8, 10)] },
    breakIt: { item: "slice:features-with-own-layers", n: 2, m: 10 },
    reason: "required_unmet",
  },
  {
    id: "repository",
    context: { items: [mk("repository:named-interfaces-with-adapter-implementer", 4, 5), mk("repository:named-interfaces-with-test-double", 3, 5), mk("deps:external-modules-confined-to-one-role", 30, 33)] },
    breakIt: { item: "repository:named-interfaces-with-adapter-implementer", n: 1, m: 5 },
    reason: "required_unmet",
  },
  {
    id: "strategy-adapter",
    context: { items: [mk("strategy:interfaces-with-three-or-more-implementers", 2, 6), mk("strategy:interfaces-with-multiple-implementers", 3, 6), mk("compose:instantiations-outside-own-package", 9, 10)] },
    breakIt: { item: "strategy:interfaces-with-three-or-more-implementers", n: 0, m: 6 },
    reason: "required_unmet",
  },
  {
    id: "decorator-wrapper",
    context: { items: [mk("decorator:implementers-taking-own-interface", 4, 12), mk("decorator:wrapping-classes-with-wrapper-name", 3, 4)] },
    breakIt: { item: "decorator:implementers-taking-own-interface", n: 2, m: 12 },
    reason: "required_unmet",
  },
  {
    id: "use-case-classes",
    context: { items: [mk("usecase:app-classes-with-single-public-method", 6, 10), mk("usecase:single-method-classes-with-entry-name", 5, 6), mk("usecase:app-files-with-single-class", 8, 10)] },
    breakIt: { item: "usecase:app-classes-with-single-public-method", n: 2, m: 10 },
    reason: "required_unmet",
  },
];

export const withReleased = (c: PatternFixture["context"], released: (id: string) => boolean = () => true): PatternContext => ({ ...c, isReleased: released });

/** The fixture's context after its `breakIt` change. */
export function broken(f: PatternFixture): PatternContext {
  const b = f.breakIt;
  if ("dropFrameworks" in b) return withReleased({ ...f.context, frameworks: [] });
  if ("dropItem" in b) return withReleased({ ...f.context, items: f.context.items.filter((i) => i.id !== b.dropItem) });
  return withReleased({ ...f.context, items: f.context.items.map((i) => (i.id === b.item ? mk(i.id, b.n, b.m) : i)) });
}

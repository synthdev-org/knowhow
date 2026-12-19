// HOW TO ADD A MEASURE MODULE (wave agents: read this, then work without touching any shared file).
//
// A measure module is one pure function from the repository to `MeasuredItem`s ("N of M units", R38/R39), plus the fixed
// sentence templates that render those items. Phase 1 made adding one ADDITIVE: you create exactly TWO files and edit NOTHING
// that exists (rule: after Phase 1, no parallel agent edits an existing file; `registry.ts` is edited only by the serial
// integration step, never by you).
//
//   1. `domain/measure/<name>.ts`       the module: `export const <camel>Module: MeasureModule = { ... }`
//   2. `domain/measure/<name>.test.ts`  its table-driven tests
//   (optional) `domain/measure/catalogues/<name>.ts` for fixed vocabulary data, one file per catalogue.
//
// Do NOT edit: `shared.ts`, `repo-view.ts`, `module.ts`, `registry.ts`, `extract-measured.ts`, `render-claim.ts`,
// `suppress-vacuous-items.ts`, `claim-informativeness.ts`, `assemble-profile-claims.ts`, `build-deterministic-evidence.ts`,
// `caps.ts`, `dtos.ts`, `index.ts`, any config or docs file. If a type error appears in a file you do not own, report it.
//
// THE MODULE INTERFACE (`MeasureModule` below):
//   id            unique, kebab-case, equal to the file name (`roles`, `external-deps`). The registry orders modules by it.
//   family        the item-id family you mostly emit, for metrics and logs (`roles`, `deps`, `tx`). Bounded set: no repo data.
//   languages     source languages you can measure (`["typescript", "javascript"]`, plus `"sql"` for .sql). The runner skips the
//                 module (logged `no_input`) when the repo has none. Another language must give NO item, never a wrong one.
//   status        ALWAYS `"experimental"`. It is flipped to `"released"` only in the commit that records the Phase 7 gate pass.
//   maxItems      the most items you may emit (the runner also caps at `MAX_ITEMS_PER_MODULE`, 50). Emit fewer; never rely on it.
//   needs?        ids of modules whose items you derive from; they run first and arrive in `ctx.earlier`. Cycles fail the module.
//   readPaths?    a RegExp over paths whose CONTENT you need and `MANIFEST_OR_CONFIG` + parseable source + `.sql` do not already
//                 cover (compose files, `.tf`, ADR markdown ...). It is the only read-set seam. Sensitive names are never read.
//   measure(ctx)  returns items. It must be PURE and ORDER-INDEPENDENT (sort your inputs; ids are sorted by the runner), must never
//                 throw on hostile input, and must obey the caps in `shared.ts` (use `ctx.view.linesOf`, not `content.split`).
//   templates     one `ClaimTemplate` per item id (or id family) you emit; an item with no template is never rendered.
//   frameworkProbes?  extra presence probes (kind + proof path) for the Frameworks section, e.g. a `workspace` or `iac` probe.
//
// ITEM RULES. Id = `<family>:<detail>`, a tail that comes from repo text (a role, a class suffix) goes in the LAST segment so a
// template can capture it. Use `item(id, label, n, m, examples)` from `shared.ts`. Population rules every module obeys:
//   - non-test source only unless the item is about tests; use `ctx.view.sources`, `ctx.view.parsedSources` and `isTestSupportPath`.
//   - a file that FAILED TO PARSE is excluded from M (use `ctx.view.parsedSources`), never counted as a non-match (Phase 0 V4).
//   - the TS import list is incomplete (side-effect, require, dynamic, re-export): use `ctx.view.specifiersOf(file)` for "imports X".
//   - an exported declaration may start with a decorator: use `isExportedUnit(unit.content)`, never `^export`.
//   - `numerator <= denominator`, `denominator > 0`; "0 of 0" is not an item (the runner drops it).
//
// THE TEMPLATE (`ClaimTemplate`): `match` is the exact item id or a RegExp whose FIRST capture group is the repo-derived tail
// (already passed through `safeText` by the renderer, so a hostile role name cannot reach a sentence unescaped). The sentence is the
// fixed `<Quantifier> <subject> <rest> (N of M).` produced by the shared `shareSentence`: you supply `subject` and `rest` (strings, or
// `(tail) => string`); you never choose the quantifier, so nothing can round up. Quote any tail inside `rest` yourself ('<tail>').
//   kind / title  the claim kind (a new string) and the fixed profile title for it.
//   exampleKind   "satisfying" (examples are units that satisfy the sentence) or "exceptions" (units that do not).
//   nonDiscoverable  true when the fact needs file CONTENT (imports, symbols, SQL, call text); false when names alone show it.
//   (nonDiscoverable derivation, FLAG-1) the template flag is the DEFAULT for the family; the rendered flag is
//                 `template.nonDiscoverable && !item.discoverable`. A module sets `discoverable: true` on an item (`discoverable(item)` in
//                 `shared.ts`) when its derivation is predicted by (1) a manifest: use `manifestPredictsImports(ctx, bucketFiles, libNames)`;
//                 (2) the tree: the item restates a directory or package layout; or (3) file names: the item counts a naming pattern.
//                 Pattern lines inherit it through the item they cite (an OR over met signals that are not discoverable).
//   packageScoped true when the unit is a package (a repo with under 3 packages then suppresses it as `few_packages`).
//   presenceFloor suppress the claim unless `numerator >= presenceFloor` (reason `below_presence_floor`): for "at least one X" items.
//
// WHAT THE SERIAL REGISTRATION STEP DOES LATER (not you): after each wave one agent adds one `import` and one array entry per module
// to `registry.ts` (sorted by id, status `experimental`) and runs the registry-completeness test, which fails if a
// `domain/measure/*.ts` module file exists but is not registered. From then on the build runs your module only when the run includes
// experimental modules (`includeExperimental`, the operator CLI flag `--include-experimental`, used by evaluation), your items are cut
// by your own quota (never by another module's size), and a failing module is logged `conventions.module_failed` and skipped: it can
// never fail the profile. `CONVENTIONS_DISABLED_ITEMS` removes any id or `prefix*` at the next regeneration.
//
// TESTS (rule-testing.md; table-driven, behaviour-named, no sleeps, fakes only at ports): positive, negative, false-positive, tiny-sample
// (the item exists but is suppressed by vacuity), order-independence (shuffle the files, equal output), an adversarial long line, a hostile
// repo-derived name, a parse-failed file excluded from M, and a brute-force recount oracle on a small fixture. Build a context from
// plain `RepoFile`s with `testContext(files)` from `./test-context.js` (real package/layering/graph derivation, no fakes).
import type { LayerEdge, LayeringResult, MeasuredItem, PackageGraph } from "../dtos.js";
import type { FrameworkProbe } from "../extract-frameworks.js";
import type { ExampleKind } from "../render-claim.js";
import type { PackageImport, WorkspacePackage } from "../workspace-packages.js";
import type { RepoView } from "./repo-view.js";

export type MeasureStatus = "experimental" | "released";

export interface MeasureContext {
  readonly view: RepoView;
  /** Workspace package roots (manifest globs). */
  readonly units: ReadonlySet<string>;
  readonly workspacePackages: readonly WorkspacePackage[];
  /** Distinct package-to-package imports with entry/deep classification. */
  readonly workspaceImports: readonly PackageImport[];
  readonly packageEdges: readonly LayerEdge[];
  readonly packageLayering: LayeringResult;
  readonly layerLayering: LayeringResult;
  readonly packageGraph: PackageGraph;
  /** Items already measured by the modules named in `needs`, keyed by module id (empty for a module with no `needs`). */
  readonly earlier: ReadonlyMap<string, readonly MeasuredItem[]>;
}

export interface ClaimTemplate {
  /** The exact item id, or a RegExp whose first capture group is the (repo-derived) tail. Exact ids win over patterns. */
  readonly match: string | RegExp;
  readonly kind: string;
  /** Fixed per-kind title shown in the profile. */
  readonly title: string;
  readonly subject: string | ((tail: string) => string);
  readonly rest: string | ((tail: string) => string);
  readonly exampleKind: ExampleKind;
  readonly nonDiscoverable: boolean;
  readonly packageScoped?: boolean;
  readonly presenceFloor?: number;
  /** Same-fact key: two claims with the same key state one fact over two populations, so assembly keeps only the built-in family's (T5). */
  readonly sameFact?: (tail: string) => string;
  /** True when the captured tail restates the directory or file name it was measured in (`shared.ts` `restatesDirectoryName`): the sentence is dropped (`restates_directory_name`), the item stays evidence for the pattern engine. Generic; never names a suffix. */
  readonly vacuousTail?: (tail: string) => boolean;
}

export interface MeasureModule {
  readonly id: string;
  readonly family: string;
  readonly languages: readonly string[];
  readonly readPaths?: RegExp;
  readonly status: MeasureStatus;
  readonly maxItems: number;
  readonly needs?: readonly string[];
  measure(ctx: MeasureContext): MeasuredItem[];
  readonly templates: readonly ClaimTemplate[];
  readonly frameworkProbes?: readonly FrameworkProbe[];
}

/** The template for an item id (exact ids first, then patterns in array order) and the captured tail ("" for an exact match). */
export function findTemplate(templates: readonly ClaimTemplate[], id: string): { template: ClaimTemplate; tail: string } | undefined {
  for (const t of templates) if (t.match === id) return { template: t, tail: "" };
  for (const t of templates) {
    if (typeof t.match === "string") continue;
    const m = new RegExp(t.match.source, t.match.flags.replace(/[gy]/g, "")).exec(id);
    if (m) return { template: t, tail: m[1] ?? "" };
  }
  return undefined;
}

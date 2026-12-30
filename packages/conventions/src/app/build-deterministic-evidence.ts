// Deterministic evidence stage (PRD R1-R4, R18, R30; plan Phase 1). Reads one container through
// indexing's public ports, parses off the event loop, resolves import edges, and returns frameworks,
// layering and candidate idioms. NO LLM port exists in `deps` and conventions' module edges forbid
// llm-provider, so R4 holds structurally (the unit test also records zero ChatModel calls).
import type { CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "@knowhow/code-analysis";
import type { CodeContainerFileMetadata, CodeContainerReader, CodeContainerScope, ContextDefaults, OffLoopCodeParser } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import {
  BATCH_BYTES,
  BATCH_FILES,
  MAX_FILES,
  MAX_ITEMS_PER_LEGACY_MODULE,
  MAX_MEASURED_ITEMS,
  MAX_TOTAL_BYTES,
  PARSE_TIMEOUT_MICROS,
  STAGE_TIMEOUT_MS,
  type SkippedTooLarge,
} from "../domain/caps.js";
import type { CandidateIdiom, EvidenceFile, FrameworkEvidence, LayeringResult, LayerEdge, MeasuredItem, PackageGraph, RepoFile } from "../domain/dtos.js";
import {
  measureCompositionRoot,
  measureConfigNamespacing,
  measureDataOwnership,
  measureFileConventions,
  measureInterfacePlacement,
  measureTestConventions,
} from "../domain/extract-measured.js";
import { extractFrameworks } from "../domain/extract-frameworks.js";
import { groupStructuralIdioms, type AnalyzedFile } from "../domain/group-structural-idioms.js";
import { computeLayering, isTestPath, layerOf, packageRootsFrom } from "../domain/layering.js";
import type { RuleSourceClass, RuleUnit } from "../domain/dtos.js";
import { classOf, RULE_SOURCE_PATHS } from "../domain/rules/classes.js";
import { pathKeyOf } from "../domain/rules/normalise.js";
import { harvestRules, type HarvestResult } from "../domain/rules/harvest.js";
import { verifyRules } from "../domain/rules/verify.js";
import { MEASURE_MODULES } from "../domain/measure/registry.js";
import type { MeasureModule } from "../domain/measure/module.js";
import { buildRepoView } from "../domain/measure/repo-view.js";
import { NOOP_METRICS, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { mergeRedactionCounts, redact, type RedactionCounts } from "../domain/redaction.js";
import { MANIFEST_OR_CONFIG } from "../domain/manifest-paths.js";
import { isSensitivePath } from "../domain/sensitive-names.js";
import { skippedWhole, unverifiableUnread } from "../domain/skip-whole.js";
import { classifyPackageImports, computePackageGraph, measureImportBoundary, packageEdgesFrom, unitOf, unitRootsFrom, workspacePackagesFrom, type WorkspacePackage } from "../domain/workspace-packages.js";

import { combineGroups, ItemTally, runMeasureModules, toGroup, type MeasureGroup } from "./run-measure-modules.js";

export interface EvidenceBundle {
  frameworks: FrameworkEvidence[];
  packageLayering: LayeringResult;
  layerLayering: LayeringResult;
  /** Package dependency graph from workspace-name and relative imports, with cycles. */
  packageGraph: PackageGraph;
  /** Generic measured conventions, each "N of M units" (see `MeasuredItem`). */
  measured: MeasuredItem[];
  idioms: CandidateIdiom[];
  /** Sourced-rule candidates (plan-conventions-sourced-rules.md). Present ONLY when `rules.enabled`; absent otherwise, so a flag-off bundle is unchanged. */
  ruleCandidates?: RuleUnit[];
  /** Content-free harvest counts, present with `ruleCandidates`. */
  rulesHarvest?: Pick<HarvestResult, "abstained" | "grammarExcluded" | "sources" | "failedClasses">;
  /**
   * Per-path state for `SyncRules` (R12), present with `ruleCandidates`. `skippedPathKeys`: opaque keys (`pathKeyOf`, never a path) of rule-source files removed before the harvest by the one skip verdict
   * (a secret now, or a sensitive name), whose stored rules must leave the published set. `unfinishedPaths`: files not read or not harvested in full, whose
   * stored rules must be kept as they are. Used only to compare against stored rows; never logged, stored or published.
   */
  ruleSources?: { skippedPathKeys: string[]; unfinishedPaths: string[] };
  contextDefaults: ContextDefaults | null;
  stats: {
    filesConsidered: number;
    filesRead: number;
    filesParsed: number;
    filesFailed: number;
    /** The file cap cut the list. */
    truncated: boolean;
    skipped: SkippedTooLarge[];
    redactions: RedactionCounts;
  };
}

/** The bundle plus the in-memory inputs it was built from (content included): for offline analysis and the pattern catalog, never stored or published. */
export interface EvidenceCollection {
  bundle: EvidenceBundle;
  files: RepoFile[];
  units: Set<string>;
  workspacePackages: WorkspacePackage[];
}

export interface BuildDeterministicEvidenceDeps {
  reader: Pick<CodeContainerReader, "readMetadata" | "readContentBatch">;
  parser: OffLoopCodeParser;
  /** One per language family the deployment resolves; a language with none yields no edges. */
  resolvers: readonly CrossFileResolver[];
  log: StructuredLog;
  /** CONVENTIONS_DISABLED_ITEMS: exact item ids or `prefix*`, removed at this stage (legacy and registered items alike). Default none. */
  disabledItems?: readonly string[];
  /** Run modules whose status is `experimental` too (the operator CLI's `--include-experimental`, used by evaluation). Default false. */
  includeExperimental?: boolean;
  /** The registered measure modules; default the registry's. A test injects its own. */
  modules?: readonly MeasureModule[];
  /** CONVENTIONS_RULES_ENABLED. Off or absent: no read-set widening, no harvest, no new bundle fields. `includeExperimental` is harvest's (classes start experimental). */
  rules?: { enabled: boolean; includeExperimental?: boolean; disabledClasses?: readonly RuleSourceClass[] };
  /** `conventions_items_total{family,disposition}`. Default no-op. */
  metrics?: ConventionsMetrics;
}

const PARSEABLE_LANGUAGES = new Set(["typescript", "javascript", "php", "go", "python", "java", "kotlin"]);

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export class BuildDeterministicEvidence {
  constructor(private readonly deps: BuildDeterministicEvidenceDeps) {}

  async execute(scope: CodeContainerScope): Promise<EvidenceBundle> {
    return (await this.collect(scope)).bundle;
  }

  collect(scope: CodeContainerScope): Promise<EvidenceCollection> {
    return withTimeout(this.run(scope), STAGE_TIMEOUT_MS, "conventions evidence");
  }

  private async run(scope: CodeContainerScope): Promise<EvidenceCollection> {
    const { reader, parser, log } = this.deps;
    const skipped: SkippedTooLarge[] = [];
    const disabledItems = this.deps.disabledItems ?? [];
    // Modules that run this time: released ones, plus experimental ones when evaluation asks. Their `readPaths` are the only read-set seam
    // (MANIFEST_OR_CONFIG and ShouldRegenerate's manifest trigger are untouched).
    const allModules = this.deps.modules ?? MEASURE_MODULES;
    const active = allModules.filter((m) => m.status === "released" || this.deps.includeExperimental === true);
    const extraReads = active.flatMap((m) => (m.readPaths ? [m.readPaths] : []));
    const rulesOn = this.deps.rules?.enabled === true;
    const isExtraRead = (path: string): boolean => (rulesOn && RULE_SOURCE_PATHS.test(path)) || extraReads.some((re) => new RegExp(re.source, re.flags.replace(/[gy]/g, "")).test(path));

    const metadata = await reader.readMetadata(scope, MAX_FILES);
    // Defence in depth over the reader's SQL exclusions: a secret-bearing name is never read at all (R18).
    let files = metadata.files.filter((f) => !isSensitivePath(f.path)).sort(byPath);
    const skippedRulePaths = new Set(metadata.files.filter((f) => isSensitivePath(f.path) && classOf(f.path) !== null).map((f) => f.path));
    if (metadata.truncated) skipped.push({ outcome: "skipped_too_large", subject: "container", reason: "files" });

    const wanted = files.filter((f) => MANIFEST_OR_CONFIG.test(f.path) || PARSEABLE_LANGUAGES.has(f.language) || f.path.endsWith(".sql") || isExtraRead(f.path));
    const contentByID = new Map<string, string>();
    let totalBytes = 0;
    for (const batch of batches(wanted)) {
      if (totalBytes >= MAX_TOTAL_BYTES) {
        skipped.push({ outcome: "skipped_too_large", subject: "container", reason: "bytes" });
        break;
      }
      const result = await reader.readContentBatch(scope, batch.map((f) => f.sourceID), BATCH_BYTES);
      for (const file of result.files) {
        contentByID.set(file.sourceID, file.content);
        totalBytes += Buffer.byteLength(file.content, "utf8");
      }
      if (result.omittedSourceIDs.length > 0) skipped.push({ outcome: "skipped_too_large", subject: "container", reason: "batch" });
    }

    // One skip verdict for every stage (skip-whole.ts): a flagged file is removed from the list AND its content dropped before any
    // extractor, probe, resolver or view sees it, so not even its path can surface.
    const wantedIDs = new Set(wanted.map((f) => f.sourceID));
    const flagged = new Set(
      files.filter((f) => skippedWhole(f.path, contentByID.get(f.sourceID)) || (wantedIDs.has(f.sourceID) && !contentByID.has(f.sourceID) && unverifiableUnread(f.path))).map((f) => f.sourceID),
    );
    if (flagged.size > 0) {
      for (const f of files) if (flagged.has(f.sourceID) && classOf(f.path) !== null) skippedRulePaths.add(f.path);
      files = files.filter((f) => !flagged.has(f.sourceID));
      for (const id of flagged) contentByID.delete(id);
      log.event("conventions.skipped_whole", { repo: scope.repo, branch: scope.branch, count: flagged.size });
    }

    const evidenceFiles: EvidenceFile[] = files.map((f) => {
      const content = MANIFEST_OR_CONFIG.test(f.path) || isExtraRead(f.path) ? contentByID.get(f.sourceID) : undefined;
      return content === undefined ? { path: f.path, language: f.language } : { path: f.path, language: f.language, content };
    });
    const framework = extractFrameworks(evidenceFiles, active.flatMap((m) => m.frameworkProbes ?? []));
    skipped.push(...framework.skipped);

    const sources = files.filter((f) => PARSEABLE_LANGUAGES.has(f.language) && contentByID.has(f.sourceID));
    const parse = await parser.parseFiles(
      sources.map((f) => ({ sourceID: f.sourceID, content: contentByID.get(f.sourceID)!, language: f.language, path: f.path, repo: scope.repo, branch: scope.branch })),
      PARSE_TIMEOUT_MICROS,
    );
    const pathByID = new Map(files.map((f) => [f.sourceID, f] as const));
    const analyzed: AnalyzedFile[] = parse.parsed.flatMap((p) => {
      const file = pathByID.get(p.sourceID);
      return file ? [{ path: file.path, analysis: p.analysis }] : [];
    });

    const edges = await this.resolveEdges(scope, sources, files, parse.parsed, contentByID);
    const roots = packageRootsFrom(files.map((f) => f.path));

    // Every file the measured extractors see: content where it was read, analysis where it parsed.
    const analysisByPath = new Map(analyzed.map((a) => [a.path, a.analysis] as const));
    const repoFiles: RepoFile[] = files.map((f) => {
      const content = contentByID.get(f.sourceID);
      const analysis = analysisByPath.get(f.path);
      return { path: f.path, language: f.language, ...(content !== undefined ? { content } : {}), ...(analysis ? { analysis } : {}) };
    });
    // Units are workspace packages (manifest globs), not directory guesses: the repo root and stray top-level
    // directories (reports/, laws/) own no package-level evidence.
    const units = unitRootsFrom(repoFiles);
    const workspacePackages = workspacePackagesFrom(repoFiles);
    const workspaceImports = classifyPackageImports(repoFiles, units, workspacePackages);
    const packageEdges: LayerEdge[] = packageEdgesFrom(workspaceImports);
    const layerEdges: LayerEdge[] = [];
    for (const edge of edges) {
      if (isTestPath(edge.fromPath) || isTestPath(edge.toPath)) continue;
      const pkgFrom = unitOf(edge.fromPath, units);
      const pkgTo = unitOf(edge.toPath, units);
      if (pkgFrom === null || pkgTo === null) continue;
      // Package level is file -> package, merged with the specifier edges (resolver edges catch path aliases).
      packageEdges.push({ fromPath: edge.fromPath, toPath: pkgTo, from: pkgFrom, to: pkgTo });
      // Layers are compared only inside one package, so `domain` of package X is not `domain` of Y.
      if (pkgFrom === pkgTo) layerEdges.push({ ...edge, from: layerOf(edge.fromPath, pkgFrom), to: layerOf(edge.toPath, pkgTo) });
    }
    const redactions: RedactionCounts = { ...framework.redactions };
    const packageLayering = computeLayering(packageEdges);
    const layerLayering = computeLayering(layerEdges);
    const packageGraph = computePackageGraph(packageEdges, units.size);
    // One group per built-in extractor (each cut to its own quota) and one per registered module; see run-measure-modules.ts.
    const tally = new ItemTally();
    const legacy: [string, MeasuredItem[]][] = [
      ["legacy-import-boundary", measureImportBoundary(workspaceImports)],
      ["legacy-data", measureDataOwnership(repoFiles, units)],
      ["legacy-config", measureConfigNamespacing(repoFiles, units)],
      ["legacy-interface", measureInterfacePlacement(repoFiles, units, workspacePackages)],
      ["legacy-compose", measureCompositionRoot(repoFiles, units, workspacePackages)],
      ["legacy-file-conventions", measureFileConventions(repoFiles, units)],
      ["legacy-test", measureTestConventions(repoFiles)],
    ];
    const groups: MeasureGroup[] = legacy.map(([id, items]) => toGroup(id, items, MAX_ITEMS_PER_LEGACY_MODULE, disabledItems, tally));
    groups.push(
      ...runMeasureModules({
        modules: allModules,
        ctx: { view: buildRepoView(repoFiles, units), units, workspacePackages, workspaceImports, packageEdges, packageLayering, layerLayering, packageGraph },
        includeExperimental: this.deps.includeExperimental === true,
        disabledItems,
        log,
        scope: { repo: scope.repo, branch: scope.branch },
        tally,
      }),
    );
    const measured = combineGroups(groups, MAX_MEASURED_ITEMS, tally).map((m) => redactExamples(m, redactions, skipped));
    tally.flush(this.deps.metrics ?? NOOP_METRICS);

    // Rules harvest runs on the files that survived the one skip verdict above; a failure never fails the profile (R26).
    let rules: Pick<EvidenceBundle, "ruleCandidates" | "rulesHarvest" | "ruleSources"> = {};
    if (rulesOn) {
      try {
        const h = harvestRules(repoFiles, { includeExperimental: this.deps.rules?.includeExperimental === true, disabledClasses: this.deps.rules?.disabledClasses ?? [] });
        // Phase 2: evidence and applicability. A verifier failure falls to the catch below, so a rule is never published unverified.
        const v = verifyRules(h.units, repoFiles);
        const abstained: HarvestResult["abstained"] = {};
        for (const [cls, reasons] of [...Object.entries(h.abstained), ...Object.entries(v.abstained)] as [RuleSourceClass, Record<string, number>][]) {
          const into = (abstained[cls] ??= {}) as Record<string, number>;
          for (const [reason, n] of Object.entries(reasons)) into[reason] = (into[reason] ?? 0) + n;
        }
        const unread = files.filter((f) => classOf(f.path) !== null && !contentByID.has(f.sourceID)).map((f) => f.path);
        rules = {
          ruleCandidates: v.rules,
          rulesHarvest: { abstained, grammarExcluded: h.grammarExcluded, sources: h.sources, failedClasses: h.failedClasses },
          ruleSources: { skippedPathKeys: [...skippedRulePaths].map(pathKeyOf).sort(), unfinishedPaths: [...new Set([...h.unfinishedPaths, ...unread])].sort() },
        };
        log.event("conventions.rules_harvest", { repo: scope.repo, branch: scope.branch, units: v.rules.length, failedClasses: h.failedClasses.length });
      } catch (error) {
        log.event("conventions.rules_class_failed", { repo: scope.repo, branch: scope.branch, error: error instanceof Error ? error.name : "unknown" });
      }
    }

    const bundle: EvidenceBundle = {
      ...rules,
      frameworks: framework.frameworks,
      packageLayering,
      layerLayering,
      packageGraph,
      measured,
      idioms: groupStructuralIdioms(analyzed, roots),
      contextDefaults: metadata.contextDefaults,
      stats: {
        filesConsidered: metadata.includedFileCount,
        filesRead: contentByID.size,
        filesParsed: parse.parsed.length,
        filesFailed: parse.failed.length,
        truncated: metadata.truncated,
        skipped,
        redactions,
      },
    };
    for (const s of skipped) log.event("conventions.skipped_too_large", { repo: scope.repo, branch: scope.branch, subject: s.subject, reason: s.reason });
    if (Object.keys(redactions).length > 0) {
      log.event("conventions.redactions", { repo: scope.repo, branch: scope.branch, counts: redactions });
    }
    return { bundle, files: repoFiles, units, workspacePackages };
  }

  private async resolveEdges(
    scope: CodeContainerScope,
    sources: readonly CodeContainerFileMetadata[],
    allFiles: readonly CodeContainerFileMetadata[],
    parsed: readonly { sourceID: string; analysis: { imports: { importedName: string; fromModule: string; usedBy: string[] }[] } }[],
    contentByID: ReadonlyMap<string, string>,
  ): Promise<{ fromPath: string; toPath: string }[]> {
    const fileByID = new Map(sources.map((f) => [f.sourceID, f] as const));
    const importsByLanguage = new Map<string, UnresolvedImport[]>();
    for (const p of parsed) {
      const file = fileByID.get(p.sourceID);
      if (!file) continue;
      // The resolver skips an import no symbol is recorded as using (type-only imports, uses inside
      // methods), which would undercount layering; a file-level name keeps those as file-to-file edges.
      // Also the documentSourceID: the resolvers derive repo/branch from `${repo}:${branch}:${path}`.
      const fileLevelName = `${scope.repo}:${scope.branch}:${file.path}`;
      for (const imp of p.analysis.imports) {
        const list = importsByLanguage.get(file.language) ?? [];
        list.push({ documentSourceID: fileLevelName, path: file.path, language: file.language, importedName: imp.importedName, fromModule: stripJsExtension(imp.fromModule), usedBy: imp.usedBy.length > 0 ? imp.usedBy : [fileLevelName] });
        importsByLanguage.set(file.language, list);
      }
    }
    // Every file read (sources plus manifests such as tsconfig.json, which path aliases come from).
    const repoFiles = allFiles.flatMap((f) => (contentByID.has(f.sourceID) ? [{ path: f.path, language: f.language, content: contentByID.get(f.sourceID)! }] : []));
    const prefix = `${scope.repo}:${scope.branch}:`;
    const out = new Map<string, { fromPath: string; toPath: string }>();
    for (const language of [...importsByLanguage.keys()].sort()) {
      const resolver = this.deps.resolvers.find((r) => r.supports(language));
      if (!resolver) continue;
      let resolved: ResolvedImportEdge[];
      try {
        resolved = await resolver.resolve(importsByLanguage.get(language) ?? [], repoFiles, []);
      } catch (error) {
        this.deps.log.event("conventions.resolve_failed", { repo: scope.repo, branch: scope.branch, language, error: error instanceof Error ? error.name : "unknown" });
        continue; // one language failing must not lose the others' edges
      }
      for (const edge of resolved) {
        // Cross-container targets (not under this repo:branch) are outside this container's layering.
        if (!edge.toPath.startsWith(prefix) || !edge.fromQualifiedName.startsWith(prefix)) continue;
        const fromPath = edge.fromQualifiedName.slice(prefix.length).split("#")[0]!;
        const toPath = edge.toPath.slice(prefix.length).split("#")[0]!;
        out.set(`${fromPath}\0${toPath}`, { fromPath, toPath });
      }
    }
    return [...out.values()];
  }
}

/** Examples are repo-derived text, so they pass redaction (R30) like every other content-derived evidence. */
function redactExamples(m: MeasuredItem, counts: RedactionCounts, skipped: SkippedTooLarge[]): MeasuredItem {
  const examples: string[] = [];
  for (const ex of m.examples) {
    const r = redact(ex, m.id);
    if (r.status === "skipped_too_large") {
      skipped.push({ outcome: r.outcome, subject: r.subject, reason: r.reason });
      continue;
    }
    mergeRedactionCounts(counts, r.redactions);
    examples.push(r.text.slice(0, 200));
  }
  return { ...m, examples };
}

// NodeNext repos import `./x.js` for `x.ts`; the TypeScript resolver appends extensions but never maps `.js`
// to `.ts`, so every such local import goes unresolved (spike finding, plan Phase 1). Stripping it here
// is the conventions-side workaround; fixing the resolver itself is a code-analysis follow-up.
function stripJsExtension(specifier: string): string {
  return specifier.startsWith(".") ? specifier.replace(/\.(m|c)?jsx?$/, "") : specifier;
}

function* batches(files: readonly CodeContainerFileMetadata[]): Generator<CodeContainerFileMetadata[]> {
  for (let i = 0; i < files.length; i += BATCH_FILES) yield files.slice(i, i + BATCH_FILES);
}

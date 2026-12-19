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
import type { StructuredLog } from "../domain/ports.js";
import { mergeRedactionCounts, redact, type RedactionCounts } from "../domain/redaction.js";
import { MANIFEST_OR_CONFIG } from "../domain/manifest-paths.js";
import { isSensitivePath } from "../domain/sensitive-names.js";
import { classifyPackageImports, computePackageGraph, measureImportBoundary, packageEdgesFrom, unitOf, unitRootsFrom, workspacePackagesFrom, type WorkspacePackage } from "../domain/workspace-packages.js";

/** Measured items kept per bundle (sorted by id first, so the cut is deterministic). */
const MAX_MEASURED_ITEMS = 300;

export interface EvidenceBundle {
  frameworks: FrameworkEvidence[];
  packageLayering: LayeringResult;
  layerLayering: LayeringResult;
  /** Package dependency graph from workspace-name and relative imports, with cycles. */
  packageGraph: PackageGraph;
  /** Generic measured conventions, each "N of M units" (see `MeasuredItem`). */
  measured: MeasuredItem[];
  idioms: CandidateIdiom[];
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

    const metadata = await reader.readMetadata(scope, MAX_FILES);
    // Defence in depth over the reader's SQL exclusions: a secret-bearing name is never read at all (R18).
    const files = metadata.files.filter((f) => !isSensitivePath(f.path)).sort(byPath);
    if (metadata.truncated) skipped.push({ outcome: "skipped_too_large", subject: "container", reason: "files" });

    const wanted = files.filter((f) => MANIFEST_OR_CONFIG.test(f.path) || PARSEABLE_LANGUAGES.has(f.language) || f.path.endsWith(".sql"));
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

    const evidenceFiles: EvidenceFile[] = files.map((f) => {
      const content = MANIFEST_OR_CONFIG.test(f.path) ? contentByID.get(f.sourceID) : undefined;
      return content === undefined ? { path: f.path, language: f.language } : { path: f.path, language: f.language, content };
    });
    const framework = extractFrameworks(evidenceFiles);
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
    const measured = [
      ...measureImportBoundary(workspaceImports),
      ...measureDataOwnership(repoFiles, units),
      ...measureConfigNamespacing(repoFiles, units),
      ...measureInterfacePlacement(repoFiles, units, workspacePackages),
      ...measureCompositionRoot(repoFiles, units, workspacePackages),
      ...measureFileConventions(repoFiles, units),
      ...measureTestConventions(repoFiles),
    ]
      .filter((m) => m.denominator > 0) // "0 of 0" supports no claim at all
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, MAX_MEASURED_ITEMS)
      .map((m) => redactExamples(m, redactions, skipped));

    const bundle: EvidenceBundle = {
      frameworks: framework.frameworks,
      packageLayering: computeLayering(packageEdges),
      layerLayering: computeLayering(layerEdges),
      packageGraph: computePackageGraph(packageEdges, units.size),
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
        resolved = await resolver.resolve(importsByLanguage.get(language)!, repoFiles, []);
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

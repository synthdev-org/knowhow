// CrossFileResolver for Kotlin — docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM
// cluster). Identical resolution shape to `JavaCrossFileResolver` (both share
// `jvm-classpath-shared.ts`'s package-bucket logic, spanning both languages for real JVM interop)
// — see that file's own header comment and `JavaCrossFileResolver`'s for this cluster's resolved
// design decision and stated scope reductions. This class exists separately (rather than one
// resolver handling both languages) only because `CrossFileResolver.supports(language)` is
// per-language by the port's own contract, and `resolve-cross-file-edges.ts` dispatches
// `UnresolvedImport[]` to a resolver already grouped by `language`.

import type { CodeFileAnalysis } from "../domain/dtos.js";
import type {
  CodeParser,
  CrossContainerCandidate,
  CrossFileResolver,
  ResolvedImportEdge,
  UnresolvedImport,
} from "../domain/ports.js";

import { repoBranchOf } from "./cross-file-resolver-shared.js";
import {
  DEFAULT_MAX_MANIFEST_BYTES,
  buildJvmPackageBuckets,
  extractJvmDeclaredDependencies,
  resolveJvmSymbolInBucket,
  type DependencyCoordinate,
  type ManifestExtractionEvent,
} from "./jvm-classpath-shared.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

export interface KotlinCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
  /** Size cap applied to `pom.xml`/`build.gradle(.kts)` before either the safe XML parser or the
   *  regex extractor ever sees the content. Defaults to 5MB. */
  maxManifestBytes?: number;
  /** Fired for a manifest-security event (`manifest-xxe-rejected` / `manifest-size-exceeded`).
   *  Defaults to a no-op; the composition root wires real logging. */
  onManifestEvent?: (event: ManifestExtractionEvent) => void;
}

export class KotlinCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onManifestEvent: (event: ManifestExtractionEvent) => void;

  constructor(options: KotlinCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onManifestEvent = options.onManifestEvent ?? (() => {});
  }

  supports(language: string): boolean {
    return language === "kotlin";
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors every other resolver's own `preload` convention.
   *  Preloads BOTH "kotlin" and "java" grammars — see `JavaCrossFileResolver.preload`'s own doc
   *  comment for why (real JVM interop; a package bucket can span both languages). */
  async preload(): Promise<void> {
    await Promise.all([this.codeParser.preloadLanguage?.("kotlin"), this.codeParser.preloadLanguage?.("java")]);
  }

  /** See `JavaCrossFileResolver.extractDeclaredDependencies`'s own doc comment — identical
   *  contract, shared implementation via `jvm-classpath-shared.ts`. */
  extractDeclaredDependencies(repoFiles: RepoFile[]): DependencyCoordinate[] {
    return extractJvmDeclaredDependencies(repoFiles, this.onManifestEvent, this.maxManifestBytes);
  }

  // `crossContainerCandidates` (Decision 16, docs/plans/plan-workstream-d.md Phase 1) is
  // accepted for signature uniformity across every CrossFileResolver implementer and ignored
  // here — Java/Kotlin cross-container matching is out of this plan's own language scope (see
  // spec-code-ast-analysis.md's Non-goals; docs/plans/plan-workstream-d.md only touches the four
  // Tier 1 resolvers).
  async resolve(
    imports: UnresolvedImport[],
    repoFiles: RepoFile[],
    _crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]> {
    this.extractDeclaredDependencies(repoFiles);

    const buckets = buildJvmPackageBuckets(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    const edges: ResolvedImportEdge[] = [];

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue;

      const lastDot = imp.fromModule.lastIndexOf(".");
      if (lastDot === -1) continue;
      const packageId = imp.fromModule.slice(0, lastDot);
      const className = imp.fromModule.slice(lastDot + 1);

      const bucketFiles = buckets.get(packageId);
      if (!bucketFiles || bucketFiles.length === 0) continue;

      const { repo, branch } = repoBranchOf(imp);
      const { toPath, toQualifiedName } = resolveJvmSymbolInBucket(className, bucketFiles, repo, branch, targetAnalysisCache, this.codeParser, this.timeoutMicros);

      for (const fromQualifiedName of imp.usedBy) {
        edges.push({ fromQualifiedName, toQualifiedName, toPath, toModule: imp.fromModule });
      }
    }
    return edges;
  }
}

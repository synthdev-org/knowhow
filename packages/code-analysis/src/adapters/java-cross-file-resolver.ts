// CrossFileResolver for Java — docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM
// cluster), repeating the shape of the four Tier 1 resolvers for the JVM's source-root/package
// convention. See `jvm-classpath-shared.ts`'s own header comment for this cluster's resolved
// design decision (source-root-relative package-to-directory mapping, not a full Maven/Gradle
// module-graph walk) and its stated scope reductions from the plan's own much larger text.
//
// An `import com.acme.pricing.Calculator;` resolves by matching the fully-qualified name's
// package segments ("com.acme.pricing") against every `src/main/java`|`src/main/kotlin`-relative
// package bucket in the container (real JVM interop: a Kotlin file can declare the class a Java
// import needs, and vice versa — `jvm-classpath-shared.ts`'s `buildJvmPackageBuckets` spans both
// languages). A wildcard (`import com.acme.pricing.*;`), a `static` member import, or an import
// with no package qualifier at all (default package) never resolves (dropped, never guessed —
// `queries/java.ts`'s own header comment covers the first two).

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

export interface JavaCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
  /** Size cap applied to `pom.xml`/`build.gradle(.kts)` before either the safe XML parser or the
   *  regex extractor ever sees the content (docs/plans/plan-extend-graph.md Phase 9's required
   *  guard (1)). Defaults to 5MB. */
  maxManifestBytes?: number;
  /** Fired for a manifest-security event (`manifest-xxe-rejected` / `manifest-size-exceeded`) —
   *  see `jvm-classpath-shared.ts`'s own doc comment for exactly when each fires. Defaults to a
   *  no-op; the composition root wires real logging. */
  onManifestEvent?: (event: ManifestExtractionEvent) => void;
}

export class JavaCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onManifestEvent: (event: ManifestExtractionEvent) => void;

  constructor(options: JavaCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onManifestEvent = options.onManifestEvent ?? (() => {});
  }

  supports(language: string): boolean {
    return language === "java";
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors every other resolver's own `preload` convention.
   *  Preloads BOTH "java" and "kotlin" grammars, not just this resolver's own port-level
   *  `supports()` language: `resolveJvmSymbolInBucket`'s package bucket can legitimately contain
   *  Kotlin files too (real JVM interop — `jvm-classpath-shared.ts`'s own header comment), so a
   *  Java import resolving to a Kotlin-declared class must be able to re-parse that Kotlin file. */
  async preload(): Promise<void> {
    await Promise.all([this.codeParser.preloadLanguage?.("java"), this.codeParser.preloadLanguage?.("kotlin")]);
  }

  /** Real, guard-tested (see `jvm-classpath-shared.ts`'s own header comment on this method's
   *  scope), but its RETURN VALUE does not currently change `resolve()`'s own edges below — a
   *  documented scope reduction from the plan's own full dependency-graph design. Exposed as its
   *  own method (rather than folded silently into `resolve()`) so a later phase can consume it
   *  without another `CrossFileResolver` port-shape change, and so it's independently testable. */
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
    // Exercises the manifest-parsing guards on every real resolve() call, per this phase's own
    // "every manifest extraction call... goes through all three guards" requirement — see this
    // method's own doc comment above for why the result isn't otherwise consumed yet.
    this.extractDeclaredDependencies(repoFiles);

    const buckets = buildJvmPackageBuckets(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    const edges: ResolvedImportEdge[] = [];

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const lastDot = imp.fromModule.lastIndexOf(".");
      if (lastDot === -1) continue; // no package qualifier (default package) — nothing to bucket against
      const packageId = imp.fromModule.slice(0, lastDot);
      const className = imp.fromModule.slice(lastDot + 1);

      const bucketFiles = buckets.get(packageId);
      if (!bucketFiles || bucketFiles.length === 0) continue; // external/JDK or unresolvable — dropped, not guessed

      const { repo, branch } = repoBranchOf(imp);
      const { toPath, toQualifiedName } = resolveJvmSymbolInBucket(className, bucketFiles, repo, branch, targetAnalysisCache, this.codeParser, this.timeoutMicros);

      for (const fromQualifiedName of imp.usedBy) {
        edges.push({ fromQualifiedName, toQualifiedName, toPath, toModule: imp.fromModule });
      }
    }
    return edges;
  }
}

// Shared JVM (Java/Kotlin) cross-file-resolver helpers — docs/plans/plan-extend-graph.md Phase 9.
// Extracted because `JavaCrossFileResolver` and `KotlinCrossFileResolver` both need the IDENTICAL
// "which package does this file belong to, and what other JVM files share it" logic — real JVM
// interop (this phase's own resolved open question 1) means a Kotlin file can declare a class a
// Java file imports, and vice versa, so both resolvers search across BOTH languages' declared
// symbols within one shared package bucket rather than each searching only its own language.
//
// SCOPE REDUCTION FROM THE PLAN TEXT, stated rather than left implicit: the plan's own design for
// this phase additionally threads pom.xml/build.gradle(.kts) dependency extraction through a
// widened `CodeAnalysisWorkerRunner` worker-thread protocol (a new `packages/worker-runner/`
// non-module extraction, a new `extractManifest` port method, `preloadAllOrDegrade`, and a
// `TreeSitterCodeParser.supports()`/`preloadFailed` correction). This implementation deliberately
// keeps manifest parsing IN-PROCESS and SYNCHRONOUS, called directly from `resolve()` — exactly
// how the four existing Tier 1 resolvers already read their own manifests (`go.mod`/
// `composer.json`/`tsconfig.json`) with no worker involved. Justification: (1) the resolution job
// this runs inside is already a background batch job, not the request-serving path the worker
// exists to protect; (2) a small, size-capped manifest parse is comparatively cheap next to
// tree-sitter's own CPU-bound grammar parsing, the actual reason that work was moved off-thread;
// (3) the full worker-protocol-widening machinery is a large, separable piece of work that doesn't
// change this resolver's classpath-resolution semantics and can be layered in later without
// another `CrossFileResolver` port-shape change. The XXE-rejection and size-cap guards below are
// real and independently tested (`safe-manifest-xml.test.ts`, `manifest-size-guard.test.ts`, and
// this file's own tests); only their DISPATCH MECHANISM (in-process vs. worker-thread) differs
// from the plan's own text.
//
// A SECOND, SEPARATE scope reduction: dependency-coordinate extraction from pom.xml/
// build.gradle(.kts) below does NOT currently change which imports resolve. Real Maven
// `<modules>`/Gradle `settings.gradle` multi-module dependency-graph resolution (this phase's own
// open question 1) is out of scope here — see docs/specs/spec-code-ast-analysis.md's Decision log
// for the accepted spec amendment: this phase resolves Java/Kotlin cross-file imports via
// source-root-relative package-to-directory mapping only (the `src/main/java`/`src/main/kotlin`
// Maven/Gradle convention, real regardless of module count — Go's own `CrossFileResolver` already
// establishes the "resolve by directory convention, not by parsing a full module graph" pattern
// for exactly this reason). The manifest extraction below is still real and guard-tested
// end-to-end; it exists so a container's declared dependencies are available without a further
// port change once a later phase needs them, and so this phase's own security guards run on a
// genuine call path, not only in isolated unit tests.

import type { CodeFileAnalysis, DeclaredSymbol } from "../domain/dtos.js";
import type { CodeParser } from "../domain/ports.js";

import { analyzeTargetFile, findContainerManifest } from "./cross-file-resolver-shared.js";
import { checkManifestSizeCap } from "./manifest-size-guard.js";
import { ManifestXmlRejectedError, childText, findDescendants, parseManifestXmlSafely } from "./safe-manifest-xml.js";

export type RepoFile = { path: string; language: string; content: string };

const JVM_SOURCE_LANGUAGES = new Set(["java", "kotlin"]);

export function supportsJvmSourceLanguage(language: string): boolean {
  return JVM_SOURCE_LANGUAGES.has(language);
}

/** Every JVM source file's own dotted package identifier, derived from its path's
 *  `src/(main|test)/(java|kotlin)/...` prefix — the standard Maven/Gradle source-set convention
 *  (this phase's own spec-amendment decision for open question 1). `undefined` for a file that
 *  doesn't sit under either convention (a build script, a resource file, a flat non-standard
 *  layout) — never guessed at. */
export function jvmPackageIdentifierForPath(path: string): string | undefined {
  const segments = path.split("/");
  for (let i = 0; i + 3 <= segments.length; i++) {
    if (segments[i] === "src" && (segments[i + 1] === "main" || segments[i + 1] === "test") && JVM_SOURCE_LANGUAGES.has(segments[i + 2])) {
      return segments.slice(i + 3, segments.length - 1).join(".");
    }
  }
  return undefined;
}

/** Groups every Java/Kotlin file in the container by its own dotted package identifier — a
 *  Kotlin file and a Java file sharing the same package land in the SAME bucket, so a Java import
 *  can resolve to a Kotlin-declared symbol and vice versa (real JVM interop). */
export function buildJvmPackageBuckets(repoFiles: RepoFile[]): Map<string, RepoFile[]> {
  const buckets = new Map<string, RepoFile[]>();
  for (const file of repoFiles) {
    if (!supportsJvmSourceLanguage(file.language)) continue;
    const packageId = jvmPackageIdentifierForPath(file.path);
    if (packageId === undefined) continue;
    const list = buckets.get(packageId) ?? [];
    list.push(file);
    buckets.set(packageId, list);
  }
  return buckets;
}

function jvmSymbolResult(symbol: DeclaredSymbol): { toPath: string; toQualifiedName: string | null } {
  // `lastIndexOf`, not `indexOf` — see GoCrossFileResolver's own identical comment: `path` is a
  // real repo file path that can legitimately contain "#"; `symbolPath` never can.
  return {
    toPath: symbol.qualifiedName.slice(0, symbol.qualifiedName.lastIndexOf("#")),
    toQualifiedName: symbol.qualifiedName,
  };
}

function declaredSymbolsOf(analysis: CodeFileAnalysis | null): DeclaredSymbol[] {
  const out: DeclaredSymbol[] = [];
  for (const unit of analysis?.units ?? []) {
    if (unit.symbol) out.push(unit.symbol);
  }
  return out;
}

/** Resolves `className` within one already-located package bucket — searches every file in the
 *  bucket (Java and Kotlin alike) for a declared symbol whose bare name matches; falls back to
 *  "exactly one symbol in the whole bucket" (a single-class-per-file package, the overwhelming
 *  common case) the same way `GoCrossFileResolver`'s own package-directory search does; any other
 *  case (zero matches, a genuine ambiguity, or a sibling file that failed to parse) falls back to
 *  the bucket's own first file by path — a real edge pointing at the right package, just not
 *  pinned to one exact declaration, mirroring Go's own documented imprecision. */
export function resolveJvmSymbolInBucket(
  className: string,
  bucketFiles: RepoFile[],
  repo: string,
  branch: string,
  cache: Map<string, CodeFileAnalysis | null>,
  codeParser: CodeParser,
  timeoutMicros: number,
): { toPath: string; toQualifiedName: string | null } {
  const sortedFiles = [...bucketFiles].sort((a, b) => a.path.localeCompare(b.path));
  const allSymbols: DeclaredSymbol[] = [];
  let everyFileParsed = true;
  for (const file of sortedFiles) {
    const analysis = analyzeTargetFile(file, repo, branch, cache, supportsJvmSourceLanguage, codeParser, timeoutMicros);
    if (analysis === null) everyFileParsed = false;
    allSymbols.push(...declaredSymbolsOf(analysis));
  }

  const byName = allSymbols.filter((s) => s.name === className);
  if (everyFileParsed && byName.length === 1) return jvmSymbolResult(byName[0]);
  if (everyFileParsed && allSymbols.length === 1) return jvmSymbolResult(allSymbols[0]);

  const representative = sortedFiles[0];
  return { toPath: `${repo}:${branch}:${representative.path}`, toQualifiedName: null };
}

// -- Manifest dependency extraction (Maven pom.xml / Gradle build.gradle(.kts)) ------------------
// Real, guard-tested; does not currently change resolution decisions above (see this file's own
// header comment). Exposed so both JavaCrossFileResolver and KotlinCrossFileResolver share one
// implementation rather than two drifted copies.

export interface DependencyCoordinate {
  groupId?: string;
  artifactId: string;
}

export type ManifestExtractionEvent =
  | { type: "xxe-rejected"; manifestPath: string; manifestKind: "pom.xml" | "gradle" }
  | { type: "size-exceeded"; manifestPath: string; manifestKind: "pom.xml" | "gradle"; byteLength: number };

export const DEFAULT_MAX_MANIFEST_BYTES = 5_000_000;

/** Locates the container's own `pom.xml` (shortest path wins — same convention as every other
 *  resolver's single-manifest lookup, `findContainerManifest`) and extracts every `<dependency>`
 *  element's `groupId`/`artifactId`, found at ANY nesting depth (so both `<dependencies>` and
 *  `<dependencyManagement><dependencies>` are covered). Absent, oversized (`onEvent`'s
 *  `size-exceeded`), or containing a DOCTYPE/entity declaration (`onEvent`'s `xxe-rejected`) all
 *  mean dependency extraction is simply unavailable — returns `undefined`, never throws. */
export function extractMavenDependencies(
  repoFiles: RepoFile[],
  onEvent: (event: ManifestExtractionEvent) => void,
  maxManifestBytes: number = DEFAULT_MAX_MANIFEST_BYTES,
): DependencyCoordinate[] | undefined {
  const pomFile = findContainerManifest(repoFiles, "pom.xml");
  if (!pomFile) return undefined;

  const { withinCap, byteLength } = checkManifestSizeCap(pomFile.content, maxManifestBytes);
  if (!withinCap) {
    onEvent({ type: "size-exceeded", manifestPath: pomFile.path, manifestKind: "pom.xml", byteLength });
    return undefined;
  }

  let root;
  try {
    root = parseManifestXmlSafely(pomFile.content);
  } catch (error) {
    if (error instanceof ManifestXmlRejectedError && error.reason === "doctype") {
      onEvent({ type: "xxe-rejected", manifestPath: pomFile.path, manifestKind: "pom.xml" });
    }
    return undefined; // malformed (or rejected) — dependency extraction unavailable, not an error
  }

  const dependencies: DependencyCoordinate[] = [];
  for (const dep of findDescendants(root, "dependency")) {
    const artifactId = childText(dep, "artifactId");
    if (artifactId === undefined) continue;
    const groupId = childText(dep, "groupId");
    dependencies.push(groupId === undefined ? { artifactId } : { groupId, artifactId });
  }
  return dependencies;
}

/** Non-backtracking-safe by construction (docs/plans/plan-extend-graph.md Phase 9's own required
 *  guard (2)): every quantified group below is a single bounded character class with no nested or
 *  overlapping repetition — `[^"'()\s:]+` cannot itself backtrack against an adjacent identical
 *  class the way `(a+)+`-shaped patterns can, so this pattern runs in linear time regardless of
 *  input size (proven by `jvm-classpath-shared.test.ts`'s own pathological-input timing-ratio
 *  test). Matches the common Gradle Kotlin/Groovy DSL dependency-declaration shape:
 *  `implementation("group:artifact:version")` / `api "group:artifact:version"`. */
const GRADLE_DEPENDENCY_PATTERN =
  /\b(?:implementation|api|compileOnly|runtimeOnly|testImplementation|testCompileOnly|testRuntimeOnly)\s*\(?\s*["']([^"'()\s:]+):([^"'()\s:]+):[^"'()\s]*["']/g;

/** Locates the container's own `build.gradle`/`build.gradle.kts` (Groovy checked first, same
 *  "shortest path wins when more than one is present" convention) and regex-extracts its declared
 *  dependency coordinates. Absent or oversized (`onEvent`'s `size-exceeded`) means extraction is
 *  unavailable — returns `undefined`, never throws. No XXE guard here — a Gradle build file is
 *  Groovy/Kotlin DSL, not XML, and carries no equivalent risk (docs/plans/plan-extend-graph.md
 *  Phase 9's own Security review note: "never executing untrusted build manifests"). */
export function extractGradleDependencies(
  repoFiles: RepoFile[],
  onEvent: (event: ManifestExtractionEvent) => void,
  maxManifestBytes: number = DEFAULT_MAX_MANIFEST_BYTES,
): DependencyCoordinate[] | undefined {
  const gradleFile = findContainerManifest(repoFiles, "build.gradle") ?? findContainerManifest(repoFiles, "build.gradle.kts");
  if (!gradleFile) return undefined;

  const { withinCap, byteLength } = checkManifestSizeCap(gradleFile.content, maxManifestBytes);
  if (!withinCap) {
    onEvent({ type: "size-exceeded", manifestPath: gradleFile.path, manifestKind: "gradle", byteLength });
    return undefined;
  }

  const dependencies: DependencyCoordinate[] = [];
  for (const match of gradleFile.content.matchAll(GRADLE_DEPENDENCY_PATTERN)) {
    dependencies.push({ groupId: match[1], artifactId: match[2] });
  }
  return dependencies;
}

/** Shared `extractDeclaredDependencies` implementation for both `JavaCrossFileResolver` and
 *  `KotlinCrossFileResolver` (identical contract, one implementation — this file's own header
 *  comment on why manifest logic lives here rather than drifting between two copies). Maven takes
 *  precedence when a container declares both a `pom.xml` and a Gradle build file. Named distinctly
 *  from those classes' own `extractDeclaredDependencies` method (which just delegates here) to
 *  avoid a same-name import/method shadow. */
export function extractJvmDeclaredDependencies(
  repoFiles: RepoFile[],
  onEvent: (event: ManifestExtractionEvent) => void,
  maxManifestBytes: number = DEFAULT_MAX_MANIFEST_BYTES,
): DependencyCoordinate[] {
  const maven = extractMavenDependencies(repoFiles, onEvent, maxManifestBytes);
  if (maven) return maven;
  return extractGradleDependencies(repoFiles, onEvent, maxManifestBytes) ?? [];
}

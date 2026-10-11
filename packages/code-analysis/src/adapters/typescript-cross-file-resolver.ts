// CrossFileResolver for TypeScript/JavaScript — docs/plans/plan-code-ast-analysis.md's Phase 4,
// the walking-skeleton implementation of the port before Phase 5 repeats the pattern for PHP,
// Go, Python. Resolves relative module specifiers (`./foo`, `../bar/baz`) against `repoFiles` by
// extension-aware path matching, plus `tsconfig.json` `paths` aliases (`@/*` style) when the
// container has one. Bare/external specifiers (`lodash`, `@acme/shared`) are treated as external
// and dropped, never guessed at (PRD "Non-goals": no cross-repository resolution).
//
// ---------------------------------------------------------------------------------------------
// DEVIATION FROM THE PLAN TEXT, justified (per this task's own instruction to note real
// discrepancies rather than silently guess): the plan's `CrossFileResolver.resolve(imports,
// repoFiles)` signature carries no `repo`/`branch` parameters, yet `ResolvedImportEdge.
// toQualifiedName`/`toPath` must exactly match the `${repo}:${branch}:${path}[#${symbolPath}]`
// format `TreeSitterCodeParser`/`ingest-pipeline.ts`'s `buildStaticEntityExtractionWrite` already
// write to `entities.name` (Phase 3) — the whole point of reusing `upsertEntities`'s tenant-wide
// NAME lookup (this phase's own "Design revised substantially" note) depends on an exact string
// match, so guessing a differently-formatted qualifiedName would silently produce edges that can
// never resolve. Closed by deriving `repo`/`branch` from `UnresolvedImport.documentSourceID`,
// which the port's own comment says "matches documents.source_id" — confirmed against
// `packages/connectors/code/src/domain/map-file.ts`'s fixed `sourceId: \`${repo}:${branch}:
// ${path}\`` scheme, so `documentSourceID` minus its own `:${imp.path}` suffix IS `${repo}:
// ${branch}`, present on every `UnresolvedImport` unconditionally (unlike `usedBy`, which can be
// empty). This is a derivation from data the port already carries, not a port-signature change.
// ---------------------------------------------------------------------------------------------

import { posix } from "node:path";

import { parse as parseJsonc } from "jsonc-parser";
import { createMatchPath, type MatchPath } from "tsconfig-paths";

import type { CodeFileAnalysis } from "../domain/dtos.js";
import type {
  CodeParser,
  CrossContainerCandidate,
  CrossFileResolver,
  ResolvedImportEdge,
  UnresolvedImport,
} from "../domain/ports.js";

import {
  type CrossContainerEvent,
  findContainerManifest,
  groupCandidatesByPackageName,
  guardManifestSize,
  matchCrossContainerCandidate,
  matchesManifestBasename,
  repoBranchOf,
  resolveTargetSymbol,
} from "./cross-file-resolver-shared.js";
import { DEFAULT_MAX_MANIFEST_BYTES } from "./manifest-size-guard.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

/** Extensions tried, in order, for both plain relative-specifier resolution and tsconfig-paths'
 *  own probing — mirrors Node/TS module resolution's own TS/TSX/JS/JSX order. */
const RESOLVABLE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];

// CODE-REVIEW FIX (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` is now imported from
// manifest-size-guard.ts (was independently redefined here) — same 5MB cap, one shared value.

/** Events this resolver can report through the optional `onCrossContainerEvent` constructor
 *  callback (Decision 16, docs/plans/plan-workstream-d.md Phase 2). Neither variant ever carries
 *  manifest content — only structural fields — per that phase's own logging requirement.
 *
 *  - `manifest-size-exceeded`: `extractCandidateName` rejected an oversized `package.json` before
 *    parsing it. NOTE: the `CrossFileResolver.extractCandidateName?()` port method takes only the
 *    manifest's own content — no containerId/path — so this event carries just `byteLength`; a
 *    future caller with container context (the tenant-wide candidate-index builder,
 *    docs/plans/plan-workstream-d.md Phase 3+) can enrich further once it wires this callback.
 *  - `cross-container-name-collision`: more than one tenant-wide candidate declared the SAME
 *    manifest package name for a bare specifier this resolver was matching —
 *    `resolveContainerNameCollision` (domain/resolve-container-name-collision.ts) picked the
 *    deterministic winner; this is that pure function's own documented "every invocation with
 *    more than one candidate should be logged by ITS CALLER" contract, fulfilled here. */
// CODE-REVIEW FIX (2026-09-28, second pass): this was an independently-declared duplicate of the
// same two-variant union PHP/Go/Python's own resolvers each also declared — hoisted to
// cross-file-resolver-shared.ts's `CrossContainerEvent`; this remains its own exported name (a type
// alias) so nothing outside this file that already imports `TypeScriptCrossContainerEvent` by name
// has to change.
export type TypeScriptCrossContainerEvent = CrossContainerEvent;

/** Synthetic absolute root used only to drive `tsconfig-paths`' `createMatchPath`/`MatchPath`
 *  API, which is filesystem-shaped (absolute paths, a `fileExists`/`readJson` callback pair).
 *  Never touches the real filesystem — every callback below is answered purely from `repoFiles`,
 *  since that (not disk) is this port's single source of truth for one container's contents. */
const FAKE_ROOT = "/repo";

export interface TypeScriptCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — this resolver is invoked from Phase 4's batch
   *  job, not the ingest-time single-file path, so it uses the looser batch budget. */
  timeoutMicros?: number;
  /** Size cap applied to a `package.json` manifest before `extractCandidateName` parses it.
   *  Defaults to `DEFAULT_MAX_MANIFEST_BYTES` (5MB). */
  maxManifestBytes?: number;
  /** Fired for `manifest-size-exceeded`/`cross-container-name-collision` events — see
   *  `TypeScriptCrossContainerEvent`'s own doc comment for exactly when each fires. Defaults to a
   *  no-op, same convention as every other resolver's own `onManifestEvent`-shaped option; the
   *  composition root wires real logging. */
  onCrossContainerEvent?: (event: TypeScriptCrossContainerEvent) => void;
}

export class TypeScriptCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onCrossContainerEvent: (event: TypeScriptCrossContainerEvent) => void;

  constructor(options: TypeScriptCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onCrossContainerEvent = options.onCrossContainerEvent ?? (() => {});
  }

  supports(language: string): boolean {
    return language === "typescript" || language === "javascript";
  }

  /** `CrossFileResolver.extractCandidateName?()` (Decision 16) — extracts `package.json`'s own
   *  `"name"` field. Gated by `checkManifestSizeCap` BEFORE `JSON.parse` ever sees the content
   *  (untrusted, indexed-repository input — same pre-parse-guard discipline
   *  `jvm-classpath-shared.ts`'s manifest extraction already applies to `pom.xml`/
   *  `build.gradle(.kts)`). An oversized manifest returns `null` and fires
   *  `onCrossContainerEvent({ type: "manifest-size-exceeded", ... })` — the log payload carries
   *  only `byteLength`, never the manifest content itself. A present-but-malformed/unparseable
   *  manifest, or one whose `"name"` field is missing/not a non-empty string, also returns `null`
   *  — never guessed, mirrors `resolveTargetSymbol`'s own "ambiguous or unmatchable -> null"
   *  convention (cross-file-resolver-shared.ts).
   *
   *  ASYNC (docs/plans/plan-workstream-d.md Phase 3): widened to `Promise<string | null>` to
   *  match the port's own widened signature — a pure signature change, this body does no async
   *  work (`package.json` is plain declarative JSON with no execution surface); the widening
   *  exists for signature uniformity across every implementer, forced by Python's `setup.py`
   *  needing a genuinely async worker-thread protocol (see the port's own doc comment). */
  async extractCandidateName(manifestContent: string, manifestBasename?: string): Promise<string | null> {
    // code-review fix, 2026-09-28: reject up front when the caller tells us this isn't a
    // `package.json` — content-only JSON.parse()+"name"-field sniffing below can't otherwise
    // distinguish `package.json` from `composer.json` (both are plain JSON with a top-level
    // `"name"` string), which previously let this resolver silently steal the tenant-candidate-
    // index-builder's dispatch race for PHP containers ahead of `PhpCrossFileResolver`. Guard is a
    // no-op (falls through to content sniffing) when the caller doesn't pass a basename, so
    // existing direct unit-test call sites are unaffected.
    if (!matchesManifestBasename(manifestBasename, ["package.json"])) return null;

    if (!guardManifestSize(manifestContent, this.maxManifestBytes, (byteLength) => this.onCrossContainerEvent({ type: "manifest-size-exceeded", byteLength }))) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestContent);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const name = (parsed as Record<string, unknown>).name;
    return typeof name === "string" && name.length > 0 ? name : null;
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` (`resolve()` re-parses target files to find declared symbols
   *  for target resolution, below) — mirrors `TreeSitterCodeParser.preloadLanguage`'s own
   *  async-grammar-warmup convention, required because `resolve()` itself is synchronous by the
   *  port's own contract. A no-op when the injected `codeParser` doesn't implement the port's
   *  optional `preloadLanguage` (rather than reaching past the port with an `instanceof` check
   *  against the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("typescript");
  }

  // `crossContainerCandidates` (Decision 16, docs/plans/plan-workstream-d.md Phase 1) is now
  // consumed below: a bare/external specifier that doesn't resolve within THIS container's own
  // `repoFiles` is matched against the tenant-wide candidate index's declared package names
  // before falling back to "external, drop" — see `resolveCrossContainerMatch` below.
  async resolve(
    imports: UnresolvedImport[],
    repoFiles: RepoFile[],
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const aliasMatcher = buildPathAliasMatcher(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    // FILTERED (code-review, 2026-09-28): only "package.json"-derived candidates ever reach this
    // resolver's own matching — `crossContainerCandidates` is a tenant-wide pool shared across
    // every registered resolver (TenantCandidateIndexBuilder has no per-language knowledge), so
    // without this filter a same-named candidate from a totally different manifest ecosystem
    // (e.g. Python's normalized `pyproject.toml` name) could spuriously win a bare-specifier
    // match here. See CrossContainerCandidate.manifestBasename's own doc comment.
    const candidatesByPackageName = groupCandidatesByPackageName(
      crossContainerCandidates.filter((candidate) => candidate.manifestBasename === "package.json"),
    );

    const edges: ResolvedImportEdge[] = [];
    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const targetPath = resolveModuleSpecifier(imp, filesByPath, aliasMatcher);
      const targetFile = targetPath === undefined ? undefined : filesByPath.get(targetPath);

      if (targetFile) {
        const { repo, branch } = repoBranchOf(imp);
        const toPath = `${repo}:${branch}:${targetPath}`;

        const toQualifiedName = resolveTargetSymbol(
          targetFile,
          repo,
          branch,
          targetAnalysisCache,
          this.supports,
          this.codeParser,
          this.timeoutMicros,
          imp.importedName,
        );

        for (const fromQualifiedName of imp.usedBy) {
          edges.push({ fromQualifiedName, toQualifiedName, toPath, toModule: imp.fromModule });
        }
        continue;
      }

      // Local resolution failed (or `targetPath` itself was `undefined` — a bare specifier with
      // no matching alias, or one with no tsconfig alias config at all). Cross-container matching
      // is scoped to genuinely bare/external specifiers ONLY — a relative (`./x`) or absolute
      // (`/x`) specifier that fails to resolve within this container's own `repoFiles` is a
      // broken/unresolvable LOCAL reference, never guessed at across containers (Decision 16's
      // "never reaches across TENANTS" narrowing does not license guessing across a broken
      // relative import). The same "never guessed" rule extends to a bare specifier that matches
      // one of the container's own configured tsconfig alias PATTERNS but whose aliased target
      // file is missing/renamed (`resolveAliasSpecifier` collapses "no pattern matched" and
      // "pattern matched, target missing" to the same `undefined` — `aliasPatternMatches` below
      // re-checks pattern-only, ignoring existence, to tell them apart) — that's a broken LOCAL
      // reference too (code-review finding), not a candidate for cross-container matching, even
      // though it's syntactically bare.
      const brokenAliasTarget =
        aliasMatcher !== undefined && aliasPatternMatches(imp.fromModule, aliasMatcher, filesByPath);
      if (isBareSpecifier(imp.fromModule) && !brokenAliasTarget) {
        const crossContainerMatch = this.resolveCrossContainerMatch(imp.fromModule, candidatesByPackageName);
        if (crossContainerMatch) {
          for (const fromQualifiedName of imp.usedBy) {
            edges.push({
              fromQualifiedName,
              // Never guessed — this resolver knows only WHICH container's manifest claims the
              // matched package name, never which of that container's symbols the specifier
              // actually exports. `resolve-cross-file-edges.ts` already treats a `null`
              // `toQualifiedName` as "point at the file entity instead" (its own comment).
              toQualifiedName: null,
              toPath: crossContainerMatch.toPath,
              toModule: crossContainerMatch.toModule,
            });
          }
        }
      }
      // else: bare/external with no candidate match, an unresolvable relative/absolute specifier,
      // or a bare specifier whose configured alias target is broken — dropped, not guessed,
      // exactly as before Decision 16.
    }
    return edges;
  }

  /** Matches a bare/external specifier's own package name (`extractPackageNameFromBareSpecifier`)
   *  against the tenant-wide candidate index, grouped by `packageName`
   *  (`groupCandidatesByPackageName`). No candidate -> `undefined` (falls back to "external,
   *  drop" at the call site). One or more candidates -> `resolveContainerNameCollision` picks the
   *  deterministic winner (domain/resolve-container-name-collision.ts); MORE than one candidate
   *  additionally fires `cross-container-name-collision` through `onCrossContainerEvent` — that
   *  pure function's own doc comment requires its caller to do this logging, never the function
   *  itself. Returns a synthetic `toPath` (`crossContainerToPath`'s own doc comment) rather than a
   *  real target file, since this resolver was never handed the winning container's own
   *  `repoFiles` — only its manifest-derived name-only candidate summary. */
  private resolveCrossContainerMatch(
    fromModule: string,
    candidatesByPackageName: Map<string, CrossContainerCandidate[]>,
  ): { toPath: string; toModule: string } | undefined {
    return matchCrossContainerCandidate(fromModule, candidatesByPackageName, extractPackageNameFromBareSpecifier, (event) =>
      this.onCrossContainerEvent(event),
    );
  }
}

/** A specifier that isn't relative (`./x`, `../x`) or filesystem-absolute (`/x`) — a bare package
 *  name (`lodash`) or scoped package name (`@acme/shared`), with or without a deeper subpath
 *  (`lodash/fp`, `@acme/shared/utils`). The only specifier shape eligible for a cross-container
 *  candidate match. */
function isBareSpecifier(fromModule: string): boolean {
  return !fromModule.startsWith(".") && !fromModule.startsWith("/");
}

/** The declared package name a bare specifier's own import would resolve against — everything up
 *  to (and including) the scope segment for a scoped package (`@acme/shared/utils` ->
 *  `@acme/shared`), or just the first path segment otherwise (`lodash/fp` -> `lodash`). Mirrors
 *  Node's own package-name-vs-subpath-export split. */
function extractPackageNameFromBareSpecifier(specifier: string): string {
  const segments = specifier.split("/");
  if (specifier.startsWith("@") && segments.length >= 2) {
    return `${segments[0]}/${segments[1]}`;
  }
  return segments[0]!;
}

// CODE-REVIEW FIX (2026-09-28): `groupCandidatesByPackageName` and `crossContainerToPath` are now
// imported from cross-file-resolver-shared.ts (were independently redefined here). `toPath` is a
// synthetic `#external-package:<name>` sentinel — see that shared function's own doc comment for
// why (this resolver was never handed the winning container's own `repoFiles`); `toQualifiedName`
// is always `null` alongside it at the `resolve()` call site.

function resolveModuleSpecifier(imp: UnresolvedImport, filesByPath: Map<string, RepoFile>, aliasMatcher: MatchPath | undefined): string | undefined {
  const { fromModule } = imp;
  if (fromModule.startsWith(".")) {
    return resolveRelativeSpecifier(imp.path, fromModule, filesByPath);
  }
  if (fromModule.startsWith("/")) {
    return undefined; // absolute FS-style specifier — not a relative/alias case; unresolved, not guessed
  }
  if (aliasMatcher) {
    return resolveAliasSpecifier(fromModule, aliasMatcher, filesByPath);
  }
  return undefined; // bare/external specifier with no tsconfig alias config — dropped, not guessed
}

function resolveRelativeSpecifier(fromPath: string, specifier: string, filesByPath: Map<string, RepoFile>): string | undefined {
  const baseDir = posix.dirname(fromPath);
  const joined = posix.normalize(posix.join(baseDir, specifier));
  return tryExtensions(joined, filesByPath);
}

/** Extension-aware resolution: the specifier as literally written, then each of
 *  `.ts`/`.tsx`/`.js`/`.jsx` appended, then each extension under `<path>/index.*` — mirrors
 *  Node/TS's own relative-import resolution order. */
function tryExtensions(base: string, filesByPath: Map<string, RepoFile>): string | undefined {
  if (filesByPath.has(base)) return base;
  for (const ext of RESOLVABLE_EXTENSIONS) {
    const candidate = `${base}${ext}`;
    if (filesByPath.has(candidate)) return candidate;
  }
  for (const ext of RESOLVABLE_EXTENSIONS) {
    const candidate = posix.join(base, `index${ext}`);
    if (filesByPath.has(candidate)) return candidate;
  }
  return undefined;
}

function repoPathFromAbsolute(absPath: string): string | undefined {
  const prefix = `${FAKE_ROOT}/`;
  return absPath.startsWith(prefix) ? absPath.slice(prefix.length) : absPath === FAKE_ROOT ? "" : undefined;
}

function makeAliasReadJson(filesByPath: Map<string, RepoFile>): (jsonPath: string) => unknown {
  return (jsonPath: string): unknown => {
    const repoPath = repoPathFromAbsolute(jsonPath);
    if (repoPath === undefined) return undefined;
    const file = filesByPath.get(repoPath);
    if (!file) return undefined;
    try {
      return JSON.parse(file.content);
    } catch {
      return undefined;
    }
  };
}

function resolveAliasSpecifier(specifier: string, matcher: MatchPath, filesByPath: Map<string, RepoFile>): string | undefined {
  const fileExists = (candidate: string): boolean => {
    const repoPath = repoPathFromAbsolute(candidate);
    return repoPath !== undefined && filesByPath.has(repoPath);
  };
  const resolved = matcher(specifier, makeAliasReadJson(filesByPath), fileExists, RESOLVABLE_EXTENSIONS);
  if (!resolved) return undefined;
  const repoPath = repoPathFromAbsolute(resolved);
  if (repoPath === undefined) return undefined;
  // `matcher` already strips the matched extension back off for an "extension"-type hit (mimics
  // Node's own extension-less module resolution) — re-probe extensions/index forms the same way
  // a relative specifier would, so both paths share one resolution tail.
  return tryExtensions(repoPath, filesByPath);
}

/** True if `specifier` matches one of the container's configured tsconfig `paths` alias PATTERNS,
 *  regardless of whether the aliased target file actually exists. `resolveAliasSpecifier` folds
 *  "no pattern matches this specifier at all" and "a pattern matches, but its target is
 *  missing/renamed" into the same `undefined` result (the underlying `tsconfig-paths` matcher only
 *  probes file existence for candidates a pattern already produced); this re-runs the same matcher
 *  with `fileExists` forced to `true` so pattern-matching alone decides the result, letting
 *  `resolve()` tell "not alias-configured, maybe cross-container" apart from "alias-configured,
 *  target broken — a local reference, never guessed at across containers" (code-review finding). */
function aliasPatternMatches(specifier: string, matcher: MatchPath, filesByPath: Map<string, RepoFile>): boolean {
  const alwaysExists = (): boolean => true;
  return matcher(specifier, makeAliasReadJson(filesByPath), alwaysExists, RESOLVABLE_EXTENSIONS) !== undefined;
}

/** Locates the container's own `tsconfig.json` (the plan's own wording is singular) and builds a
 *  `tsconfig-paths` matcher from its `compilerOptions.paths`/`baseUrl`, parsed via `jsonc-parser`
 *  (real `tsconfig.json` files often have comments/trailing commas plain `JSON.parse` breaks on).
 *  Absent `tsconfig.json`, or one with no `paths`, means alias resolution is simply unavailable
 *  for this container — returns `undefined`, not an error. When more than one `tsconfig.json` is
 *  present (a nested-package monorepo), the shortest path (closest to the container root) wins. */
function buildPathAliasMatcher(repoFiles: RepoFile[]): MatchPath | undefined {
  const tsconfigFile = findContainerManifest(repoFiles, "tsconfig.json");
  if (!tsconfigFile) return undefined;

  let parsed: unknown;
  try {
    parsed = parseJsonc(tsconfigFile.content, undefined, { allowTrailingComma: true, disallowComments: false });
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const compilerOptions = (parsed as Record<string, unknown>).compilerOptions;
  if (typeof compilerOptions !== "object" || compilerOptions === null) return undefined;
  const paths = (compilerOptions as Record<string, unknown>).paths;
  if (typeof paths !== "object" || paths === null) return undefined;

  const baseUrlRaw = (compilerOptions as Record<string, unknown>).baseUrl;
  const baseUrl = typeof baseUrlRaw === "string" ? baseUrlRaw : ".";
  const tsconfigDir = posix.dirname(tsconfigFile.path);
  const absoluteBaseUrl = posix.normalize(posix.join(FAKE_ROOT, tsconfigDir === "." ? "" : tsconfigDir, baseUrl));

  return createMatchPath(absoluteBaseUrl, paths as Record<string, string[]>);
}

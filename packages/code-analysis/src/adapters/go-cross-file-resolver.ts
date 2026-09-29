// CrossFileResolver for Go — docs/plans/plan-code-ast-analysis.md's Phase 5, repeating Phase 4's
// pattern (`typescript-cross-file-resolver.ts`) for Go module-path resolution via the container's
// own `go.mod` `module` directive. An import path resolves when it equals the module's own path,
// or shares that path as a `/`-bounded prefix; the remaining segments name a package directory
// relative to `go.mod`'s own location. Anything outside the module's own path (third-party or
// stdlib) is external and dropped, never guessed at.
//
// ---------------------------------------------------------------------------------------------
// KNOWN, ACCEPTABLE IMPRECISION (documented per this phase's own plan text, not silently wrong):
// Go's visibility is PACKAGE-level, not file-level — every `.go` file in a target directory (same
// `package` clause) can declare the symbol an import's referencing call site actually needs. This
// resolver therefore searches every file in the resolved package directory
// for a declared symbol whose bare name matches the imported name: exactly one match anywhere in
// the package -> that symbol's own real `qualifiedName` (and `toPath` is THAT file, the one that
// actually declares it). Zero or more than one match (including "not a single file in the
// package parses cleanly") -> `toQualifiedName: null`, with `toPath` falling back to the
// package's own directory-representative file (its first file by path, sorted) — a real edge
// pointing at the right directory, just not pinned to one exact declaration line.
//
// SEPARATE GAP, FIXED: `tree-sitter-code-parser.ts`'s Go call extraction originally kept only a
// selector call's TRAILING field name (`pkg.Func()` -> callee "Func", never "pkg"), so
// `ImportReference.usedBy` for a package import was empty for every real fixture using ordinary
// `pkg.Func()` call syntax — the common case for every idiomatic Go cross-package call. It now
// also captures the selector's own qualifier (`pkg`/`m`/etc., see `RawCall.qualifier`'s own doc
// comment in `tree-sitter-code-parser.ts`) and checks it against the file's imports before
// falling back to the bare trailing name — so `usedBy` is populated for ordinary `pkg.Func()`
// calls through the real, shipped pipeline now, proven end-to-end by this file's own integration
// test (which uses an ordinary package-qualified call, not a workaround fixture).
//
// AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 3, 2026-09-26): an import path that
// falls OUTSIDE this container's own module (`resolvePackageDir` returns `undefined` — third-party,
// stdlib, or genuinely external) is no longer unconditionally dropped — it is first checked against
// the tenant-wide `crossContainerCandidates` index's declared `go.mod` module paths before falling
// back to "external, drop", mirroring `PhpCrossFileResolver`'s own cross-container wiring
// (`resolveContainerNameCollision`, `cross-container-name-collision` logging) and its
// `extractCandidateName?()` implementer role (`go.mod`'s own `module` directive, gated by
// `checkManifestSizeCap` before extraction — reusing the SAME single fixed-anchor text match
// `findGoModule` already uses locally, never a general backtracking-prone pattern).
// ---------------------------------------------------------------------------------------------

import { posix } from "node:path";

import type { CodeFileAnalysis, DeclaredSymbol } from "../domain/dtos.js";
import type {
  CodeParser,
  CrossContainerCandidate,
  CrossFileResolver,
  ResolvedImportEdge,
  UnresolvedImport,
} from "../domain/ports.js";

import {
  analyzeTargetFile,
  type CrossContainerEvent,
  findContainerManifest,
  guardManifestSize,
  matchesManifestBasename,
  repoBranchOf,
  resolveCrossContainerWinner,
} from "./cross-file-resolver-shared.js";
import { DEFAULT_MAX_MANIFEST_BYTES } from "./manifest-size-guard.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

// CODE-REVIEW FIX (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` is now imported from
// manifest-size-guard.ts (was independently redefined here) — same 5MB cap, one shared value.

/** Events this resolver can report through the optional `onCrossContainerEvent` constructor
 *  callback (Decision 16, docs/plans/plan-workstream-d.md Phase 3). Neither variant ever carries
 *  manifest content — only structural fields — mirroring `PhpCrossContainerEvent`'s own contract
 *  exactly. */
// CODE-REVIEW FIX (2026-09-28, second pass): hoisted to cross-file-resolver-shared.ts's
// `CrossContainerEvent` — see TypeScriptCrossFileResolver's identical fix comment.
export type GoCrossContainerEvent = CrossContainerEvent;

export interface GoCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
  /** Size cap applied to a `go.mod` manifest before `extractCandidateName` extracts its `module`
   *  directive. Defaults to `DEFAULT_MAX_MANIFEST_BYTES` (5MB). */
  maxManifestBytes?: number;
  /** Fired for `manifest-size-exceeded`/`cross-container-name-collision` events — see
   *  `GoCrossContainerEvent`'s own doc comment for exactly when each fires. Defaults to a no-op,
   *  same convention as `PhpCrossFileResolver`'s own `onCrossContainerEvent`; the composition
   *  root wires real logging. */
  onCrossContainerEvent?: (event: GoCrossContainerEvent) => void;
}

export class GoCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onCrossContainerEvent: (event: GoCrossContainerEvent) => void;

  constructor(options: GoCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onCrossContainerEvent = options.onCrossContainerEvent ?? (() => {});
  }

  supports(language: string): boolean {
    return language === "go";
  }

  /** `CrossFileResolver.extractCandidateName?()` (Decision 16) — extracts `go.mod`'s own
   *  `module` directive via the SAME single fixed-anchor text match `findGoModule` already uses
   *  locally (`/^\s*module\s+(\S+)/m`), never a general backtracking-prone pattern. Gated by
   *  `checkManifestSizeCap` BEFORE the regex ever sees the content (untrusted, indexed-repository
   *  input — same pre-extraction-guard discipline `PhpCrossFileResolver.extractCandidateName`
   *  already applies to `composer.json`). An oversized manifest returns `null` and fires
   *  `onCrossContainerEvent({ type: "manifest-size-exceeded", ... })` — the log payload carries
   *  only `byteLength`, never the manifest content itself. A present-but-directive-less `go.mod`
   *  also returns `null` — never guessed.
   *
   *  ASYNC (docs/plans/plan-workstream-d.md Phase 3): widened to `Promise<string | null>` to
   *  match the port's own widened signature — a pure signature change, this body does no async
   *  work (`go.mod`'s `module` directive is a single, bounded text match with no execution
   *  surface); the widening exists for signature uniformity across every implementer, forced by
   *  Python's `setup.py` needing a genuinely async worker-thread protocol (see the port's own doc
   *  comment). */
  async extractCandidateName(manifestContent: string, manifestBasename?: string): Promise<string | null> {
    // code-review fix, 2026-09-28 — see TypeScriptCrossFileResolver.extractCandidateName's
    // matching comment: guards this resolver to only recognize `go.mod`, a no-op when the caller
    // doesn't pass a basename.
    if (!matchesManifestBasename(manifestBasename, ["go.mod"])) return null;

    if (!guardManifestSize(manifestContent, this.maxManifestBytes, (byteLength) => this.onCrossContainerEvent({ type: "manifest-size-exceeded", byteLength }))) {
      return null;
    }

    const match = /^\s*module\s+(\S+)/m.exec(manifestContent);
    return match ? match[1]! : null;
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("go");
  }

  // `crossContainerCandidates` (Decision 16, docs/plans/plan-workstream-d.md Phase 1) is now
  // consumed below: an import path that resolves to NEITHER this container's own module nor a
  // resolvable package directory within it is matched against the tenant-wide candidate index's
  // declared `go.mod` module paths before falling back to "external, drop" — see
  // `resolveCrossContainerMatch` below.
  async resolve(
    imports: UnresolvedImport[],
    repoFiles: RepoFile[],
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]> {
    const goModule = findGoModule(repoFiles);
    // CODE-REVIEW FIX (2026-09-28): precomputed ONCE, outside the imports loop below — this
    // resolver previously re-filtered the FULL tenant-wide candidate list down to "go.mod"-only
    // candidates inside `resolveCrossContainerMatch`, on every single call from the loop below
    // (i.e. once per unresolved import), unlike TypeScript/PHP/Python's own cross-container
    // matching, each of which precomputes a `packageName -> candidates` Map once before their own
    // imports loop. Go's own matching still can't be a simple hash-map lookup (module-path
    // matching is exact-OR-`/`-bounded-PREFIX, never a single exact key — see
    // `resolveCrossContainerMatch`'s own doc comment), so the per-import O(candidates) prefix scan
    // itself is unavoidable; only the redundant per-call basename-filtering pass is removed here.
    const goModuleCandidates = crossContainerCandidates.filter((candidate) => candidate.manifestBasename === "go.mod");

    const filesByDir = new Map<string, RepoFile[]>();
    for (const file of repoFiles) {
      if (file.language !== "go") continue;
      const dir = normalizeDir(posix.dirname(file.path));
      const list = filesByDir.get(dir) ?? [];
      list.push(file);
      filesByDir.set(dir, list);
    }
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    const edges: ResolvedImportEdge[] = [];

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const packageDir = goModule ? resolvePackageDir(imp.fromModule, goModule) : undefined;

      if (packageDir !== undefined) {
        const packageFiles = (filesByDir.get(packageDir) ?? []).sort((a, b) => a.path.localeCompare(b.path));
        if (packageFiles.length > 0) {
          const { repo, branch } = repoBranchOf(imp);
          const { toPath, toQualifiedName } = this.resolveTargetSymbol(imp.importedName, packageFiles, repo, branch, targetAnalysisCache);

          for (const fromQualifiedName of imp.usedBy) {
            edges.push({ fromQualifiedName, toQualifiedName, toPath, toModule: imp.fromModule });
          }
          continue;
        }
        // module path resolves, but no files live there — falls through to cross-container
        // matching below rather than dropping immediately, same as a genuinely external path.
      }

      // Local module resolution failed (no go.mod, or an import path outside this module's own
      // prefix, or one whose resolved directory has no files). Check the tenant-wide candidate
      // index before dropping.
      const crossContainerMatch = this.resolveCrossContainerMatch(imp.fromModule, goModuleCandidates);
      if (crossContainerMatch) {
        for (const fromQualifiedName of imp.usedBy) {
          edges.push({
            fromQualifiedName,
            // Never guessed — this resolver knows only WHICH container's go.mod claims the
            // matched module path, never which of that container's symbols the import path
            // actually resolves to. `resolve-cross-file-edges.ts` already treats a `null`
            // `toQualifiedName` as "point at the file entity instead" (its own comment).
            toQualifiedName: null,
            toPath: crossContainerMatch.toPath,
            toModule: crossContainerMatch.toModule,
          });
        }
      }
      // else: no local match and no cross-container candidate — dropped, not guessed.
    }
    return edges;
  }

  /** Matches a locally-unresolved import path against the tenant-wide candidate index's own
   *  declared `go.mod` module paths — mirroring this resolver's own LOCAL `resolvePackageDir`
   *  exact-or-`/`-bounded-prefix semantics (a candidate's declared module path matches when the
   *  import path equals it, or starts with it followed by `/`), never a single-segment or
   *  registry-style name lookup like PHP/TypeScript's own cross-container matching — Go's package
   *  identity IS its module path, not a separately-namespaced package name. More than one
   *  candidate can match at DIFFERENT specificities (e.g. a nested-module edge case); only the
   *  MOST SPECIFIC (longest declared module path) match(es) are real candidates — the same
   *  longest-match preference `resolvePackageDir`'s own local module already gets for free by
   *  having exactly one known module path to check against. Among the most-specific matches,
   *  `resolveContainerNameCollision` picks the deterministic winner
   *  (domain/resolve-container-name-collision.ts); MORE than one candidate additionally fires
   *  `cross-container-name-collision` through `onCrossContainerEvent` — that pure function's own
   *  doc comment requires its caller to do this logging, never the function itself. Returns a
   *  synthetic `toPath` (`crossContainerToPath`'s own doc comment) rather than a real target file,
   *  since this resolver was never handed the winning container's own `repoFiles` — only its
   *  manifest-derived name-only candidate summary. */
  private resolveCrossContainerMatch(
    fromModule: string,
    // FILTERED BY CALLER (code-review, 2026-09-28, second pass): `crossContainerCandidates` here
    // is already `resolve()`'s own precomputed `goModuleCandidates` — every entry is already
    // "go.mod"-derived (`CrossContainerCandidate.manifestBasename === "go.mod"`), so this method
    // only does the prefix-match scan, never a redundant per-call basename filter.
    crossContainerCandidates: readonly CrossContainerCandidate[],
  ): { toPath: string; toModule: string } | undefined {
    const matching = crossContainerCandidates.filter((candidate) => matchesModulePath(fromModule, candidate.packageName));
    if (matching.length === 0) return undefined;

    const longestLength = Math.max(...matching.map((candidate) => candidate.packageName.length));
    const mostSpecific = matching.filter((candidate) => candidate.packageName.length === longestLength);

    // `mostSpecific` is non-empty (derived from `matching`, which is non-empty per the guard
    // above) — `resolveCrossContainerWinner` always returns a result here, never `undefined`.
    // The event's own `packageName` field reports the GROUP's representative name
    // (`mostSpecific[0]`) — `resolveCrossContainerWinner`'s own doc comment explains why this can
    // legitimately differ from the WINNING candidate's own `packageName` (used for `toPath`) when
    // `mostSpecific` contains same-length-but-different-string module paths.
    return resolveCrossContainerWinner(mostSpecific, mostSpecific[0]!.packageName, fromModule, (event) =>
      this.onCrossContainerEvent(event),
    );
  }

  private resolveTargetSymbol(
    importedName: string,
    packageFiles: RepoFile[],
    repo: string,
    branch: string,
    cache: Map<string, CodeFileAnalysis | null>,
  ): { toPath: string; toQualifiedName: string | null } {
    const toResult = (symbol: DeclaredSymbol): { toPath: string; toQualifiedName: string | null } => ({
      // `lastIndexOf`, not `indexOf`: `qualifiedName` is `${repo}:${branch}:${path}#${symbolPath}`
      // (tree-sitter-code-parser.ts), and `path` is a real repo file path — a valid POSIX
      // filename character, including "#", can legitimately appear in it. `symbolPath` itself is
      // built entirely from Go identifier names (computeSymbolPath), which can never contain "#",
      // so the LAST "#" in the string is always the true separator regardless of what's in `path`.
      toPath: symbol.qualifiedName.slice(0, symbol.qualifiedName.lastIndexOf("#")),
      toQualifiedName: symbol.qualifiedName,
    });

    const allSymbols: DeclaredSymbol[] = [];
    let everyFileParsed = true;
    for (const file of packageFiles) {
      const analysis = analyzeTargetFile(file, repo, branch, cache, this.supports, this.codeParser, this.timeoutMicros);
      if (analysis === null) everyFileParsed = false;
      for (const unit of analysis?.units ?? []) {
        if (unit.symbol) allSymbols.push(unit.symbol);
      }
    }

    // `importedName` is `UnresolvedImport.importedName` — Go's OWN bound local name for the
    // import, which is the PACKAGE's identifier (e.g. "pricing" in `pricing.Calculate()`), never
    // the specific symbol a call site actually references. A by-name match against it therefore
    // only ever fires by coincidence (e.g. a dot-import calling a declared name directly, or a
    // package whose declared symbol happens to share its package's own name) — kept because it's
    // cheap and correct when it does fire, not because it's the primary path.
    // GATED ON `everyFileParsed` (same reason as the count-based fallback just below): if a
    // sibling file failed to parse, `allSymbols` only reflects the files that DID parse — the
    // unparsed sibling could declare a second same-named symbol that would make this genuinely
    // ambiguous, so a partial-failure package must never take this confident shortcut.
    const byName = allSymbols.filter((s) => s.name === importedName);
    if (everyFileParsed && byName.length === 1) return toResult(byName[0]!);

    // FIXED (was a discovered gap): the target package's own declared-symbol count is what this
    // resolver's own contract actually calls "uniquely determinable" — when a package declares
    // EXACTLY ONE symbol across every file in its directory, that is unambiguously the target
    // regardless of which specific bare name a caller wrote (there is nothing else it could be).
    // Before this fix, the by-name-only check above meant an ordinary, unaliased Go
    // package-qualified call NEVER resolved to symbol level — every real Go cross-file edge fell
    // through to the directory-representative-file fallback below, not just the genuinely
    // ambiguous (2+ candidate) case this fallback was originally documented for.
    // GATED ON `everyFileParsed` (fixed, was a latent gap in this same fix): if any sibling file in
    // the package failed to parse (timeout/size-guard/syntax error), `allSymbols` only reflects the
    // files that DID parse — a package that actually declares 2+ symbols could then look like it
    // has exactly one, which would misattribute the edge to the wrong symbol rather than falling
    // back to the honest, documented "ambiguous" shape. A partial-failure package is treated the
    // same as a genuinely ambiguous one below, never a confident (and possibly wrong) match.
    if (everyFileParsed && allSymbols.length === 1) return toResult(allSymbols[0]!);

    // Zero, genuinely ambiguous (2+ candidate symbols, none name-matched), or a sibling file in
    // the package failed to parse (`!everyFileParsed`, above) — fall back to the package's own
    // directory-representative file (this file's own header comment: a real, documented
    // imprecision, not a silent wrong answer).
    const representative = packageFiles[0]!;
    return { toPath: `${repo}:${branch}:${representative.path}`, toQualifiedName: null };
  }
}

interface GoModule {
  /** The `module` directive's own declared path, e.g. "github.com/acme/repo". */
  path: string;
  /** The directory containing `go.mod` itself, relative to the container root — non-empty for a
   *  nested module (a monorepo submodule); import-resolved package directories are joined onto
   *  this, mirroring the TS resolver's own tsconfig-relative `baseUrl` handling. */
  rootDir: string;
}

/** Locates the container's own `go.mod` (singular; shortest path wins when more than one exists,
 *  same convention as the TS resolver's `tsconfig.json` lookup) and extracts its `module`
 *  directive. Absent `go.mod`, or one with no parseable `module` line, means module-path
 *  resolution is simply unavailable for this container — returns `undefined`, not an error. */
function findGoModule(repoFiles: RepoFile[]): GoModule | undefined {
  const goModFile = findContainerManifest(repoFiles, "go.mod");
  if (!goModFile) return undefined;

  const match = /^\s*module\s+(\S+)/m.exec(goModFile.content);
  if (!match) return undefined;

  return { path: match[1]!, rootDir: normalizeDir(posix.dirname(goModFile.path)) };
}

function normalizeDir(dir: string): string {
  return dir === "." ? "" : dir;
}

/** Returns the repo-relative package directory for an import path that belongs to this module
 *  (equal to the module's own path -> the module's root package directory itself; prefixed by
 *  `${modulePath}/` -> that remaining suffix, joined onto the module's own root). Returns
 *  `undefined` for anything else — a third-party module or the standard library, which this
 *  resolver never attempts to resolve (PRD: "dropped", not guessed). */
function resolvePackageDir(importPath: string, goModule: GoModule): string | undefined {
  if (!matchesModulePath(importPath, goModule.path)) return undefined;
  if (importPath === goModule.path) return goModule.rootDir;
  const relative = importPath.slice(`${goModule.path}/`.length);
  return normalizeDir(posix.normalize(posix.join(goModule.rootDir, relative)));
}

/** Same exact-or-`/`-bounded-prefix test `resolvePackageDir` above needs against this container's
 *  own `goModule`, generalized to take any module path — also used against a CANDIDATE
 *  container's own declared module path: an import path belongs to a module when it equals that
 *  module path exactly, or is prefixed by it followed by `/` (a subpackage within that module).
 *  CODE-REVIEW FIX (2026-09-28): `resolvePackageDir` used to hand-duplicate this exact same
 *  exact-or-prefix check inline instead of delegating to this function — a divergence risk if the
 *  prefix-boundary rule (trailing slash, case handling, ...) were ever patched in only one place. */
function matchesModulePath(importPath: string, modulePath: string): boolean {
  return importPath === modulePath || importPath.startsWith(`${modulePath}/`);
}

// CODE-REVIEW FIX (2026-09-28): `crossContainerToPath` is now imported from
// cross-file-resolver-shared.ts (was independently redefined here).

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
// ---------------------------------------------------------------------------------------------

import { posix } from "node:path";

import type { CodeFileAnalysis, DeclaredSymbol } from "../domain/dtos.js";
import type { CodeParser, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "../domain/ports.js";

import { analyzeTargetFile, findContainerManifest, repoBranchOf } from "./cross-file-resolver-shared.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

export interface GoCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
}

export class GoCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;

  constructor(options: GoCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
  }

  supports(language: string): boolean {
    return language === "go";
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("go");
  }

  async resolve(imports: UnresolvedImport[], repoFiles: RepoFile[]): Promise<ResolvedImportEdge[]> {
    const goModule = findGoModule(repoFiles);
    const edges: ResolvedImportEdge[] = [];
    if (!goModule) return edges; // no go.mod — nothing resolvable, per this port's own contract.

    const filesByDir = new Map<string, RepoFile[]>();
    for (const file of repoFiles) {
      if (file.language !== "go") continue;
      const dir = normalizeDir(posix.dirname(file.path));
      const list = filesByDir.get(dir) ?? [];
      list.push(file);
      filesByDir.set(dir, list);
    }
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const packageDir = resolvePackageDir(imp.fromModule, goModule);
      if (packageDir === undefined) continue; // third-party/stdlib, outside this module — dropped

      const packageFiles = (filesByDir.get(packageDir) ?? []).sort((a, b) => a.path.localeCompare(b.path));
      if (packageFiles.length === 0) continue; // module path resolves, but no files live there

      const { repo, branch } = repoBranchOf(imp);
      const { toPath, toQualifiedName } = this.resolveTargetSymbol(imp.importedName, packageFiles, repo, branch, targetAnalysisCache);

      for (const fromQualifiedName of imp.usedBy) {
        edges.push({ fromQualifiedName, toQualifiedName, toPath, toModule: imp.fromModule });
      }
    }
    return edges;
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
  if (importPath === goModule.path) return goModule.rootDir;
  const prefix = `${goModule.path}/`;
  if (!importPath.startsWith(prefix)) return undefined;
  const relative = importPath.slice(prefix.length);
  return normalizeDir(posix.normalize(posix.join(goModule.rootDir, relative)));
}

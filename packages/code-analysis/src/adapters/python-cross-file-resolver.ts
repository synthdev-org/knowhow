// CrossFileResolver for Python — docs/plans/plan-code-ast-analysis.md's Phase 5, repeating Phase
// 4's pattern (`typescript-cross-file-resolver.ts`) for package/relative-import resolution.
//
// A relative import (`from .pricing import Calculator`) resolves via directory walk from the
// importing file's OWN path: each leading `.` in `ImportReference.fromModule` is one level up
// from that file's own containing directory (level 1 = the file's own directory — Python's own
// semantics, since a module's package IS its containing directory), and any dotted segments after
// the dots name a subdirectory/module chain from there. An absolute import (`from acme.pricing
// import Calculator`) resolves the same dotted-segment walk, but anchored at whichever directory
// in the container makes the FIRST segment resolve to a package containing `__init__.py` — this
// container's own directory structure is authoritative, not a guess. A `sys.path`-manipulated or
// otherwise dynamically-resolved import never matches any real directory structure, so it falls
// straight out of both walks and stays unresolved (dropped, never guessed).
//
// ---------------------------------------------------------------------------------------------
// FIXED (was a discovered gap): `adapters/queries/python.ts`'s `PYTHON_IMPORTS_QUERY` originally
// only matched `import_from_statement` nodes whose `module_name` field is a plain `dotted_name`,
// so a relative import's `module_name` — a `relative_import` node
// (`(relative_import (import_prefix) (dotted_name)?)`), verified against the real
// `tree-sitter-python` grammar — never matched, and no relative Python import ever reached this
// resolver through the real pipeline. `python.ts` now has two additional patterns capturing
// `(relative_import)` directly, so `fromModule` carries the leading-dots-plus-optional-dotted-path
// raw text (e.g. ".pricing", ".", "..shared") this resolver's `parseRelativeSpecifier` expects —
// proven end-to-end by this file's own integration test, which now covers a relative import
// through the real parser, not just the absolute case.
// ---------------------------------------------------------------------------------------------

import { posix } from "node:path";

import type { CodeFileAnalysis } from "../domain/dtos.js";
import type { CodeParser, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "../domain/ports.js";

import { repoBranchOf, resolveTargetSymbol } from "./cross-file-resolver-shared.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

const INIT_PY = "__init__.py";

export interface PythonCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
}

export class PythonCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;

  constructor(options: PythonCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
  }

  supports(language: string): boolean {
    return language === "python";
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("python");
  }

  async resolve(imports: UnresolvedImport[], repoFiles: RepoFile[]): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const allDirs = allDirectories(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();

    const edges: ResolvedImportEdge[] = [];
    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const targetPath = imp.fromModule.startsWith(".")
        ? resolveRelativeImport(imp, filesByPath)
        : resolveAbsoluteImport(imp.fromModule, allDirs, filesByPath);
      if (targetPath === undefined) continue; // dynamic/unmatchable — dropped, not guessed
      const targetFile = filesByPath.get(targetPath);
      if (!targetFile) continue;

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
    }
    return edges;
  }
}

function normalizeDir(dir: string): string {
  return dir === "." ? "" : dir;
}

/** Every directory that actually exists in this container, derived from `repoFiles`' own paths
 *  (there is no separate directory listing — a file tree is all `repoFiles` gives us), including
 *  every ancestor of every file's own directory and the container root itself (`""`). Used only
 *  by absolute-import resolution to enumerate candidate anchors — this container's own real
 *  layout, never an assumed fixed root. */
function allDirectories(repoFiles: RepoFile[]): string[] {
  const dirs = new Set<string>([""]);
  for (const file of repoFiles) {
    let dir = normalizeDir(posix.dirname(file.path));
    for (;;) {
      dirs.add(dir);
      if (dir === "") break;
      const parent = normalizeDir(posix.dirname(dir));
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Shallowest first, by PATH DEPTH (segment count) — not string length: a longer top-level
  // package name (e.g. "legacy_pricing_utils", depth 1) must still sort before a shorter but
  // more deeply nested directory (e.g. "a/b/pricing", depth 3), or resolveAbsoluteImport's
  // documented top-level-package-wins tie-break silently picks the wrong candidate.
  const depth = (dir: string): number => (dir === "" ? 0 : dir.split("/").length);
  return [...dirs].sort((a, b) => depth(a) - depth(b));
}

function hasInitPy(dir: string, filesByPath: Map<string, RepoFile>): boolean {
  return filesByPath.has(posix.join(dir, INIT_PY));
}

/** Walks `segments` under `baseDir`: every segment but the last must be a package directory
 *  (contains `__init__.py`); the last segment resolves to either a plain module file
 *  (`<last>.py`) or a subpackage (`<last>/__init__.py`). Shared by both relative and absolute
 *  resolution once each has computed its own `baseDir`/`segments`. */
function resolveModuleAtPath(baseDir: string, segments: string[], filesByPath: Map<string, RepoFile>): string | undefined {
  let dir = baseDir;
  for (let i = 0; i < segments.length - 1; i++) {
    dir = posix.join(dir, segments[i]!);
    if (!hasInitPy(dir, filesByPath)) return undefined;
  }
  const last = segments[segments.length - 1]!;
  const moduleFile = posix.join(dir, `${last}.py`);
  if (filesByPath.has(moduleFile)) return moduleFile;
  const packageInit = posix.join(dir, last, INIT_PY);
  if (filesByPath.has(packageInit)) return packageInit;
  return undefined;
}

/** `fromModule`'s leading dots (`.`, `..`, `.pricing`, `..shared`, ...) — count = the relative
 *  import "level" (1 = the importing file's own package), matching Python's own `ast.ImportFrom.
 *  level` semantics; any text after the dots is a further dotted module path from there. */
function parseRelativeSpecifier(fromModule: string): { level: number; remainder: string } {
  let level = 0;
  while (level < fromModule.length && fromModule[level] === ".") level++;
  return { level, remainder: fromModule.slice(level) };
}

function resolveRelativeImport(imp: UnresolvedImport, filesByPath: Map<string, RepoFile>): string | undefined {
  const { level, remainder } = parseRelativeSpecifier(imp.fromModule);
  if (level === 0) return undefined; // defensive — caller only reaches here when fromModule starts with "."

  // Level 1 = the importing file's own containing directory (its own package); each further dot
  // walks up one more parent package — i.e. `dirname` applied exactly `level` times to the file's
  // own path (dirname once already strips the filename itself, landing on level 1's directory).
  let baseDir = imp.path;
  for (let i = 0; i < level; i++) baseDir = normalizeDir(posix.dirname(baseDir));

  // `from . import calculator` (remainder === "") imports the SUBMODULE named by `importedName`
  // itself — there is no separate "module then symbol" split, so `importedName` supplies the
  // final path segment instead of a symbol to look up inside some other resolved module.
  const segments = remainder === "" ? [imp.importedName] : remainder.split(".");
  return resolveModuleAtPath(baseDir, segments, filesByPath);
}

/** Tries every real directory in the container as a candidate anchor for the dotted path's first
 *  segment, shallowest first (so a top-level package wins over a same-named nested duplicate —
 *  a documented, accepted tie-break, same spirit as the TS resolver's tsconfig "shortest path
 *  wins" convention) — this container's own directory structure decides what "acme.pricing"
 *  means, there is no `sys.path` to consult. */
function resolveAbsoluteImport(fromModule: string, candidateDirs: string[], filesByPath: Map<string, RepoFile>): string | undefined {
  const segments = fromModule.split(".");
  for (const baseDir of candidateDirs) {
    const resolved = resolveModuleAtPath(baseDir, segments, filesByPath);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

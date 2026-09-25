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
import type { CodeParser, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "../domain/ports.js";

import { findContainerManifest, repoBranchOf, resolveTargetSymbol } from "./cross-file-resolver-shared.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

/** Extensions tried, in order, for both plain relative-specifier resolution and tsconfig-paths'
 *  own probing — mirrors Node/TS module resolution's own TS/TSX/JS/JSX order. */
const RESOLVABLE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];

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
}

export class TypeScriptCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;

  constructor(options: TypeScriptCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
  }

  supports(language: string): boolean {
    return language === "typescript" || language === "javascript";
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

  async resolve(imports: UnresolvedImport[], repoFiles: RepoFile[]): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const aliasMatcher = buildPathAliasMatcher(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();

    const edges: ResolvedImportEdge[] = [];
    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const targetPath = resolveModuleSpecifier(imp, filesByPath, aliasMatcher);
      if (targetPath === undefined) continue; // bare/external or unresolvable — dropped, not guessed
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

function resolveAliasSpecifier(specifier: string, matcher: MatchPath, filesByPath: Map<string, RepoFile>): string | undefined {
  const fileExists = (candidate: string): boolean => {
    const repoPath = repoPathFromAbsolute(candidate);
    return repoPath !== undefined && filesByPath.has(repoPath);
  };
  const readJson = (jsonPath: string): unknown => {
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
  const resolved = matcher(specifier, readJson, fileExists, RESOLVABLE_EXTENSIONS);
  if (!resolved) return undefined;
  const repoPath = repoPathFromAbsolute(resolved);
  if (repoPath === undefined) return undefined;
  // `matcher` already strips the matched extension back off for an "extension"-type hit (mimics
  // Node's own extension-less module resolution) — re-probe extensions/index forms the same way
  // a relative specifier would, so both paths share one resolution tail.
  return tryExtensions(repoPath, filesByPath);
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

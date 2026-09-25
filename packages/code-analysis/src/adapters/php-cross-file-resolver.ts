// CrossFileResolver for PHP — docs/plans/plan-code-ast-analysis.md's Phase 5, repeating Phase 4's
// pattern (`typescript-cross-file-resolver.ts`) for PSR-4 autoloading. A `use Acme\Pricing\
// Calculator;` resolves by matching the fully-qualified name (`import.source`, per
// `queries/php.ts`'s own capture convention — raw namespace path as written, e.g.
// "Acme\Pricing\Calculator") against the container's own `composer.json` `autoload.psr-4`
// namespace-prefix -> directory map. Absent `composer.json`, or a `use` statement whose namespace
// doesn't match any configured PSR-4 prefix, stays unresolved (dropped, never guessed) — PSR-4 is
// this container's own explicit configuration, not a heuristic we're free to relax.

import { posix } from "node:path";

import type { CodeFileAnalysis } from "../domain/dtos.js";
import type { CodeParser, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "../domain/ports.js";

import { findContainerManifest, repoBranchOf, resolveTargetSymbol } from "./cross-file-resolver-shared.js";
import { DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser } from "./tree-sitter-code-parser.js";

type RepoFile = { path: string; language: string; content: string };

export interface PhpCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget, not ingest-time's
   *  tighter single-file budget (see `typescript-cross-file-resolver.ts`'s own doc comment). */
  timeoutMicros?: number;
}

export class PhpCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;

  constructor(options: PhpCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
  }

  supports(language: string): boolean {
    return language === "php";
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("php");
  }

  async resolve(imports: UnresolvedImport[], repoFiles: RepoFile[]): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const psr4Map = buildPsr4Map(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();

    const edges: ResolvedImportEdge[] = [];
    if (!psr4Map) return edges; // no composer.json (or no usable psr-4 map) — nothing resolvable.

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const targetPath = resolvePsr4Specifier(imp.fromModule, psr4Map, filesByPath);
      if (targetPath === undefined) continue; // no matching PSR-4 prefix — dropped, not guessed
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

/** One PSR-4 entry: a namespace prefix (always normalized to end with exactly one trailing `\`,
 *  per the PSR-4 spec's own boundary rule) mapped to one or more base directories, relative to
 *  the container root (the directory holding `composer.json` itself, mirroring
 *  `typescript-cross-file-resolver.ts`'s own `tsconfig.json`-relative `baseUrl` handling). */
interface Psr4Entry {
  prefix: string;
  dirs: string[];
}

/** Locates the container's own `composer.json` (singular, same convention as the TS resolver's
 *  `tsconfig.json` lookup — when more than one is present in a nested-package monorepo, the
 *  shortest path wins) and builds its `autoload.psr-4` prefix -> directory map. Absent
 *  `composer.json`, an unparseable one, or one with no usable `autoload.psr-4` object all mean
 *  PSR-4 resolution is simply unavailable for this container — returns `undefined`, not an
 *  error, exactly mirroring the TS resolver's "alias resolution simply unavailable" convention. */
function buildPsr4Map(repoFiles: RepoFile[]): Psr4Entry[] | undefined {
  const composerFile = findContainerManifest(repoFiles, "composer.json");
  if (!composerFile) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(composerFile.content);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const autoload = (parsed as Record<string, unknown>).autoload;
  if (typeof autoload !== "object" || autoload === null) return undefined;
  const psr4 = (autoload as Record<string, unknown>)["psr-4"];
  if (typeof psr4 !== "object" || psr4 === null) return undefined;

  const containerRoot = posix.dirname(composerFile.path);
  const entries: Psr4Entry[] = [];
  for (const [rawPrefix, rawDirs] of Object.entries(psr4 as Record<string, unknown>)) {
    const prefix = normalizePsr4Prefix(rawPrefix);
    const dirCandidates = Array.isArray(rawDirs) ? rawDirs : [rawDirs];
    const dirs = dirCandidates
      .filter((dir): dir is string => typeof dir === "string")
      .map((dir) => (containerRoot === "." ? normalizeDir(dir) : posix.join(containerRoot, dir)));
    if (dirs.length > 0) entries.push({ prefix, dirs });
  }
  return entries.length > 0 ? entries : undefined;
}

// The empty-string prefix is PSR-4's own flat-namespace catch-all convention (composer.json's
// `"psr-4": {"": "src/"}}`, common for small/legacy libraries with no namespace) — it must stay
// "" (never gain a trailing backslash) so `resolvePsr4Specifier`'s `startsWith(entry.prefix)`
// still matches every captured FQN (which never has a leading "\\"). Appending "\\" to it turns
// this catch-all into a prefix that can never match anything, silently dropping every import in
// a container using flat autoloading. A non-empty prefix still gets its trailing "\\" as before.
function normalizePsr4Prefix(prefix: string): string {
  if (prefix === "") return prefix;
  return prefix.endsWith("\\") ? prefix : `${prefix}\\`;
}

function normalizeDir(dir: string): string {
  return posix.normalize(dir);
}

/** PSR-4 resolution: pick the LONGEST matching configured prefix (the spec's own tie-breaking
 *  rule — a more specific prefix wins over a broader one when both match), strip it off the
 *  fully-qualified name, replace the remaining namespace separators with path separators, and
 *  append `.php`. Tries each of a matching entry's configured directories in order, returning the
 *  first that actually exists in this container's `repoFiles` — never guesses a path that isn't
 *  really there. */
function resolvePsr4Specifier(fullyQualifiedName: string, entries: Psr4Entry[], filesByPath: Map<string, RepoFile>): string | undefined {
  let best: { entry: Psr4Entry; remainder: string } | undefined;
  for (const entry of entries) {
    if (!fullyQualifiedName.startsWith(entry.prefix)) continue;
    if (!best || entry.prefix.length > best.entry.prefix.length) {
      best = { entry, remainder: fullyQualifiedName.slice(entry.prefix.length) };
    }
  }
  if (!best || best.remainder === "") return undefined;

  const relativePath = `${best.remainder.replace(/\\/g, "/")}.php`;
  for (const dir of best.entry.dirs) {
    const candidate = posix.normalize(posix.join(dir, relativePath));
    if (filesByPath.has(candidate)) return candidate;
  }
  return undefined;
}

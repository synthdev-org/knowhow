// Shared helpers extracted after the TypeScript/Go/PHP/Python `CrossFileResolver` adapters
// (docs/plans/plan-code-ast-analysis.md Phase 4/5) independently implemented the identical
// `documentSourceID`-splitting and parse-with-cache logic and drifted into byte-for-byte
// duplication (code-review finding). All four resolvers share the same `documentSourceID`
// format (from `packages/connectors/code/src/domain/map-file.ts`'s fixed `sourceId` scheme) and
// the same `CodeParser`-backed, per-(repo,branch,path) memoized re-parse pattern, so this is one
// mechanism, not four — intra-module sharing only (architecture rule 1's "own domain concept"
// doesn't apply across these files; they're four implementations of one adapter contract).
import { posix } from "node:path";

import type { CodeFileAnalysis, DeclaredSymbol } from "../domain/dtos.js";
import type { CodeParser, UnresolvedImport } from "../domain/ports.js";

type RepoFile = { path: string; language: string; content: string };

/** `documentSourceID` matches `documents.source_id`, which the code connector always builds as
 *  `\`${repo}:${branch}:${path}\`` (`packages/connectors/code/src/domain/map-file.ts`) — stripping
 *  the import's own `:${path}` suffix leaves `${repo}:${branch}`. Falls back to treating the
 *  whole prefix as `repo` with an empty `branch` if the expected suffix isn't present (defensive;
 *  should not happen given the connector's fixed scheme, but never throws over it). */
export function repoBranchOf(imp: UnresolvedImport): { repo: string; branch: string } {
  const suffix = `:${imp.path}`;
  const withoutPath = imp.documentSourceID.endsWith(suffix) ? imp.documentSourceID.slice(0, -suffix.length) : imp.documentSourceID;
  const separatorIndex = withoutPath.indexOf(":");
  return separatorIndex === -1
    ? { repo: withoutPath, branch: "" }
    : { repo: withoutPath.slice(0, separatorIndex), branch: withoutPath.slice(separatorIndex + 1) };
}

/** Parses `file` for symbol data, memoized per `(repo, branch, path)` in the caller-owned `cache`
 *  (one cache per `resolve()` call, never shared across calls — each resolver constructs its own
 *  `Map` per invocation). `supports`/`codeParser`/`timeoutMicros` are the calling resolver's own
 *  instance state, passed in rather than assumed, since this is a free function shared across all
 *  four language resolvers rather than a method on any one of them. */
export function analyzeTargetFile(
  file: RepoFile,
  repo: string,
  branch: string,
  cache: Map<string, CodeFileAnalysis | null>,
  supports: (language: string) => boolean,
  codeParser: CodeParser,
  timeoutMicros: number,
): CodeFileAnalysis | null {
  if (!supports(file.language)) return null; // e.g. a .json/.css target — no symbol data
  const key = `${repo}:${branch}:${file.path}`;
  if (cache.has(key)) return cache.get(key)!;
  const result = codeParser.parseFile({
    content: file.content,
    language: file.language,
    path: file.path,
    repo,
    branch,
    timeoutMicros,
  });
  cache.set(key, result);
  return result;
}

/** Shared by TypeScript/PHP/Python's resolvers (Go's own `resolveTargetSymbol` searches every
 *  file in a resolved package directory instead of one target file, so it doesn't fit this
 *  shape): exactly one declared symbol in `targetFile` matching `importedName` -> that symbol's
 *  own real `qualifiedName`; zero (unmatchable specific export, or a whole-submodule import that
 *  never itself declares a same-named symbol) or more than one (a real but rare ambiguity, e.g.
 *  two classes each declaring an identically named method) -> `null`, never invented
 *  (spec-code-ast-analysis.md). */
export function resolveTargetSymbol(
  targetFile: RepoFile,
  repo: string,
  branch: string,
  cache: Map<string, CodeFileAnalysis | null>,
  supports: (language: string) => boolean,
  codeParser: CodeParser,
  timeoutMicros: number,
  importedName: string,
): string | null {
  const analysis = analyzeTargetFile(targetFile, repo, branch, cache, supports, codeParser, timeoutMicros);
  const matches = (analysis?.units ?? [])
    .map((unit) => unit.symbol)
    .filter((symbol): symbol is DeclaredSymbol => symbol !== undefined && symbol.name === importedName);
  return matches.length === 1 ? matches[0]!.qualifiedName : null;
}

/** Locates the container's own singular config manifest by basename (`go.mod`,
 *  `composer.json`, `tsconfig.json`, ...) — when more than one is present (a nested-package
 *  monorepo), the shortest path (closest to the container root) wins. Absent entirely ->
 *  `undefined`, not an error: every caller treats "no manifest" as "this resolution feature is
 *  simply unavailable for this container," never a failure. Shared after TypeScript/PHP/Go's
 *  resolvers each independently implemented the identical filter-by-basename/shortest-path-wins
 *  lookup and drifted (code-review finding). */
export function findContainerManifest(repoFiles: RepoFile[], basename: string): RepoFile | undefined {
  const candidates = repoFiles.filter((file) => posix.basename(file.path) === basename);
  if (candidates.length === 0) return undefined;
  return candidates.reduce((shortest, file) => (file.path.length < shortest.path.length ? file : shortest));
}

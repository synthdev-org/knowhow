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
import type { CodeParser, CrossContainerCandidate, UnresolvedImport } from "../domain/ports.js";
import { resolveContainerNameCollision } from "../domain/resolve-container-name-collision.js";
import { checkManifestSizeCap } from "./manifest-size-guard.js";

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

// CODE-REVIEW FIX (2026-09-28, fourth pass): `matchesManifestBasename`/`guardManifestSize` were
// each independently re-inlined at the top of `extractCandidateName` in every one of
// go-/php-/python-/typescript-cross-file-resolver.ts — the exact same class of drift the rest of
// this file already exists to stop. `matchesManifestBasename` covers the "caller told us this
// isn't OUR manifest format" early-return (each resolver's own comment literally pointed at
// TypeScriptCrossFileResolver's as "the matching comment" rather than sharing an implementation);
// `guardManifestSize` covers the "reject an oversized manifest before it's ever parsed, firing
// `manifest-size-exceeded`" step that followed it in all four files, byte-for-byte identical.

/** True when `manifestBasename` is absent (no-op — existing direct unit-test call sites that never
 *  pass a basename are unaffected) or matches one of `allowed`. A resolver calls this first thing
 *  inside `extractCandidateName` and returns `null` when it's `false`, so content-only sniffing
 *  (e.g. both `package.json` and `composer.json` are plain JSON with a top-level `"name"` string)
 *  never mistakes one manifest format for another. */
export function matchesManifestBasename(manifestBasename: string | undefined, allowed: readonly string[]): boolean {
  return manifestBasename === undefined || allowed.includes(manifestBasename);
}

/** Rejects `content` before a caller's own format-specific parser (`JSON.parse`, a TOML parser, a
 *  fixed-anchor regex, ...) ever sees it — untrusted, indexed-repository input. Returns `true` when
 *  `content` is within `maxBytes`. When it isn't, fires `onExceeded` with the measured byte length
 *  (the log payload every caller's own `manifest-size-exceeded` event carries — never the manifest
 *  content itself) and returns `false`, so the caller can `if (!guardManifestSize(...)) return
 *  null;` in one line instead of re-destructuring `checkManifestSizeCap`'s result itself. */
export function guardManifestSize(content: string, maxBytes: number, onExceeded: (byteLength: number) => void): boolean {
  const { withinCap, byteLength } = checkManifestSizeCap(content, maxBytes);
  if (!withinCap) {
    onExceeded(byteLength);
    return false;
  }
  return true;
}

// CODE-REVIEW FIX (2026-09-28): `groupCandidatesByPackageName` and `crossContainerToPath` were
// independently redefined near-verbatim in php-/python-/typescript-cross-file-resolver.ts (and
// go-cross-file-resolver.ts for `crossContainerToPath`), each with a doc comment declining to
// import from a shared location. Hoisted here for the same reason every other helper in this file
// was: one mechanism, proven once, not N independently drifting copies.

/** Buckets `candidates` by their own declared `packageName` — the tenant-wide candidate index is
 *  returned RAW/UNDEDUPED (see `TenantCandidateIndexBuilder`'s own header comment), so a resolver
 *  matching a bare specifier against it groups same-package-name candidates together before
 *  handing them to `resolveContainerNameCollision` for the deterministic tie-break. */
export function groupCandidatesByPackageName(
  candidates: readonly CrossContainerCandidate[],
): Map<string, CrossContainerCandidate[]> {
  const byPackageName = new Map<string, CrossContainerCandidate[]>();
  for (const candidate of candidates) {
    const list = byPackageName.get(candidate.packageName) ?? [];
    list.push(candidate);
    byPackageName.set(candidate.packageName, list);
  }
  return byPackageName;
}

/** The shared `#external-package:<name>` sentinel `toPath` every language's cross-container match
 *  resolves to — never a real target file, since a resolver matching against the tenant-wide
 *  candidate index was never handed the winning container's own `repoFiles`, only its
 *  manifest-derived name-only candidate summary. One shared sentinel convention across every
 *  language's resolver, not a per-language format. */
export function crossContainerToPath(candidate: Pick<CrossContainerCandidate, "repo" | "branch">, packageName: string): string {
  return `${candidate.repo}:${candidate.branch}:#external-package:${packageName}`;
}

// CODE-REVIEW FIX (2026-09-28, second pass): `TypeScriptCrossContainerEvent`/`PhpCrossContainerEvent`/
// `GoCrossContainerEvent`/`PythonCrossContainerEvent` each independently declared this exact same
// two-variant union (same field names, same types) in their own adapter file — the identical
// duplication `groupCandidatesByPackageName`/`crossContainerToPath` above were already hoisted from,
// left unfinished for the event-shape itself. Each resolver's own exported `*CrossContainerEvent`
// type alias now points here instead, so a future third event variant is added once, not four times
// in lockstep.

/** The `manifest-size-exceeded` / `cross-container-name-collision` event shape every Tier 1
 *  resolver's own `onCrossContainerEvent` constructor option fires (Decision 16,
 *  docs/plans/plan-workstream-d.md Phase 2/3). Neither variant ever carries manifest content —
 *  only structural fields. */
export type CrossContainerEvent =
  | { type: "manifest-size-exceeded"; byteLength: number }
  | {
      type: "cross-container-name-collision";
      packageName: string;
      candidateContainerIds: string[];
      winningContainerId: string;
    };

// CODE-REVIEW FIX (2026-09-28, third pass): the winner-selection/collision-event/toPath-build
// TAIL of each language's own `resolveCrossContainerMatch` (call `resolveContainerNameCollision`,
// conditionally fire `cross-container-name-collision`, look up the winning candidate, build the
// synthetic `toPath`) was duplicated near-verbatim across TypeScript/PHP/Python/Go, even after
// `groupCandidatesByPackageName`/`crossContainerToPath`/`CrossContainerEvent` above were already
// hoisted here specifically to stop this class of drift. Deliberately NOT hoisting the step
// BEFORE this — how each language derives its own `candidates`/`packageName` from `fromModule`
// (an exact `Map` lookup for TS/PHP/Python; a `/`-bounded-prefix scan with a longest-match filter
// for Go) genuinely differs per language and stays in each resolver's own file.
//
// `eventPackageName` (used ONLY for the `cross-container-name-collision` event's own
// `packageName` field, reported/opaque to this function) is a SEPARATE input from the winning
// candidate's own `packageName` used to build `toPath` (`winningCandidate.packageName`, read
// directly off whichever candidate actually won — never the caller-supplied `eventPackageName`).
// This distinction matters for Go: its own `matching`/`mostSpecific` group can contain candidates
// whose `packageName` strings are DIFFERENT (only guaranteed the same LENGTH, since Go's match is
// a `/`-bounded-prefix scan, not exact equality) — the group's own representative name
// (`mostSpecific[0]!.packageName`, matching this resolver's own original pre-extraction behavior)
// is reported in the event, but `toPath` must always reflect the ACTUAL winning candidate's own
// declared module path, or a Go cross-container edge could point at the wrong module string. For
// TS/PHP/Python this distinction is a no-op — their own lookup is an EXACT-equality `Map`, so
// every candidate in `candidates` (including the winner) already shares the identical
// `packageName`, same as `eventPackageName`. */
// CODE-REVIEW FIX (2026-09-28, fifth pass): after the winner-selection tail above was hoisted,
// TypeScript/PHP/Python's own `resolveCrossContainerMatch` methods were left identical in shape
// (derive `packageName` via a language-specific extractor, look it up in `candidatesByPackageName`,
// delegate to `resolveCrossContainerWinner`) with only the extractor call differing — the same
// duplication class this file exists to stop, missed in the fourth pass. Go's own equivalent
// (`resolveCrossContainerMatch` in go-cross-file-resolver.ts) genuinely differs — candidates arrive
// pre-filtered via a `/`-bounded-prefix scan rather than an exact `Map` lookup, and `packageName` is
// read off the winning candidate rather than derived from `fromModule` — and deliberately stays
// out of this shared shape.

/** Shared by TypeScript/PHP/Python's `resolveCrossContainerMatch`: derive `packageName` from
 *  `fromModule` via the caller's own language-specific `extractPackageName`, look it up in the
 *  tenant-wide `candidatesByPackageName` index, and delegate to `resolveCrossContainerWinner` for
 *  the deterministic tie-break/event/`toPath` build. */
export function matchCrossContainerCandidate(
  fromModule: string,
  candidatesByPackageName: Map<string, CrossContainerCandidate[]>,
  extractPackageName: (fromModule: string) => string,
  onCollision: (event: Extract<CrossContainerEvent, { type: "cross-container-name-collision" }>) => void,
): { toPath: string; toModule: string } | undefined {
  const packageName = extractPackageName(fromModule);
  const candidates = candidatesByPackageName.get(packageName) ?? [];
  return resolveCrossContainerWinner(candidates, packageName, fromModule, onCollision);
}

export function resolveCrossContainerWinner(
  candidates: readonly CrossContainerCandidate[],
  eventPackageName: string,
  fromModule: string,
  onCollision: (event: Extract<CrossContainerEvent, { type: "cross-container-name-collision" }>) => void,
): { toPath: string; toModule: string } | undefined {
  if (candidates.length === 0) return undefined;

  // `candidates` is non-empty per the guard above, so `resolveContainerNameCollision` (null only
  // for an empty array) always returns a winner here.
  const winner = resolveContainerNameCollision(candidates)!;

  if (candidates.length > 1) {
    onCollision({
      type: "cross-container-name-collision",
      packageName: eventPackageName,
      candidateContainerIds: candidates.map((candidate) => candidate.containerId).sort(),
      winningContainerId: winner.containerId,
    });
  }

  const winningCandidate = candidates.find((candidate) => candidate.containerId === winner.containerId)!;
  return { toPath: crossContainerToPath(winningCandidate, winningCandidate.packageName), toModule: fromModule };
}

// CrossFileResolver for PHP — docs/plans/plan-code-ast-analysis.md's Phase 5, repeating Phase 4's
// pattern (`typescript-cross-file-resolver.ts`) for PSR-4 autoloading. A `use Acme\Pricing\
// Calculator;` resolves by matching the fully-qualified name (`import.source`, per
// `queries/php.ts`'s own capture convention — raw namespace path as written, e.g.
// "Acme\Pricing\Calculator") against the container's own `composer.json` `autoload.psr-4`
// namespace-prefix -> directory map. Absent `composer.json`, or a `use` statement whose namespace
// doesn't match any configured PSR-4 prefix, stays unresolved (dropped, never guessed) — PSR-4 is
// this container's own explicit configuration, not a heuristic we're free to relax.
//
// AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 3, 2026-09-26): a `use` statement
// that fails LOCAL PSR-4 resolution (no `composer.json`, no matching configured prefix, or a
// matched prefix whose target file doesn't actually exist in this container) is no longer
// unconditionally dropped — it is first checked against the tenant-wide `crossContainerCandidates`
// index before falling back to "external, drop", mirroring `TypeScriptCrossFileResolver`'s own
// bare-specifier cross-container wiring (`resolveCrossContainerMatch`,
// `groupCandidatesByPackageName`, `resolveContainerNameCollision`, `crossContainerToPath`) and its
// `extractCandidateName?()` implementer role (composer.json's own `autoload.psr-4` top-level
// namespace prefix — corrected 2026-09-28 from the `"name"` field, see `extractCandidateName`'s
// own doc comment for why — gated by `checkManifestSizeCap` before `JSON.parse` — plain JSON, no
// XXE/ReDoS guard needed).

import { posix } from "node:path";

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

// CODE-REVIEW FIX (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` is now imported from
// manifest-size-guard.ts (was independently redefined here) — same 5MB cap, one shared value.

/** Events this resolver can report through the optional `onCrossContainerEvent` constructor
 *  callback (Decision 16, docs/plans/plan-workstream-d.md Phase 3). Neither variant ever carries
 *  manifest content — only structural fields — mirroring
 *  `TypeScriptCrossContainerEvent`'s own contract exactly. */
// CODE-REVIEW FIX (2026-09-28, second pass): hoisted to cross-file-resolver-shared.ts's
// `CrossContainerEvent` — see TypeScriptCrossFileResolver's identical fix comment.
export type PhpCrossContainerEvent = CrossContainerEvent;

export interface PhpCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`.
   *  Defaults to `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget, not ingest-time's
   *  tighter single-file budget (see `typescript-cross-file-resolver.ts`'s own doc comment). */
  timeoutMicros?: number;
  /** Size cap applied to a `composer.json` manifest before `extractCandidateName` parses it.
   *  Defaults to `DEFAULT_MAX_MANIFEST_BYTES` (5MB). */
  maxManifestBytes?: number;
  /** Fired for `manifest-size-exceeded`/`cross-container-name-collision` events — see
   *  `PhpCrossContainerEvent`'s own doc comment for exactly when each fires. Defaults to a no-op,
   *  same convention as `TypeScriptCrossFileResolver`'s own `onCrossContainerEvent`; the
   *  composition root wires real logging. */
  onCrossContainerEvent?: (event: PhpCrossContainerEvent) => void;
}

export class PhpCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onCrossContainerEvent: (event: PhpCrossContainerEvent) => void;

  constructor(options: PhpCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onCrossContainerEvent = options.onCrossContainerEvent ?? (() => {});
  }

  supports(language: string): boolean {
    return language === "php";
  }

  /** `CrossFileResolver.extractCandidateName?()` (Decision 16) — extracts the top-level (vendor)
   *  namespace segment of `composer.json`'s own `autoload.psr-4` map, NOT the `"name"` field.
   *
   *  CORRECTED (code-review, 2026-09-28): this previously returned `composer.json`'s `"name"`
   *  field (e.g. `"acme/logging"`) directly, but `resolveCrossContainerMatch` below compares
   *  candidates against a locally-unresolved `use` statement's own top-level NAMESPACE segment
   *  (e.g. `"Acme"`, from `Acme\Logging\Logger`) via `extractPackageNameFromNamespace` — an
   *  unrelated Composer convention (`"name"` is an arbitrary `vendor/package` slug with no
   *  required relationship to the PSR-4 namespace prefix a package actually autoloads under,
   *  e.g. vendor `acme`/package `logging` commonly autoloads under namespace `Acme\Logging\`, not
   *  literally `"acme/logging"`). Comparing those two conventions verbatim meant almost no real
   *  Composer package would ever cross-container-match. The correct source of truth for "what
   *  namespace does this container's code live under" is the SAME `autoload.psr-4` map
   *  `buildPsr4Map` already reads for local resolution — this method now extracts THAT map's
   *  first configured prefix's top-level segment instead, making both sides of the comparison the
   *  same convention.
   *
   *  Gated by `checkManifestSizeCap` BEFORE `JSON.parse` ever sees the content (untrusted,
   *  indexed-repository input — same pre-parse-guard discipline
   *  `TypeScriptCrossFileResolver.extractCandidateName` already applies to `package.json`). An
   *  oversized manifest returns `null` and fires `onCrossContainerEvent({ type:
   *  "manifest-size-exceeded", ... })` — the log payload carries only `byteLength`, never the
   *  manifest content itself. A present-but-malformed/unparseable manifest, or one with no usable
   *  `autoload.psr-4` prefix (including the PSR-4 flat/empty-string catch-all prefix, which names
   *  no vendor namespace to match against), also returns `null` — never guessed at from the
   *  `"name"` field as a fallback, since that field's own vendor slug has no guaranteed
   *  relationship to the actual namespace (the exact mismatch this correction fixes).
   *
   *  ASYNC (docs/plans/plan-workstream-d.md Phase 3): widened to `Promise<string | null>` to
   *  match the port's own widened signature — a pure signature change, this body does no async
   *  work (`composer.json` is plain declarative JSON with no execution surface); the widening
   *  exists for signature uniformity across every implementer, forced by Python's `setup.py`
   *  needing a genuinely async worker-thread protocol (see the port's own doc comment). */
  async extractCandidateName(manifestContent: string, manifestBasename?: string): Promise<string | null> {
    // code-review fix, 2026-09-28 — see TypeScriptCrossFileResolver.extractCandidateName's
    // matching comment: guards this resolver to only recognize `composer.json`, a no-op when the
    // caller doesn't pass a basename.
    if (!matchesManifestBasename(manifestBasename, ["composer.json"])) return null;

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
    const autoload = (parsed as Record<string, unknown>).autoload;
    if (typeof autoload !== "object" || autoload === null) return null;
    const psr4 = (autoload as Record<string, unknown>)["psr-4"];
    if (typeof psr4 !== "object" || psr4 === null) return null;

    for (const rawPrefix of Object.keys(psr4 as Record<string, unknown>)) {
      const topSegment = extractPackageNameFromNamespace(rawPrefix);
      if (topSegment.length > 0) return topSegment;
      // The flat/empty-string PSR-4 catch-all prefix (`""`) names no vendor namespace to match
      // against — try the next configured prefix, if any, rather than returning an empty string.
    }
    return null;
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("php");
  }

  // `crossContainerCandidates` (Decision 16, docs/plans/plan-workstream-d.md Phase 1) is now
  // consumed below: a `use` statement that fails to resolve within THIS container's own
  // `composer.json`/PSR-4 map is matched against the tenant-wide candidate index's declared
  // composer package names before falling back to "external, drop" — see
  // `resolveCrossContainerMatch` below.
  async resolve(
    imports: UnresolvedImport[],
    repoFiles: RepoFile[],
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const psr4Map = buildPsr4Map(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    // FILTERED (code-review, 2026-09-28): only "composer.json"-derived candidates ever reach this
    // resolver's own matching — see CrossContainerCandidate.manifestBasename's own doc comment
    // (same reasoning as TypeScriptCrossFileResolver's identical filter).
    const candidatesByPackageName = groupCandidatesByPackageName(
      crossContainerCandidates.filter((candidate) => candidate.manifestBasename === "composer.json"),
    );

    const edges: ResolvedImportEdge[] = [];

    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const targetPath = psr4Map ? resolvePsr4Specifier(imp.fromModule, psr4Map, filesByPath) : undefined;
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

      // Local PSR-4 resolution failed (no composer.json/no usable psr-4 map, no matching
      // configured prefix, or a matched prefix whose target file doesn't actually exist in this
      // container). Every PHP `use` statement is a fully-qualified name with no relative/absolute
      // specifier concept (unlike TypeScript's `./x`), so — unlike the TS resolver's
      // `isBareSpecifier` gate — every locally-unresolved import here is eligible for
      // cross-container matching.
      const crossContainerMatch = this.resolveCrossContainerMatch(imp.fromModule, candidatesByPackageName);
      if (crossContainerMatch) {
        for (const fromQualifiedName of imp.usedBy) {
          edges.push({
            fromQualifiedName,
            // Never guessed — this resolver knows only WHICH container's composer.json claims the
            // matched package name, never which of that container's symbols the FQN actually
            // resolves to. `resolve-cross-file-edges.ts` already treats a `null` `toQualifiedName`
            // as "point at the file entity instead" (its own comment).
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

  /** Matches a locally-unresolved `use` statement's own top-level (vendor) namespace segment
   *  (`extractPackageNameFromNamespace`) against the tenant-wide candidate index, grouped by
   *  `packageName` (`groupCandidatesByPackageName`) — i.e. each candidate's own composer.json
   *  `"name"` field, compared verbatim (no case-folding or vendor/package-name normalization). No
   *  candidate -> `undefined` (falls back to "external, drop" at the call site). One or more
   *  candidates -> `resolveContainerNameCollision` picks the deterministic winner
   *  (domain/resolve-container-name-collision.ts); MORE than one candidate additionally fires
   *  `cross-container-name-collision` through `onCrossContainerEvent` — that pure function's own
   *  doc comment requires its caller to do this logging, never the function itself. Returns a
   *  synthetic `toPath` (`crossContainerToPath`'s own doc comment) rather than a real target file,
   *  since this resolver was never handed the winning container's own `repoFiles` — only its
   *  manifest-derived name-only candidate summary. */
  private resolveCrossContainerMatch(
    fromModule: string,
    candidatesByPackageName: Map<string, CrossContainerCandidate[]>,
  ): { toPath: string; toModule: string } | undefined {
    return matchCrossContainerCandidate(fromModule, candidatesByPackageName, extractPackageNameFromNamespace, (event) =>
      this.onCrossContainerEvent(event),
    );
  }
}

/** The top-level (vendor) namespace segment of a fully-qualified PHP class name — everything
 *  before the first `\`, e.g. `"Acme\Pricing\Calculator"` -> `"Acme"`. A FQN with no namespace
 *  separator at all (the global namespace, reachable via PSR-4's own `""` flat-namespace
 *  catch-all prefix) returns the whole name unchanged, mirroring how
 *  `extractPackageNameFromBareSpecifier` (typescript-cross-file-resolver.ts) handles a bare
 *  specifier with no subpath. This is the key compared, verbatim, against a candidate container's
 *  own `composer.json` `autoload.psr-4` top-level prefix segment (see `extractCandidateName`
 *  above — corrected 2026-09-28 to compare namespace-to-namespace rather than namespace-to-
 *  `"name"`-field, which rarely matched in real Composer packages) — a candidate whose namespace
 *  doesn't literally match this segment is simply not matched, never guessed at (this codebase's
 *  standing "dropped, not guessed" convention). This same function is reused by
 *  `extractCandidateName` to extract the CANDIDATE side's own top-level segment, so both sides of
 *  the comparison always go through identical logic. */
function extractPackageNameFromNamespace(fromModule: string): string {
  const separatorIndex = fromModule.indexOf("\\");
  return separatorIndex === -1 ? fromModule : fromModule.slice(0, separatorIndex);
}

// CODE-REVIEW FIX (2026-09-28): `groupCandidatesByPackageName` and `crossContainerToPath` are now
// imported from cross-file-resolver-shared.ts (were independently redefined here).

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

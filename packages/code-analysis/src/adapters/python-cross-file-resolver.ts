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

import { parse as parseToml } from "smol-toml";

import type { CodeFileAnalysis } from "../domain/dtos.js";
import type {
  CodeParser,
  CrossContainerCandidate,
  CrossFileResolver,
  ManifestExtractionRunner,
  ResolvedImportEdge,
  UnresolvedImport,
} from "../domain/ports.js";
import {
  type CrossContainerEvent,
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

const INIT_PY = "__init__.py";

// CODE-REVIEW FIX (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` is now imported from
// manifest-size-guard.ts (was independently redefined here) — same 5MB cap, one shared value.

/** Events this resolver can report through the optional `onCrossContainerEvent` constructor
 *  callback (Decision 16, docs/plans/plan-workstream-d.md Phase 3) — same shape as
 *  `TypeScriptCrossContainerEvent`/`PhpCrossContainerEvent`/`GoCrossContainerEvent`. Neither
 *  variant ever carries manifest content — only structural fields. */
// CODE-REVIEW FIX (2026-09-28, second pass): hoisted to cross-file-resolver-shared.ts's
// `CrossContainerEvent` — see TypeScriptCrossFileResolver's identical fix comment.
export type PythonCrossContainerEvent = CrossContainerEvent;

export interface PythonCrossFileResolverOptions {
  /** Defaults to a private `TreeSitterCodeParser` instance. Overridable for tests. */
  codeParser?: CodeParser;
  /** Timeout budget for this resolver's own re-parse-for-symbol-lookup calls into `codeParser`,
   *  AND (docs/plans/plan-workstream-d.md Phase 3) the budget handed to `manifestExtractionRunner`
   *  for a `setup.py` extraction dispatch — both are this resolver's own bounded-async-work
   *  budgets, reusing one option rather than adding a second, narrowly-purposed knob. Defaults to
   *  `DEFAULT_TIMEOUT_MICROS` (5s) — Phase 4/5's batch-job budget. */
  timeoutMicros?: number;
  /** Size cap applied to a `pyproject.toml`/`setup.py` manifest before `extractCandidateName`
   *  parses/dispatches it. Defaults to `DEFAULT_MAX_MANIFEST_BYTES` (5MB). */
  maxManifestBytes?: number;
  /** Fired for `manifest-size-exceeded`/`cross-container-name-collision` events — see
   *  `PythonCrossContainerEvent`'s own doc comment for exactly when each fires. Defaults to a
   *  no-op, same convention as every other resolver's own `onCrossContainerEvent`; the
   *  composition root wires real logging. */
  onCrossContainerEvent?: (event: PythonCrossContainerEvent) => void;
  /** Runs a `setup.py`'s own bounded-regex name extraction off the main thread, behind a
   *  wall-clock watchdog (docs/plans/plan-workstream-d.md Phase 3, "setup.py RCE surface") — see
   *  `ManifestExtractionRunner`'s own doc comment (domain/ports.ts) for why this is injected
   *  rather than implemented in this package. OPTIONAL: when absent, a `setup.py`-shaped manifest
   *  (content that fails the `pyproject.toml` TOML-parse path) simply yields no candidate name —
   *  the same "missing optional dependency degrades to no candidate, never a crash" convention
   *  every other optional constructor option in this file already follows. The composition root
   *  wires this to `packages/indexing`'s real `CodeAnalysisWorkerRunner.extractManifestName`. */
  manifestExtractionRunner?: ManifestExtractionRunner;
}

export class PythonCrossFileResolver implements CrossFileResolver {
  private readonly codeParser: CodeParser;
  private readonly timeoutMicros: number;
  private readonly maxManifestBytes: number;
  private readonly onCrossContainerEvent: (event: PythonCrossContainerEvent) => void;
  private readonly manifestExtractionRunner: ManifestExtractionRunner | undefined;

  constructor(options: PythonCrossFileResolverOptions = {}) {
    this.codeParser = options.codeParser ?? new TreeSitterCodeParser();
    this.timeoutMicros = options.timeoutMicros ?? DEFAULT_TIMEOUT_MICROS;
    this.maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    this.onCrossContainerEvent = options.onCrossContainerEvent ?? (() => { /* noop */ });
    this.manifestExtractionRunner = options.manifestExtractionRunner;
  }

  supports(language: string): boolean {
    return language === "python";
  }

  /** `CrossFileResolver.extractCandidateName?()` (Decision 16, docs/plans/plan-workstream-d.md
   *  Phase 3) — extracts `pyproject.toml`'s own declared project name: `[project].name` (PEP 621,
   *  the modern/standard location), falling back to the legacy `[tool.poetry].name` (Poetry's own
   *  pre-PEP-621 convention, still the primary location in many real-world `pyproject.toml`
   *  files) when `[project].name` is absent.
   *
   *  NORMALIZED (code-review, 2026-09-28): the extracted name is passed through
   *  `normalizePythonPackageName` before being returned. PEP 621/PyPA distribution names
   *  conventionally use hyphens (e.g. `"acme-pricing"`, PyPI's own PEP 503 normalization treats
   *  `-`/`_`/`.` as equivalent) while the *importable* module name compared against it
   *  (`extractTopLevelPackage`, below) is a Python identifier and can only ever contain
   *  underscores (e.g. `import acme_pricing`) — comparing the two conventions verbatim meant
   *  almost no real PyPA-packaged project would ever cross-container-match. Both sides of the
   *  comparison now go through the same normalization.
   *
   *  Gated by `checkManifestSizeCap` BEFORE the TOML
   *  parser ever sees the content (untrusted, indexed-repository input — same pre-parse-guard
   *  discipline every sibling resolver's own `extractCandidateName` already applies). `smol-toml`
   *  is a declarative-only TOML 1.0.0 parser — no code execution, no external-entity/DTD concept,
   *  same "no XXE/ReDoS-class guard needed" reasoning `PhpCrossFileResolver`'s own
   *  `JSON.parse`-based extraction already documents. An oversized manifest returns `null` and
   *  fires `onCrossContainerEvent({ type: "manifest-size-exceeded", ... })` — the log payload
   *  carries only `byteLength`, never the manifest content itself. A present-but-malformed/
   *  unparseable manifest, or one with neither a usable `[project].name` nor `[tool.poetry].name`
   *  string, also returns `null` — never guessed, mirrors `resolveTargetSymbol`'s own "ambiguous
   *  or unmatchable -> null" convention (cross-file-resolver-shared.ts).
   *
   *  ASYNC (docs/plans/plan-workstream-d.md Phase 3): async on the port's own widened signature —
   *  required because a manifest that ISN'T valid `pyproject.toml` (the common case being
   *  `setup.py`, executable Python source) falls through to `manifestExtractionRunner`, which
   *  dispatches to a genuinely async, worker-thread-backed protocol (see this method's own
   *  "setup.py fallback" step below). `pyproject.toml` parsing itself stays synchronous,
   *  declarative, and has no execution surface — only the fallback path is ever actually async. */
  async extractCandidateName(manifestContent: string, manifestBasename?: string): Promise<string | null> {
    // code-review fix, 2026-09-28 — see TypeScriptCrossFileResolver.extractCandidateName's
    // matching comment: guards this resolver to only recognize `pyproject.toml`/`setup.py`, a
    // no-op when the caller doesn't pass a basename.
    if (!matchesManifestBasename(manifestBasename, ["pyproject.toml", "setup.py"])) return null;

    if (!guardManifestSize(manifestContent, this.maxManifestBytes, (byteLength) => this.onCrossContainerEvent({ type: "manifest-size-exceeded", byteLength }))) {
      return null;
    }

    const tomlName = this.tryExtractFromPyprojectToml(manifestContent);
    if (tomlName !== null) return normalizePythonPackageName(tomlName);

    // setup.py fallback (docs/plans/plan-workstream-d.md Phase 3, "setup.py RCE surface"): reached
    // whenever `manifestContent` isn't valid TOML, or IS valid TOML but declares neither
    // `[project].name` nor `[tool.poetry].name` — i.e. exactly the manifests
    // `tryExtractFromPyprojectToml` above already returns `null` for. A real `setup.py`'s content
    // is never valid TOML (it's Python source), so it always reaches here. `manifestContent` was
    // ALREADY passed `checkManifestSizeCap` above (guard 1) — the SAME cap covers both manifest
    // formats, since this method never knows ahead of time which one it was handed (the tenant-
    // wide index builder passes only raw content, never a filename/basename). Absent
    // `manifestExtractionRunner`, this degrades to "no candidate" — see that option's own doc
    // comment.
    if (!this.manifestExtractionRunner) return null;
    const setupPyName = await this.manifestExtractionRunner.extractManifestName("setup.py", manifestContent, this.timeoutMicros);
    return setupPyName === null ? null : normalizePythonPackageName(setupPyName);
  }

  /** `pyproject.toml`'s own declared project name: `[project].name` (PEP 621, the modern/standard
   *  location), falling back to the legacy `[tool.poetry].name` (Poetry's own pre-PEP-621
   *  convention). Returns `null` for content that isn't valid TOML at all (the common case being a
   *  `setup.py`, which `extractCandidateName` then tries via `manifestExtractionRunner`), or that
   *  parses fine but declares neither field as a non-empty string. */
  private tryExtractFromPyprojectToml(manifestContent: string): string | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = parseToml(manifestContent);
    } catch {
      return null;
    }

    const projectName = readNonEmptyStringField(parsed.project, "name");
    if (projectName !== null) return projectName;

    const tool = parsed.tool;
    const poetry = tool !== null && typeof tool === "object" ? (tool as Record<string, unknown>).poetry : undefined;
    return readNonEmptyStringField(poetry, "name");
  }

  /** Must be awaited once before the first `resolve()` call whenever this resolver owns its
   *  default `TreeSitterCodeParser` — mirrors `TypeScriptCrossFileResolver.preload`'s own
   *  convention. A no-op when the injected `codeParser` doesn't implement the port's optional
   *  `preloadLanguage` (rather than reaching past the port with an `instanceof` check against
   *  the concrete `TreeSitterCodeParser` adapter). */
  async preload(): Promise<void> {
    await this.codeParser.preloadLanguage?.("python");
  }

  // `crossContainerCandidates` (Decision 16, docs/plans/plan-workstream-d.md Phase 1) is now
  // consumed below: an ABSOLUTE import (`from acme.pricing import Calculator`) that fails to
  // resolve within THIS container's own `repoFiles` is matched against the tenant-wide candidate
  // index's declared `pyproject.toml`/`setup.py` package names before falling back to "external,
  // drop" — see `resolveCrossContainerMatch` below. A RELATIVE import (`.`/`..`) that fails to
  // resolve locally is a broken local reference, never guessed at across containers — the same
  // "relative/broken-local is dropped, never checked cross-container" gate the TS/PHP/Go
  // resolvers' own bare/external-specifier wiring already applies.
  async resolve(
    imports: UnresolvedImport[],
    repoFiles: RepoFile[],
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]> {
    const filesByPath = new Map(repoFiles.map((file) => [file.path, file] as const));
    const allDirs = allDirectories(repoFiles);
    const targetAnalysisCache = new Map<string, CodeFileAnalysis | null>();
    // FILTERED (code-review, 2026-09-28): only "pyproject.toml"/"setup.py"-derived candidates
    // ever reach this resolver's own matching — see CrossContainerCandidate.manifestBasename's
    // own doc comment (same reasoning as TypeScriptCrossFileResolver's identical filter).
    const candidatesByPackageName = groupCandidatesByPackageName(
      crossContainerCandidates.filter(
        (candidate) => candidate.manifestBasename === "pyproject.toml" || candidate.manifestBasename === "setup.py",
      ),
    );

    const edges: ResolvedImportEdge[] = [];
    for (const imp of imports) {
      if (!this.supports(imp.language)) continue;
      if (imp.usedBy.length === 0) continue; // nothing referenced it — no edge to attribute

      const isRelative = imp.fromModule.startsWith(".");
      const targetPath = isRelative
        ? resolveRelativeImport(imp, filesByPath)
        : resolveAbsoluteImport(imp.fromModule, allDirs, filesByPath);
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

      if (!isRelative) {
        const crossContainerMatch = this.resolveCrossContainerMatch(imp.fromModule, candidatesByPackageName);
        if (crossContainerMatch) {
          for (const fromQualifiedName of imp.usedBy) {
            edges.push({
              fromQualifiedName,
              // Never guessed — this resolver knows only WHICH container's manifest claims the
              // matched package name, never which of that container's symbols the import
              // actually resolves to. `resolve-cross-file-edges.ts` already treats a `null`
              // `toQualifiedName` as "point at the file entity instead" (its own comment).
              toQualifiedName: null,
              toPath: crossContainerMatch.toPath,
              toModule: crossContainerMatch.toModule,
            });
          }
        }
      }
      // else: a relative import that failed to resolve locally, or an absolute import with no
      // cross-container candidate — dropped, not guessed.
    }
    return edges;
  }

  /** Matches a locally-unresolved ABSOLUTE import's own top-level package segment
   *  (`extractTopLevelPackage`, e.g. `"acme.pricing"` -> `"acme"`, then normalized via
   *  `normalizePythonPackageName`) against the tenant-wide candidate index, grouped by
   *  `packageName` (`groupCandidatesByPackageName`) — i.e. each candidate's own
   *  `pyproject.toml`-declared name, ALSO normalized (see `extractCandidateName`'s own doc
   *  comment for why: PyPA distribution names conventionally use hyphens while the importable
   *  module name can only use underscores — comparing them verbatim would almost never match).
   *  No candidate -> `undefined` (falls back to "external, drop" at the
   *  call site). One or more candidates -> `resolveContainerNameCollision` picks the deterministic
   *  winner (domain/resolve-container-name-collision.ts); MORE than one candidate additionally
   *  fires `cross-container-name-collision` through `onCrossContainerEvent` — that pure function's
   *  own doc comment requires its caller to do this logging, never the function itself. Returns a
   *  synthetic `toPath` (`crossContainerToPath`'s own doc comment) rather than a real target file,
   *  since this resolver was never handed the winning container's own `repoFiles` — only its
   *  manifest-derived name-only candidate summary. */
  private resolveCrossContainerMatch(
    fromModule: string,
    candidatesByPackageName: Map<string, CrossContainerCandidate[]>,
  ): { toPath: string; toModule: string } | undefined {
    return matchCrossContainerCandidate(
      fromModule,
      candidatesByPackageName,
      (module) => normalizePythonPackageName(extractTopLevelPackage(module)),
      (event) => this.onCrossContainerEvent(event),
    );
  }
}

/** A `Record<string, unknown>`'s own field, narrowed to a non-empty string or `null` — shared
 *  narrowing helper for `extractCandidateName`'s two candidate manifest locations
 *  (`[project].name`, `[tool.poetry].name`). `value` itself may be anything TOML can parse into
 *  (including `undefined`/non-object), never assumed to already be a table. */
function readNonEmptyStringField(value: unknown, field: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = (value as Record<string, unknown>)[field];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** The top-level package segment of an absolute import's dotted module path — everything before
 *  the first `.`, e.g. `"acme.pricing"` -> `"acme"`, `"acme"` -> `"acme"`. This is the key
 *  compared, verbatim, against a candidate container's own declared package name — mirrors
 *  `extractPackageNameFromBareSpecifier` (typescript-cross-file-resolver.ts) and
 *  `extractPackageNameFromNamespace` (php-cross-file-resolver.ts) picking the "identity" segment
 *  of their own language's own import/namespace shape. */
function extractTopLevelPackage(fromModule: string): string {
  const dotIndex = fromModule.indexOf(".");
  return dotIndex === -1 ? fromModule : fromModule.slice(0, dotIndex);
}

/** Normalizes a Python package/distribution name for cross-container identity comparison —
 *  lowercases it and collapses any run of `-`/`_`/`.` to a single `_`. This is PEP 503's own
 *  "two names are the same" rule (`re.sub(r"[-_.]+", "-", name).lower()`), adapted to collapse
 *  onto `_` instead of `-` so the result also equals what a real Python import statement can
 *  contain (an import identifier is never allowed to contain a literal `-`). Without this, a
 *  PyPA-conventional distribution name like `"acme-pricing"` (pyproject.toml's own `[project].
 *  name`) would never match the identically-named package's own import form, `acme_pricing`
 *  (code-review fix, 2026-09-28 — see `extractCandidateName`'s own doc comment). Applied to BOTH
 *  sides of every comparison (`extractCandidateName`'s return value and
 *  `resolveCrossContainerMatch`'s own `extractTopLevelPackage` output) so the comparison is
 *  always normalized-to-normalized, never normalized-to-raw. */
function normalizePythonPackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "_");
}

// CODE-REVIEW FIX (2026-09-28): `groupCandidatesByPackageName` and `crossContainerToPath` are now
// imported from cross-file-resolver-shared.ts (were independently redefined here).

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

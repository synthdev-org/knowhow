import type { CodeFileAnalysis } from "./dtos.js";

/**
 * Parses a single source file into chunk units plus intra-file symbols/calls and unresolved
 * imports. Owned by the domain (architecture rule 3); implemented by
 * `adapters/tree-sitter-code-parser.ts`.
 */
export interface CodeParser {
  supports(language: string): boolean;
  // Synchronous — tree-sitter's parse() call is CPU-bound, not I/O, once the grammar is
  // loaded (loading itself is async). Returning a plain value rather than a Promise keeps
  // every call site simple and matches DefaultChunker's own existing synchronous
  // Chunker.chunk(doc): Chunk[] port. `repo`/`branch` are required so `qualifiedName` can be
  // genuinely collision-safe (see dtos.ts's DeclaredSymbol.qualifiedName). `timeoutMicros` is
  // required, not defaulted inside the adapter, so every call site makes its own timeout
  // budget choice explicitly rather than silently inheriting one default.
  parseFile(input: {
    content: string;
    language: string;
    path: string;
    repo: string;
    branch: string;
    timeoutMicros: number;
  }): CodeFileAnalysis | null;
  // null = parse failure (malformed syntax, unsupported construct, or the file exceeds this
  // port's own size/complexity guard). Never throws for a parse-quality reason.

  // Optional — warms a language's grammar ahead of the first parseFile() call for it. Purely a
  // latency optimization (parseFile() lazily loads grammars on demand regardless), so it's
  // optional on the port rather than forcing every CodeParser implementation to have a concept
  // of "preloading" (e.g. one with no lazy-load cost at all). Cross-file resolvers call this
  // via `this.codeParser.preloadLanguage?.(...)` — never by reaching past the port with an
  // `instanceof` check against a concrete adapter.
  preloadLanguage?(language: string): Promise<void>;
}

/**
 * Cross-file import resolution — Phase 4 of docs/plans/plan-code-ast-analysis.md. Owned by the
 * domain (architecture rule 3); implemented per-language by e.g.
 * `adapters/typescript-cross-file-resolver.ts`. `resolve-cross-file-edges.ts` (indexing/app, a
 * later phase) is the sole caller: it re-parses every file in one container, aggregates each
 * file's raw `ImportReference`s into `UnresolvedImport`s, calls `resolve()` once per language
 * present, and maps the returned `ResolvedImportEdge[]` onto the EXISTING
 * `EntityExtractionRelationshipWrite` shape for `GraphStore.upsertEntities` — no new write path
 * (see this phase's "Design revised substantially after plan-review" for why).
 */
export interface UnresolvedImport {
  documentSourceID: string; // matches documents.source_id — the file this import came from
  path: string;
  language: string;
  importedName: string;
  fromModule: string;
  usedBy: string[]; // qualifiedNames
}

export interface ResolvedImportEdge {
  fromQualifiedName: string; // the local symbol that referenced the import
  toQualifiedName: string | null; // the resolved target symbol's qualifiedName when
  // determinable, else null (see "target resolution" below)
  toPath: string; // the resolved target file — always present when resolved
  toModule: string; // raw module specifier, kept for traceability/debugging
}

// AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1, 2026-09-26): new type, the
// tenant-wide candidate index's per-entry shape (spec-code-ast-analysis.md "Ports"/"Scale").
// NEVER carries file content — only what a bare/external-specifier match needs: the declaring
// container's identity and its manifest's declared package name. This is what keeps the
// tenant-wide candidate index O(C) in memory rather than inheriting the "main-thread memory
// footprint of repoFiles" risk (spec's "Scale" section) — a CrossContainerCandidate is
// name-only, never `{ path, language, content }`-shaped like a repoFiles entry.
export interface CrossContainerCandidate {
  containerId: string; // `${repo}#${branch}` — stable, derived, not persisted; used only for
  // deterministic tie-breaking (lexicographically-smallest containerId wins) when two
  // same-tenant containers' manifests claim an identical package name.
  repo: string;
  branch: string;
  packageName: string; // extracted from the candidate container's own manifest during
  // tenant-wide index build — name only, never manifest content.
  // ADDED (code-review, 2026-09-28): the basename of the manifest file `packageName` was
  // extracted from (e.g. "package.json", "composer.json", "go.mod", "pyproject.toml",
  // "setup.py"). `TenantCandidateIndexBuilder` pools every in-tenant container's candidates
  // into ONE array shared across every registered `CrossFileResolver` (it has no per-language
  // knowledge — see this interface's own "GENERIC RESOLVER DISPATCH" reasoning elsewhere).
  // Without this field, two candidates from UNRELATED manifest ecosystems that happen to share
  // a `packageName` string (e.g. a Python `pyproject.toml` declaring `name = "shared-utils"`,
  // normalized to `shared_utils`, colliding with a TypeScript `package.json` literally named
  // `"shared_utils"`) would be indistinguishable to `resolveContainerNameCollision`'s tie-break,
  // letting an import in one language spuriously resolve into a container written in a
  // completely different, incompatible language. Each resolver's own `resolveCrossContainerMatch`
  // must filter `crossContainerCandidates` to the basename(s) it itself owns before grouping by
  // `packageName` — never match across manifest kinds.
  manifestBasename: string;
}

export interface CrossFileResolver {
  supports(language: string): boolean;
  // repoFiles is the current file listing for ONE container (one repository+branch) — full
  // per-file content, used for this container's own relative-import/local-structure resolution.
  // `content` is included (corrected after `plan-review` — the original signature had no way for
  // a resolver to actually read a config file like tsconfig.json/composer.json/go.mod, which
  // every Tier 1 resolver needs; `resolve-cross-file-edges.ts` already reads every file's content
  // for re-parsing, so passing it through here is free, not new I/O).
  //
  // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1, 2026-09-26): this port never
  // reaches across TENANTS — narrowed from the prior "never reaches across containers" invariant.
  // In-tenant cross-container reads are now an explicit, narrower invariant, not the absence of
  // one: `crossContainerCandidates` (third parameter, below) carries the tenant-wide,
  // manifest-derived candidate index so a bare/external specifier can match another in-tenant
  // container's declared package/module name before falling back to "external, drop" — but
  // `repoFiles` itself keeps its existing "one container's full file content" shape unchanged,
  // and this port must never be handed another tenant's data under any circumstance.
  //
  // ASYNC (docs/plans/plan-extend-graph.md Phase 9, "Port-signature correction"): widened from a
  // synchronous return to `Promise<ResolvedImportEdge[]>` — a DECIDED call, not re-litigated
  // per-caller. Every other cross-module port in this repo (`Embedder.embed`, `Enricher`'s five
  // methods, `ChatModel.generateJSON`) is already async; a synchronous `CrossFileResolver` was
  // the one outlier. The four Tier 1 resolvers (typescript/php/go/python) gained `async` on this
  // same change (a pure signature change — none of their bodies do any async work); Java/Kotlin
  // (this phase) are async from the start. `resolve-cross-file-edges.ts`'s existing `async
  // execute()` just gained one `await` at its call site.
  resolve(
    imports: UnresolvedImport[],
    repoFiles: { path: string; language: string; content: string }[],
    // AMENDED (Decision 16): a NEW parameter alongside `repoFiles`, not a widening of
    // `repoFiles` itself and not a new sibling port — see the doc comment above. Every real
    // implementer (the four Tier 1 resolvers plus Java/Kotlin) gains this parameter in the same
    // phase that ships the signature change (docs/plans/plan-workstream-d.md Phase 2); a
    // resolver with nothing cross-container to check (e.g. Go, whose external-package check is
    // module-path-relative, not name-registry-based) is still required to accept the parameter
    // for signature uniformity and may ignore it.
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]>;

  // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1, 2026-09-26): optional — lets
  // each language's resolver own its own manifest-name-extraction logic (e.g. the "name" field
  // of package.json for TypeScript, composer.json for PHP, the `module` directive of go.mod for
  // Go, pyproject.toml/setup.py for Python) so the tenant-wide candidate-index builder can derive
  // a `CrossContainerCandidate.packageName` for a container without itself knowing every
  // language's manifest format or duplicating each resolver's own parsing/extraction logic.
  // Deliberately OPTIONAL rather than a required method on this interface: a resolver with no
  // plausible cross-container match story (or, generically, one whose language has no
  // registry-style package-name concept to extract at all) has nothing to implement here, and
  // forcing a no-op body on every implementer would be ceremony with no real backing behavior —
  // the same "skip ceremony for a single-use concept with no second plausible design" reasoning
  // architecture.md already applies elsewhere. This also lets a future language gain cross-
  // container candidate participation (docs/plans/plan-workstream-d.md Phase 3: PHP/Go/Python)
  // WITHOUT any resolution-scheduler.ts/orchestration change beyond Phase 2's — the tenant-wide
  // index builder discovers this method structurally (`resolver.extractCandidateName?.(...)`),
  // never via a per-language dispatch table that would need editing per new language.
  // Returns `null`, never throws, when the manifest content doesn't contain a recognizable name
  // (malformed/absent field) — mirrors `resolveTargetSymbol`'s own "ambiguous or unmatchable ->
  // null, never guess" convention (cross-file-resolver-shared.ts).
  //
  // ASYNC (docs/plans/plan-workstream-d.md Phase 3, "async port widening"): widened from a
  // synchronous `string | null` return to `Promise<string | null>` — REQUIRED because Python's
  // `setup.py` handling (this same phase) dispatches to an async worker-thread protocol with a
  // main-thread watchdog (`CodeAnalysisWorkerRunner`'s widened `extract-manifest` operation),
  // which cannot be expressed synchronously. Every implementer (TypeScript/PHP/Go, all
  // trivially-synchronous manifest reads with no execution surface) gained `async` on this same
  // change — a pure signature change, none of their bodies do any async work — for signature
  // uniformity across every `CrossFileResolver` implementer, mirroring how `resolve()` itself
  // went async for every implementer regardless of whether a given language's body needed it
  // (see this port's own `resolve()` doc comment, "ASYNC" note above). `tenant-candidate-index-
  // builder.ts`'s dispatch loop just gained one `await` at its call site.
  //
  // `manifestBasename` (code-review fix, 2026-09-28): OPTIONAL second parameter carrying the
  // manifest file's own basename (e.g. `"package.json"`, `"composer.json"`), when the caller
  // knows it — `tenant-candidate-index-builder.ts`'s dispatch loop always passes it now. Content
  // alone is NOT a reliable discriminator between manifest formats: `composer.json` is, like
  // `package.json`, plain JSON with a top-level `"name"` string, so `TypeScriptCrossFileResolver`'s
  // naive `"name"`-field read previously matched a PHP container's `composer.json` too, silently
  // stealing the dispatch loop's "first non-null wins" race ahead of `PhpCrossFileResolver` (which
  // is registered later in `apps/server/src/main.ts`'s `crossFileResolvers` array) and producing a
  // wrong `packageName` (the raw `"name"` field instead of PHP's own PSR-4-namespace extraction)
  // that then never matches any real PHP import — breaking PHP cross-container resolution
  // entirely, silently, with no error or log signal. Every Tier 1 implementer now guards on this
  // parameter, when present, before doing any content-specific parsing — this does NOT reintroduce
  // the per-basename dispatch table the doc comment above deliberately avoids in the ORCHESTRATOR
  // (`tenant-candidate-index-builder.ts` still tries every resolver generically, unaware of which
  // basename belongs to which language); it only lets each resolver correctly recognize its own
  // manifest format instead of guessing from structurally ambiguous content. Optional (not
  // required) so existing direct unit-test call sites that only pass content keep working
  // unchanged — the guard is a no-op when the caller omits it.
  extractCandidateName?(manifestContent: string, manifestBasename?: string): Promise<string | null>;
}

// -----------------------------------------------------------------------
// ManifestExtractionRunner (docs/plans/plan-workstream-d.md Phase 3, "setup.py RCE surface")
// -----------------------------------------------------------------------
// Owned HERE (code-analysis/domain), per architecture rule 3, because `PythonCrossFileResolver`
// — an ADAPTER in THIS package — is the consumer: it needs a way to run `setup.py`'s
// `extractCandidateName` work off the main thread, behind a wall-clock watchdog, WITHOUT this
// package gaining any actual worker_threads/I/O of its own (the "code-analysis/'s zero-I/O leaf
// property is unchanged" invariant the plan's own Security review names). This package therefore
// only ever sees this as an INTERFACE its adapter depends on (constructor injection, optional,
// same convention as `CodeParser`); the one real implementation
// (`packages/indexing/src/adapters/code-analysis/code-analysis-worker-runner.ts`'s
// `CodeAnalysisWorkerRunner.extractManifestName`) lives in `packages/indexing`, which already
// depends on `packages/code-analysis` (never the reverse), and is wired to
// `PythonCrossFileResolver`'s `manifestExtractionRunner` option at `apps/server`'s composition
// root (rule 5/13) — mirroring exactly how `PgDocumentStore` satisfies indexing/domain's own
// `DocumentStore` port without that port living inside `packages/indexing`'s adapters.
//
// `manifestKind` is a literal union (currently just `"setup.py"`), not a bare `string`, so a
// FUTURE manifest format needing this same defense-in-depth (size cap + non-backtracking-safe
// bounded extraction + worker-thread watchdog) widens this one union, reusing the same port and
// the same concrete worker mechanism, rather than either party inventing a second one.
export interface ManifestExtractionRunner {
  /**
   * Extracts a manifest-declared name from `content` (already known to be within
   * `checkManifestSizeCap`'s own byte cap — the CALLER's responsibility, same as every other
   * `extractCandidateName` implementer in this file) by running the actual bounded-regex
   * extraction OFF the main thread, bounded by `timeoutMicros` plus the implementation's own
   * fixed grace buffer.
   *
   * NEVER THROWS — mirrors `CrossFileResolver.extractCandidateName?()`'s own "never throws,
   * returns null when unmatchable" contract for a content-driven outcome (no match, malformed
   * content, the underlying worker crashing, or this operation's own watchdog firing all resolve
   * to `null`, never a rejection). An implementation MAY still throw for a genuine deployment
   * misconfiguration unrelated to any specific manifest's content (e.g. its own worker script
   * missing) — that is an adapter-specific concern outside this port's own content-handling
   * contract, mirroring `CodeAnalysisWorkerRunner.parseFiles`'s identical split.
   */
  extractManifestName(manifestKind: "setup.py", content: string, timeoutMicros: number): Promise<string | null>;
}

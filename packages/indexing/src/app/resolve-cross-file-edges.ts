// ResolveCrossFileEdges — Phase 4's cross-file import-resolution batch job
// (docs/plans/plan-code-ast-analysis.md Phase 4). A background job, NOT part
// of the request-time ingest path (same status as `BuildRaptorTree`/
// `DetectCommunities`) — wired at the composition root under its own
// loop/config namespace (spec-modules.md "Background work"), never invoked
// from ingest-pipeline.ts. indexing/ owns this write (rule 11 — it owns
// `entities`/`links`, and now `code_resolution_cursor`).
//
// NO NEW GRAPHSTORE METHOD, NO NEW WRITE PATH (this phase's own "Design
// revised substantially after plan-review" — the load-bearing decision):
// every resolved edge is mapped onto the EXISTING
// `EntityExtractionRelationshipWrite` shape and written via the EXISTING,
// UNMODIFIED `GraphStore.upsertEntities({entities:[], relationships}, documentId)`
// — `AgeGraphStore.resolveEntityId`'s tenant-wide name lookup already reaches
// entities outside the anchoring `documentId`'s own document, which is
// exactly what a cross-file edge needs.
//
// Runs the six numbered steps this phase's plan text specifies, in order:
//   1. `documentStore.listCodeContainerFiles` — every current file in the
//      container.
//   2. Read the cursor; filter to files changed since `resolved_as_of`, PLUS
//      any file this SAME PROCESS carried over from a prior run's own
//      unresolved imports (`carryOverByContainer` below — an in-memory set,
//      not a new persisted table, per this phase's own "Incremental
//      resolution cursor" design; lost on a process restart, which simply
//      means that one file waits for its own next real change instead of
//      being retried immediately — an explicitly tolerated, self-healing
//      degrade, not a correctness gap).
//   3. Dispatch the filtered file set to a single worker-thread run
//      (`CodeAnalysisWorkerRunner.parseFiles`) — never inline, never one
//      worker per file.
//   4. Aggregate `UnresolvedImport`s per language; call
//      `crossFileResolver.resolve` once PER LANGUAGE, individually
//      try/caught (one language's failure contributes zero edges for that
//      language only).
//   5. Map `ResolvedImportEdge[]` to `EntityExtractionRelationshipWrite[]`,
//      grouped by the calling file; call `graphStore.upsertEntities` once
//      per file, individually try/caught (one file's write failure drops
//      only that file's edges this run, and adds its `sourceID` to the next
//      run's carry-over set).
//   6. On full success (or a run whose only failures were the per-language/
//      per-file isolations above), upsert the cursor with
//      `resolved_as_of = now()`. Any OTHER failure (steps 1/2/3's own calls,
//      or the cursor read/write itself) propagates out of `execute()`
//      uncaught — the cursor is simply never reached, so it stays untouched.

import type { CrossContainerCandidate, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "@knowhow/code-analysis";
import { DEFAULT_TIMEOUT_MICROS } from "@knowhow/code-analysis";

import { deriveFactContext } from "../domain/fact-context.js";
import type { CodeContainerFile, EntityExtractionEntityWrite, EntityExtractionRelationshipWrite } from "../domain/dtos.js";
import type { CodeAnalysisWorkerRunner, CodeResolutionCursorStore, DocumentStore, GraphStore } from "../domain/ports.js";

export interface ResolveCrossFileEdgesDeps {
  documentStore: Pick<DocumentStore, "listCodeContainerFiles">;
  cursorStore: CodeResolutionCursorStore;
  /** One resolver per language this deployment covers — Phase 4 wires
   * exactly one (`TypeScriptCrossFileResolver`); Phase 5 adds PHP/Go/Python
   * to the SAME list, no orchestration change needed here. */
  crossFileResolvers: readonly CrossFileResolver[];
  graphStore: Pick<GraphStore, "upsertEntities">;
  workerRunner: CodeAnalysisWorkerRunner;
  /** Batch-job re-parse timeout budget, in microseconds — defaults to
   * `@knowhow/code-analysis`'s own `DEFAULT_TIMEOUT_MICROS` (5s), which that
   * package's own doc comment already names as "aimed at Phase 4's batch
   * job" (deliberately looser than ingest-time's 500ms single-file budget). */
  parseTimeoutMicros?: number;
  /** Injected so tests never depend on the real clock (rule-testing rule 6). */
  now?: () => Date;
  /** Fires once per language whose `resolve()` call threw — carries the
   * failing language, this container's `(repo, branch)`, and the raw error.
   * Defaults to a `console.warn` (same convention as `BuildRaptorTree`'s
   * `onClusterFailure`). */
  onLanguageResolveFailure?: (context: { language: string; repo: string; branch: string }, error: unknown) => void;
  /** Fires once per file whose `upsertEntities` call threw — carries the
   * file's path/sourceID and the raw error (whose own message already names
   * the unresolved target reference for an `UnresolvableEntityReferenceError`
   * — see `age-graph-store.ts`'s own message format). Defaults to a
   * `console.warn`. */
  onFileWriteFailure?: (context: { sourceID: string; path: string }, error: unknown) => void;
  /** Fires once per worker crash — carries the in-flight file's path/
   * sourceID and the raw error, logged under a DISTINCT event name
   * (`code-analysis-worker-crashed`) from either failure above. Defaults to
   * a `console.warn`. */
  onWorkerCrash?: (context: { sourceID: string; path: string }, error: unknown) => void;
}

export interface ResolveCrossFileEdgesResult {
  /** Every current file in the container, before cursor filtering. */
  filesConsidered: number;
  /** The subset actually re-parsed this run (cursor-stale + carried-over). */
  filesParsed: number;
  /** `filesConsidered - filesParsed` — the Performance NFR's own headline
   * "re-parses nothing" number on an unchanged second run. */
  filesSkippedByCursor: number;
  /** Resolved cross-file edges written this run (across every calling file
   * that succeeded). */
  importsResolved: number;
  /** Languages whose `resolve()` call threw this run (isolated — did not
   * abort other languages). */
  languageFailures: number;
  /** Files whose `upsertEntities` call threw this run (isolated — did not
   * abort other files). */
  fileWriteFailures: number;
  /** Files carried over into the NEXT run's own filter (unresolved imports,
   * a worker crash, or a write failure this run). */
  carriedOverFileCount: number;
  /** Whether `code_resolution_cursor` was advanced this run. Always `true`
   * on return (a failure OUTSIDE the isolated per-language/per-file/
   * worker-crash paths propagates out of `execute()` instead of reaching
   * this return at all — see this file's own header). */
  cursorAdvanced: boolean;
  /** Wall-clock time spent in this run's `execute()` body (steps 1-6
   * inclusive), in milliseconds — measured with the same injectable `now()`
   * dependency already used for the cursor watermark above (rule-testing
   * rule 6: no second clock mechanism). Closes `spec-code-ast-analysis.md`'s
   * Observability NFR ("Cross-file resolution run outcomes... logged per
   * container per run") — until this field existed, no duration signal for
   * this job existed anywhere in the system (docs/plans/plan-extend-graph.md
   * Phase 3). */
  durationMs: number;
  /** ADDED (docs/plans/plan-workstream-d.md Phase 4, "cross-container resolution rate"):
   * cross-container edges (an `edge.toPath` pointing at a DIFFERENT container than this run's own
   * `(repo, branch)` — see `isCrossContainerEdge` below) successfully written to the graph this
   * run. Only incremented inside Step 5's write success branch, mirroring `importsResolved`'s own
   * "only counts once it's actually in the graph" convention — never incremented for an edge whose
   * owning file's write failed (see `crossContainerEdgesDropped` below for that case). Feeds
   * `crossContainerResolutionRate` (packages/indexing/src/domain/cross-container-resolution-rate.ts)
   * via `resolution-scheduler.ts`'s own per-tenant trailing window; this field is purely additive
   * — every existing caller of `execute()` that ignores it is unaffected. */
  crossContainerEdgesResolved: number;
  /** ADDED (docs/plans/plan-workstream-d.md Phase 4): cross-container edges this run's resolver
   * computed but that never made it into the graph because their OWNING FILE's write failed (the
   * same per-file write-failure isolation `fileWriteFailures`/`onFileWriteFailure` already track —
   * this field just narrows that count to the cross-container subset). Carried over to the next
   * run via the existing carry-over mechanism like every other failed write, but counted here as
   * "dropped this tick" for the resolution-rate metric.
   *
   * Deliberately does NOT count an import that a resolver's own bare/external-specifier matching
   * never found a cross-container candidate for in the first place (that "external, drop" degrade
   * happens entirely inside each language's `CrossFileResolver.resolve()` — see that port's own
   * doc comment — and is invisible at this layer, since `resolve()` returns only the edges it DID
   * produce, nothing about the ones it didn't). Widening `CrossFileResolver` to also report
   * near-miss candidates would require touching all six resolver adapters, which is out of this
   * phase's scope (a purely additive, orchestration-level metric) — see this plan's own Phase 4
   * "out-of-scope observations" for why the metric's name is narrower than it might first suggest. */
  crossContainerEdgesDropped: number;
}

/** An edge is "cross-container" when its `toPath` points at a DIFFERENT `(repo, branch)` than the
 *  container currently being resolved — every `ResolvedImportEdge.toPath` is already
 *  `${repo}:${branch}:${path}` (see this file's own header/`fileEntityName`), whether it came from
 *  this container's own local resolution or a `TypeScriptCrossFileResolver`-style cross-container
 *  candidate match (`crossContainerToPath`'s synthetic `#external-package:<name>` path segment),
 *  so this check needs no resolver-specific knowledge of *how* the match was made. */
function isCrossContainerEdge(edge: ResolvedImportEdge, repo: string, branch: string): boolean {
  return !edge.toPath.startsWith(`${repo}:${branch}:`);
}

function defaultOnLanguageResolveFailure(context: { language: string; repo: string; branch: string }, error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(`indexing/: ResolveCrossFileEdges skipped a language's resolve() after a failure — will retry next run`, {
    ...context,
    error: error instanceof Error ? { name: error.name, message: error.message } : error,
  });
}

function defaultOnFileWriteFailure(context: { sourceID: string; path: string }, error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(
    `indexing/: ResolveCrossFileEdges dropped one file's resolved cross-file edges after a write failure — will retry next run`,
    { file: context, error },
  );
}

function defaultOnWorkerCrash(context: { sourceID: string; path: string }, error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn("code-analysis-worker-crashed", { file: context, error });
}

/** `${repo}:${branch}:${path}` — the exact `entities.name` convention
 * `ingest-pipeline.ts`'s `buildStaticEntityExtractionWrite` already writes
 * for a file entity (this file's own qualifiedName-prefix convention, kept
 * in exactly one place there and mirrored here, not reimplemented). */
function fileEntityName(repo: string, branch: string, path: string): string {
  return `${repo}:${branch}:${path}`;
}

/** A `DeclaredSymbol.qualifiedName`'s owning file entity name is everything
 * before its own `#symbolPath` suffix (same convention). */
function fileEntityNameOfQualifiedName(qualifiedName: string): string {
  const hashIndex = qualifiedName.indexOf("#");
  return hashIndex === -1 ? qualifiedName : qualifiedName.slice(0, hashIndex);
}

/** Step 5's write batch size — bounds how many `graphStore.upsertEntities` calls run
 *  concurrently within one container's run rather than firing every changed file's write at
 *  once. Deliberately conservative: `main.ts`'s default pool (no explicit `max`, so `pg`'s own
 *  default of 10) is SHARED with migrations, mcp-server, wiki, and every other indexing job, so
 *  this leaves headroom rather than claiming most of the pool for one container's resolution
 *  run. */
const WRITE_CONCURRENCY_LIMIT = 8;

export class ResolveCrossFileEdges {
  /** In-memory, per-container carry-over set from each container's own
   * PRIOR run — see this file's own header for why this is deliberately
   * not persisted. Keyed by `${tenantID}:${repo}:${branch}`. */
  private readonly carryOverByContainer = new Map<string, Set<string>>();

  constructor(private readonly deps: ResolveCrossFileEdgesDeps) {}

  // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2, 2026-09-26): gains a fourth,
  // required parameter — `resolution-scheduler.ts`'s own `CrossFileEdgeResolver.execute()` port
  // widened to match (see that file's own header comment). Built ONCE per tenant per tick by
  // `TenantCandidateIndexBuilder` and threaded into every container's call for that tenant this
  // tick — this method itself does no building, only forwarding, at Step 4 below.
  async execute(
    tenantID: string,
    repo: string,
    branch: string,
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolveCrossFileEdgesResult> {
    const now = this.deps.now ?? (() => new Date());

    const containerKey = `${tenantID}:${repo}:${branch}`;
    const priorCarryOver = this.carryOverByContainer.get(containerKey) ?? new Set<string>();

    // Snapshot the cursor watermark before fetching files, not after this run's writes complete —
    // otherwise a file updated concurrently between the fetch below and the cursor advance at the
    // end of this method would have its (stale, already-parsed) `updatedAt` fall before the
    // advanced cursor, permanently hiding its real update from every future run's `filesToParse`
    // filter until it changes again (code-review finding).
    const runStartedAt = now();

    // Step 1.
    const allFiles = await this.deps.documentStore.listCodeContainerFiles(tenantID, repo, branch);

    // Step 2.
    const resolvedAsOf = await this.deps.cursorStore.getResolvedAsOf(tenantID, repo, branch);
    const resolvedAsOfMs = resolvedAsOf === null ? null : new Date(resolvedAsOf).getTime();
    const filesToParse = allFiles.filter(
      (file) => resolvedAsOfMs === null || new Date(file.updatedAt).getTime() > resolvedAsOfMs || priorCarryOver.has(file.sourceID),
    );

    // Step 3.
    const nextCarryOver = new Set<string>();
    const parseResults = await this.parseAll(filesToParse, repo, branch, nextCarryOver);

    // Step 4: aggregate per language, resolve per language (isolated).
    const importsByLanguage = aggregateImportsByLanguage(filesToParse, parseResults);
    const repoFiles = allFiles.map((file) => ({ path: file.path, language: file.language, content: file.content }));

    // Exclude THIS container's own entry from the tenant-wide candidate index before it ever
    // reaches a resolver (code-review finding): `crossContainerCandidates` is built tenant-wide by
    // `TenantCandidateIndexBuilder` and includes every in-tenant container, including this one. A
    // locally-unresolved import that happens to share this container's own manifest-declared
    // package name would otherwise cross-container-match itself, producing a synthetic
    // self-referential edge instead of correctly falling through to "external, drop" — no resolver
    // does its own self-filtering, so it belongs here, once, for every language.
    const externalCandidates = crossContainerCandidates.filter(
      (candidate) => !(candidate.repo === repo && candidate.branch === branch),
    );

    const { resolvedEdges, languageFailures } = await this.resolveByLanguage(
      importsByLanguage,
      repoFiles,
      externalCandidates,
      { repo, branch },
    );

    // Files whose raw imports never produced a matching resolved edge this run are carried over so
    // a now-existing target gets picked up next run without waiting for the file itself to change.
    for (const sourceID of unresolvedImportFiles(filesToParse, parseResults, resolvedEdges, repo, branch)) {
      nextCarryOver.add(sourceID);
    }

    // Step 5: map + write, grouped by calling file, isolated per file.
    const writes = await this.writeEdges(allFiles, resolvedEdges, repo, branch, nextCarryOver);

    // Step 6: full success (or only isolated failures above) -> advance the
    // cursor. Any OTHER failure already propagated out of this method by
    // now (steps 1-3's own calls are not wrapped), so reaching this line at
    // all already means only isolated failures occurred, if any.
    this.carryOverByContainer.set(containerKey, nextCarryOver);
    await this.deps.cursorStore.upsertResolvedAsOf(tenantID, repo, branch, runStartedAt.toISOString());

    // Measured around the whole six-step body above, using the same `now()`
    // dependency `runStartedAt` already reuses — never a second clock.
    const durationMs = now().getTime() - runStartedAt.getTime();

    return {
      filesConsidered: allFiles.length,
      filesParsed: filesToParse.length,
      filesSkippedByCursor: allFiles.length - filesToParse.length,
      importsResolved: writes.importsResolved,
      languageFailures,
      fileWriteFailures: writes.fileWriteFailures,
      carriedOverFileCount: nextCarryOver.size,
      cursorAdvanced: true,
      durationMs,
      crossContainerEdgesResolved: writes.crossContainerEdgesResolved,
      crossContainerEdgesDropped: writes.crossContainerEdgesDropped,
    };
  }

  private async parseAll(filesToParse: CodeContainerFile[], repo: string, branch: string, nextCarryOver: Set<string>): Promise<ParseResults> {
    const onWorkerCrash = this.deps.onWorkerCrash ?? defaultOnWorkerCrash;
    return this.deps.workerRunner.parseFiles(
      filesToParse.map((file) => ({
        sourceID: file.sourceID,
        content: file.content,
        language: file.language,
        path: file.path,
        repo,
        branch,
      })),
      this.deps.parseTimeoutMicros ?? DEFAULT_TIMEOUT_MICROS,
      (context, error) => {
        nextCarryOver.add(context.sourceID);
        onWorkerCrash(context, error);
      },
    );
  }

  private async resolveByLanguage(
    importsByLanguage: Map<string, UnresolvedImport[]>,
    repoFiles: { path: string; language: string; content: string }[],
    externalCandidates: CrossContainerCandidate[],
    container: { repo: string; branch: string },
  ): Promise<{ resolvedEdges: ResolvedImportEdge[]; languageFailures: number }> {
    const onLanguageResolveFailure = this.deps.onLanguageResolveFailure ?? defaultOnLanguageResolveFailure;
    let languageFailures = 0;
    const resolvedEdges: ResolvedImportEdge[] = [];
    for (const [language, imports] of importsByLanguage) {
      const resolver = this.deps.crossFileResolvers.find((candidate) => candidate.supports(language));
      if (!resolver) continue; // no resolver wired for this language yet — zero edges, not a failure.
      try {
        // Third parameter: the tenant-wide cross-container candidate index (Decision 16,
        // docs/plans/plan-workstream-d.md Phase 1/2). A tenant whose index build failed upstream
        // arrives with `[]`, reproducing intra-container-only behaviour — never an error here.
        // Filtered to `externalCandidates` so a self-referential manifest-name match can't occur.
        resolvedEdges.push(...(await resolver.resolve(imports, repoFiles, externalCandidates)));
      } catch (error) {
        languageFailures++;
        onLanguageResolveFailure({ language, ...container }, error);
      }
    }
    return { resolvedEdges, languageFailures };
  }

  // Each file's write is isolated (try/caught) and targets a distinct documentId anchor, so there's
  // no ordering dependency between them — dispatched concurrently, but capped in batches of
  // WRITE_CONCURRENCY_LIMIT: an unbounded Promise.all would risk pool exhaustion within a single
  // container (a big rebase/first-ever run can touch hundreds of files at once).
  private async writeEdges(
    allFiles: CodeContainerFile[],
    resolvedEdges: ResolvedImportEdge[],
    repo: string,
    branch: string,
    nextCarryOver: Set<string>,
  ): Promise<WriteTotals> {
    const onFileWriteFailure = this.deps.onFileWriteFailure ?? defaultOnFileWriteFailure;
    const filesByEntityName = new Map<string, CodeContainerFile>(allFiles.map((file) => [fileEntityName(repo, branch, file.path), file]));
    const edgesByFile = new Map<string, ResolvedImportEdge[]>();
    for (const edge of resolvedEdges) {
      pushTo(edgesByFile, fileEntityNameOfQualifiedName(edge.fromQualifiedName), edge);
    }
    const totals: WriteTotals = { fileWriteFailures: 0, importsResolved: 0, crossContainerEdgesResolved: 0, crossContainerEdgesDropped: 0 };
    const fileWrites = Array.from(edgesByFile.entries());
    for (let i = 0; i < fileWrites.length; i += WRITE_CONCURRENCY_LIMIT) {
      await Promise.all(
        fileWrites.slice(i, i + WRITE_CONCURRENCY_LIMIT).map(async ([owningFileEntityName, edges]) => {
          const callingFile = filesByEntityName.get(owningFileEntityName);
          if (!callingFile) return; // defensive — every fromQualifiedName's file must exist in this container.
          const relationships = buildRelationships(edges, callingFile);
          const crossContainerCount = edges.filter((edge) => isCrossContainerEdge(edge, repo, branch)).length;
          try {
            await this.deps.graphStore.upsertEntities(
              { entities: syntheticTargetsOf(edges, repo, branch), relationships },
              callingFile.documentId,
            );
            totals.importsResolved += relationships.length;
            totals.crossContainerEdgesResolved += crossContainerCount;
          } catch (error) {
            totals.fileWriteFailures++;
            totals.crossContainerEdgesDropped += crossContainerCount;
            nextCarryOver.add(callingFile.sourceID);
            onFileWriteFailure({ sourceID: callingFile.sourceID, path: callingFile.path }, error);
          }
        }),
      );
    }
    return totals;
  }
}

interface WriteTotals {
  fileWriteFailures: number;
  importsResolved: number;
  crossContainerEdgesResolved: number;
  crossContainerEdgesDropped: number;
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

type ParseResults = Awaited<ReturnType<ResolveCrossFileEdgesDeps["workerRunner"]["parseFiles"]>>;

function aggregateImportsByLanguage(filesToParse: CodeContainerFile[], parseResults: ParseResults): Map<string, UnresolvedImport[]> {
  const importsByLanguage = new Map<string, UnresolvedImport[]>();
  for (const file of filesToParse) {
    const analysis = parseResults.get(file.sourceID);
    if (!analysis) continue; // crashed, or the worker's own try/catch degrade — nothing to aggregate.
    for (const imp of analysis.imports) {
      pushTo(importsByLanguage, file.language, {
        documentSourceID: file.sourceID,
        path: file.path,
        language: file.language,
        importedName: imp.importedName,
        fromModule: imp.fromModule,
        usedBy: imp.usedBy,
      });
    }
  }
  return importsByLanguage;
}

/** sourceIDs of files with at least one referenced import that no resolved edge covers. */
function unresolvedImportFiles(
  filesToParse: CodeContainerFile[],
  parseResults: ParseResults,
  resolvedEdges: ResolvedImportEdge[],
  repo: string,
  branch: string,
): string[] {
  const resolvedModulesByFile = new Map<string, Set<string>>();
  for (const edge of resolvedEdges) {
    const owningFile = fileEntityNameOfQualifiedName(edge.fromQualifiedName);
    const modules = resolvedModulesByFile.get(owningFile) ?? new Set<string>();
    modules.add(edge.toModule);
    resolvedModulesByFile.set(owningFile, modules);
  }
  const result: string[] = [];
  for (const file of filesToParse) {
    const analysis = parseResults.get(file.sourceID);
    if (!analysis) continue; // already carried over via the worker-crash path.
    const resolvedModules = resolvedModulesByFile.get(fileEntityName(repo, branch, file.path));
    if (analysis.imports.some((imp) => imp.usedBy.length > 0 && !resolvedModules?.has(imp.fromModule))) {
      result.push(file.sourceID);
    }
  }
  return result;
}

function buildRelationships(edges: ResolvedImportEdge[], callingFile: CodeContainerFile): EntityExtractionRelationshipWrite[] {
  return edges.map((edge) => {
    // `edge.toPath` is already `${repo}:${branch}:${path}` — exactly `fileEntityName`'s format.
    const toEntity: EntityExtractionEntityWrite =
      edge.toQualifiedName !== null ? { type: "symbol", name: edge.toQualifiedName } : { type: "file", name: edge.toPath };
    return {
      fromEntity: { type: "symbol", name: edge.fromQualifiedName },
      toEntity,
      rel: "calls",
      factContext: deriveFactContext(callingFile.contextDefaults, callingFile.assertedAt),
    };
  });
}

// A cross-container match targets a synthetic `#external-package:<name>` file entity no ingest ever
// wrote, so it must be created in the same call or the graph store rejects the relationship.
function syntheticTargetsOf(edges: ResolvedImportEdge[], repo: string, branch: string): EntityExtractionEntityWrite[] {
  const targets = new Map<string, EntityExtractionEntityWrite>();
  for (const edge of edges) {
    if (edge.toQualifiedName === null && isCrossContainerEdge(edge, repo, branch)) {
      targets.set(edge.toPath, { type: "file", name: edge.toPath });
    }
  }
  return [...targets.values()];
}

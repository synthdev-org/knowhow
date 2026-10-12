// Unit coverage for `ResolveCrossFileEdges`'s OWN orchestration logic
// (docs/plans/plan-code-ast-analysis.md Phase 4's own testing brief) — every
// port faked, no real Postgres, no real worker_threads.Worker (rule-testing
// rule 1/4). `TypeScriptCrossFileResolver`'s own resolution algorithm has
// its own unit tests already (adapters/__tests__/typescript-cross-file-
// resolver.test.ts, a prior phase) — not duplicated here.

import { describe, expect, it, vi } from "vitest";

import type { CrossContainerCandidate, CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "@knowhow/code-analysis";
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { CodeContainerFile, ContextDefaults, EntityExtractionRelationshipWrite } from "../domain/dtos.js";
import type { CodeAnalysisWorkerParseInput } from "../domain/ports.js";
import { ResolveCrossFileEdges, type ResolveCrossFileEdgesDeps } from "./resolve-cross-file-edges.js";

const TENANT_ID = "tenant-1";
const REPO = "acme/repo";
const BRANCH = "main";

// Every test below except "ResolveCrossFileEdges — crossContainerCandidates threading" is about
// orchestration unrelated to Decision 16's tenant-wide candidate index — they all pass this
// fixed empty list as `execute()`'s new fourth, required parameter.
const NO_CANDIDATES: CrossContainerCandidate[] = [];

const CONTEXT_DEFAULTS: ContextDefaults = { scopes: ["global"], trustTier: 2, sensitivity: "internal" };

function fixtureFile(overrides: Partial<CodeContainerFile> & Pick<CodeContainerFile, "sourceID" | "documentId" | "path">): CodeContainerFile {
  return {
    language: "typescript",
    content: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    contextDefaults: CONTEXT_DEFAULTS,
    assertedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function fakeDocumentStore(files: CodeContainerFile[]) {
  return { listCodeContainerFiles: vi.fn(async () => files) };
}

function fakeCursorStore(initial: string | null = null) {
  let resolvedAsOf = initial;
  const upserts: Array<{ tenantID: string; repo: string; branch: string; resolvedAsOf: string }> = [];
  return {
    upserts,
    getResolvedAsOf: vi.fn(async () => resolvedAsOf),
    upsertResolvedAsOf: vi.fn(async (tenantID: string, repo: string, branch: string, value: string) => {
      resolvedAsOf = value;
      upserts.push({ tenantID, repo, branch, resolvedAsOf: value });
    }),
  };
}

function fakeWorkerRunner(resultsBySourceID: Map<string, CodeFileAnalysis | null>) {
  const calls: Array<readonly CodeAnalysisWorkerParseInput[]> = [];
  return {
    calls,
    parseFiles: vi.fn(async (files: readonly CodeAnalysisWorkerParseInput[]) => {
      calls.push(files);
      const result = new Map<string, CodeFileAnalysis | null>();
      for (const file of files) {
        if (resultsBySourceID.has(file.sourceID)) {
          result.set(file.sourceID, resultsBySourceID.get(file.sourceID)!);
        }
      }
      return result;
    }),
    // docs/plans/plan-workstream-d.md Phase 3 widened `CodeAnalysisWorkerRunner` with this second
    // operation — `resolve-cross-file-edges.ts` itself never calls it (only `PythonCrossFile
    // Resolver.extractCandidateName`, via `TenantCandidateIndexBuilder`, does), so this fake never
    // needs to do anything beyond satisfying the port's shape for these tests.
    extractManifestName: vi.fn(async () => {
      throw new Error("extractManifestName must not be called by resolve-cross-file-edges.ts's own tests");
    }),
  };
}

function fakeResolver(
  language: string,
  resolve: (imports: UnresolvedImport[], repoFiles: unknown) => ResolvedImportEdge[],
): CrossFileResolver & { crossContainerCandidateCalls: CrossContainerCandidate[][] } {
  const crossContainerCandidateCalls: CrossContainerCandidate[][] = [];
  return {
    crossContainerCandidateCalls,
    supports: (candidate: string) => candidate === language,
    // Wrapped in `async` (docs/plans/plan-extend-graph.md Phase 9's port-signature widening) —
    // `resolve`'s own synchronous body (including a synchronous `throw`, per the
    // "one language's resolve() throws" test below) is preserved unchanged; wrapping it in an
    // async function turns a synchronous throw into a rejected promise automatically, which is
    // exactly what the real async resolvers' own failure mode looks like now. Also records the
    // third `crossContainerCandidates` argument (Decision 16) for the threading test below —
    // every other test in this file simply never inspects `crossContainerCandidateCalls`.
    resolve: async (imports: UnresolvedImport[], repoFiles: unknown, crossContainerCandidates: CrossContainerCandidate[]) => {
      crossContainerCandidateCalls.push(crossContainerCandidates);
      return resolve(imports, repoFiles);
    },
  };
}

function fakeGraphStore(throwForDocumentId?: string) {
  const calls: Array<{ relationships: EntityExtractionRelationshipWrite[]; documentId: string }> = [];
  const entityBundles: unknown[][] = [];
  return {
    calls,
    entityBundles,
    upsertEntities: vi.fn(async (bundle: { entities: unknown[]; relationships: unknown[] }, documentId: string) => {
      entityBundles.push(bundle.entities);
      calls.push({ relationships: bundle.relationships as EntityExtractionRelationshipWrite[], documentId });
      if (documentId === throwForDocumentId) {
        const error = new Error("relationship references entity that is neither in this call's own entities nor already stored");
        error.name = "UnresolvableEntityReferenceError";
        throw error;
      }
    }),
  };
}

function analysisWithImport(imp: { importedName: string; fromModule: string; usedBy: string[] }): CodeFileAnalysis {
  return { units: [], imports: [imp] };
}

function baseDeps(overrides: Partial<ResolveCrossFileEdgesDeps>): ResolveCrossFileEdgesDeps {
  return {
    documentStore: fakeDocumentStore([]),
    cursorStore: fakeCursorStore(),
    crossFileResolvers: [],
    graphStore: fakeGraphStore(),
    workerRunner: fakeWorkerRunner(new Map()),
    now: () => new Date("2026-06-01T00:00:00.000Z"),
    onLanguageResolveFailure: () => {},
    onFileWriteFailure: () => {},
    onWorkerCrash: () => {},
    ...overrides,
  };
}

describe("ResolveCrossFileEdges — cursor filtering", () => {
  it("picks only files newer than resolved_as_of, given a mix of stale/fresh updatedAt values", async () => {
    const staleFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/stale.ts`, documentId: "doc-stale", path: "src/stale.ts", updatedAt: "2026-01-01T00:00:00.000Z" });
    const freshFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/fresh.ts`, documentId: "doc-fresh", path: "src/fresh.ts", updatedAt: "2026-05-01T00:00:00.000Z" });

    const documentStore = fakeDocumentStore([staleFile, freshFile]);
    const cursorStore = fakeCursorStore("2026-03-01T00:00:00.000Z");
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(workerRunner.calls).toHaveLength(1);
    expect(workerRunner.calls[0]!.map((f) => f.sourceID)).toEqual([freshFile.sourceID]);
    expect(result.filesConsidered).toBe(2);
    expect(result.filesParsed).toBe(1);
    expect(result.filesSkippedByCursor).toBe(1);
  });

  it("does a full pass (every file) when no cursor row exists yet", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts" });
    const fileB = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/b.ts`, documentId: "doc-b", path: "src/b.ts" });
    const documentStore = fakeDocumentStore([fileA, fileB]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(workerRunner.calls[0]!.map((f) => f.sourceID).sort()).toEqual([fileA.sourceID, fileB.sourceID].sort());
  });

  it("a second run with no file changes re-parses nothing (the incremental property)", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts", updatedAt: "2026-01-01T00:00:00.000Z" });
    const documentStore = fakeDocumentStore([fileA]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES); // first run: full pass, advances cursor to "now" (2026-06-01).
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES); // second run: fileA's updatedAt predates the new cursor.

    expect(workerRunner.calls).toHaveLength(2);
    expect(workerRunner.calls[1]).toEqual([]);
  });
});

// Decision 16 (docs/plans/plan-workstream-d.md Phase 1/2) — `execute()`'s new fourth,
// required `crossContainerCandidates` parameter is forwarded verbatim to every language
// resolver's own `resolve()` call. Building the tenant-wide index itself is
// `TenantCandidateIndexBuilder`'s job (adapters/scheduler/tenant-candidate-index-builder.ts,
// its own unit suite) — this method only threads the value it's handed.
describe("ResolveCrossFileEdges — crossContainerCandidates threading", () => {
  it("forwards the exact crossContainerCandidates it was called with to resolver.resolve()", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts", language: "typescript" });
    const documentStore = fakeDocumentStore([fileA]);
    const workerRunner = fakeWorkerRunner(
      new Map([[fileA.sourceID, analysisWithImport({ importedName: "helper", fromModule: "lodash", usedBy: [`${REPO}:${BRANCH}:src/a.ts#main`] })]]),
    );
    const resolver = fakeResolver("typescript", () => []);
    const candidates: CrossContainerCandidate[] = [
      { containerId: "acme/other#main", repo: "acme/other", branch: "main", packageName: "lodash", manifestBasename: "package.json" },
    ];

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver] }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, candidates);

    expect(resolver.crossContainerCandidateCalls).toEqual([candidates]);
  });

  it("forwards an empty crossContainerCandidates list unchanged (a degraded/intra-container-only tick)", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts", language: "typescript" });
    const documentStore = fakeDocumentStore([fileA]);
    const workerRunner = fakeWorkerRunner(
      new Map([[fileA.sourceID, analysisWithImport({ importedName: "helper", fromModule: "./helper", usedBy: [`${REPO}:${BRANCH}:src/a.ts#main`] })]]),
    );
    const resolver = fakeResolver("typescript", () => []);

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver] }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(resolver.crossContainerCandidateCalls).toEqual([[]]);
  });
});

// docs/plans/plan-workstream-d.md Phase 2 — a tenant-wide index-build failure/timeout is
// resolution-scheduler.ts's own concern to detect (its own test suite covers that half: invoking
// onTenantIndexBuildError/onTenantIndexBuildTimeout and continuing the tick). What THIS file's
// own orchestration must prove is the other half of that contract, documented in this file's own
// header comment (Step 4's inline comment: "A tenant whose index build failed/timed out upstream
// still reaches here with `crossContainerCandidates: []` ... which reproduces exactly today's
// intra-container-only behavior for that tenant this tick — never an error at this layer."):
// execute() never special-cases an empty crossContainerCandidates array as a failure condition —
// a run given one still completes normally end-to-end, degrading to intra-container-only
// resolution rather than aborting.
describe("ResolveCrossFileEdges — tenant-wide index-build failure degrade", () => {
  it("completes the run end-to-end via intra-container-only resolution, rather than aborting, when crossContainerCandidates is empty (the upstream index-build-failure/timeout degrade)", async () => {
    const callerFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/caller.ts`, documentId: "doc-caller", path: "src/caller.ts" });
    const targetFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/target.ts`, documentId: "doc-target", path: "src/target.ts" });
    const documentStore = fakeDocumentStore([callerFile, targetFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([[callerFile.sourceID, analysisWithImport({ importedName: "target", fromModule: "./target", usedBy: [`${REPO}:${BRANCH}:src/caller.ts#main`] })]]),
    );

    // Resolved purely from repoFiles' own local/relative-import structure — this edge does not
    // depend on crossContainerCandidates at all, which is exactly what "intra-container-only
    // resolution" means for a real resolver.
    const edge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/caller.ts#main`,
      toQualifiedName: `${REPO}:${BRANCH}:src/target.ts#target`,
      toPath: `${REPO}:${BRANCH}:src/target.ts`,
      toModule: "./target",
    };
    const resolver = fakeResolver("typescript", () => [edge]);
    const graphStore = fakeGraphStore();

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver], graphStore }));
    // NO_CANDIDATES stands in for the degraded, empty tenant-wide index a failed/timed-out build
    // upstream would hand execute() this tick.
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(resolver.crossContainerCandidateCalls).toEqual([[]]);
    // The run reached the end (cursor advanced) rather than throwing/aborting, and intra-container
    // resolution still produced and wrote a real edge.
    expect(result.cursorAdvanced).toBe(true);
    expect(result.languageFailures).toBe(0);
    expect(result.fileWriteFailures).toBe(0);
    expect(result.importsResolved).toBe(1);
    expect(graphStore.calls).toHaveLength(1);
    expect(graphStore.calls[0]!.documentId).toBe(callerFile.documentId);
  });
});

// docs/plans/plan-extend-graph.md Phase 3 — closes the cross-file-resolution
// timing/observability gap: `durationMs` is computed around the whole
// execute() body via the SAME injected `now()` the cursor watermark already
// uses (rule-testing rule 6 — no second clock mechanism).
describe("ResolveCrossFileEdges — durationMs", () => {
  it("computes durationMs from the injected clock's elapsed time across the run", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts" });
    const documentStore = fakeDocumentStore([fileA]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    // Advances by 250ms on its second call (the run's own finish timestamp) —
    // every other call in this run (there are exactly two: the cursor-watermark
    // snapshot and the final duration snapshot) returns the start time.
    let calls = 0;
    const now = () => {
      calls += 1;
      return calls === 1 ? new Date("2026-06-01T00:00:00.000Z") : new Date("2026-06-01T00:00:00.250Z");
    };

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner, now }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(result.durationMs).toBe(250);
  });

  it("reports durationMs: 0 when the injected clock does not advance (regression — no NaN/undefined)", async () => {
    const documentStore = fakeDocumentStore([]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(result.durationMs).toBe(0);
  });
});

describe("ResolveCrossFileEdges — per-language resolver isolation", () => {
  it("lets one language's edges through when another language's resolve() throws", async () => {
    const tsFile = fixtureFile({
      sourceID: `${REPO}:${BRANCH}:src/a.ts`,
      documentId: "doc-a",
      path: "src/a.ts",
      language: "typescript",
    });
    const phpFile = fixtureFile({
      sourceID: `${REPO}:${BRANCH}:src/b.php`,
      documentId: "doc-b",
      path: "src/b.php",
      language: "php",
    });

    const documentStore = fakeDocumentStore([tsFile, phpFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([
        [tsFile.sourceID, analysisWithImport({ importedName: "helper", fromModule: "./helper", usedBy: [`${REPO}:${BRANCH}:src/a.ts#main`] })],
        [phpFile.sourceID, analysisWithImport({ importedName: "Helper", fromModule: "./Helper.php", usedBy: [`${REPO}:${BRANCH}:src/b.php#run`] })],
      ]),
    );

    const throwingTsResolver = fakeResolver("typescript", () => {
      throw new Error("boom");
    });
    const phpEdge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/b.php#run`,
      toQualifiedName: `${REPO}:${BRANCH}:src/Helper.php#run`,
      toPath: `${REPO}:${BRANCH}:src/Helper.php`,
      toModule: "./Helper.php",
    };
    const workingPhpResolver = fakeResolver("php", () => [phpEdge]);

    const languageFailures: Array<{ language: string }> = [];
    const graphStore = fakeGraphStore();

    const useCase = new ResolveCrossFileEdges(
      baseDeps({
        documentStore,
        workerRunner,
        crossFileResolvers: [throwingTsResolver, workingPhpResolver],
        graphStore,
        onLanguageResolveFailure: (context) => languageFailures.push({ language: context.language }),
      }),
    );

    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(languageFailures).toEqual([{ language: "typescript" }]);
    expect(result.languageFailures).toBe(1);
    // The PHP file's edge still made it all the way to a graphStore write.
    expect(graphStore.calls).toHaveLength(1);
    expect(graphStore.calls[0]!.documentId).toBe(phpFile.documentId);
    expect(graphStore.calls[0]!.relationships).toHaveLength(1);
  });
});

describe("ResolveCrossFileEdges — edge -> EntityExtractionRelationshipWrite mapping", () => {
  it("maps a resolved symbol target and groups by the calling file's documentId", async () => {
    const callerFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/caller.ts`, documentId: "doc-caller", path: "src/caller.ts" });
    const targetFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/target.ts`, documentId: "doc-target", path: "src/target.ts" });
    const documentStore = fakeDocumentStore([callerFile, targetFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([[callerFile.sourceID, analysisWithImport({ importedName: "target", fromModule: "./target", usedBy: [`${REPO}:${BRANCH}:src/caller.ts#main`] })]]),
    );

    const edge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/caller.ts#main`,
      toQualifiedName: `${REPO}:${BRANCH}:src/target.ts#target`,
      toPath: `${REPO}:${BRANCH}:src/target.ts`,
      toModule: "./target",
    };
    const resolver = fakeResolver("typescript", () => [edge]);
    const graphStore = fakeGraphStore();

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver], graphStore }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(graphStore.calls).toHaveLength(1);
    expect(graphStore.calls[0]!.documentId).toBe(callerFile.documentId);
    expect(graphStore.calls[0]!.relationships).toEqual([
      {
        fromEntity: { type: "symbol", name: `${REPO}:${BRANCH}:src/caller.ts#main` },
        toEntity: { type: "symbol", name: `${REPO}:${BRANCH}:src/target.ts#target` },
        rel: "calls",
        factContext: expect.objectContaining({ epistemicStatus: "stated" }),
      },
    ]);
  });

  it("falls back to a type:'file' toEntity when toQualifiedName is null", async () => {
    const callerFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/caller.ts`, documentId: "doc-caller", path: "src/caller.ts" });
    const documentStore = fakeDocumentStore([callerFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([[callerFile.sourceID, analysisWithImport({ importedName: "*", fromModule: "./wildcard", usedBy: [`${REPO}:${BRANCH}:src/caller.ts#main`] })]]),
    );

    const edge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/caller.ts#main`,
      toQualifiedName: null,
      toPath: `${REPO}:${BRANCH}:src/wildcard.ts`,
      toModule: "./wildcard",
    };
    const resolver = fakeResolver("typescript", () => [edge]);
    const graphStore = fakeGraphStore();

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver], graphStore }));
    await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(graphStore.calls[0]!.relationships[0]!.toEntity).toEqual({
      type: "file",
      name: `${REPO}:${BRANCH}:src/wildcard.ts`,
    });
  });
});

describe("ResolveCrossFileEdges — per-file write isolation", () => {
  it("lets other files' edges write successfully when one file's upsertEntities throws UnresolvableEntityReferenceError, and carries that file's sourceID over to the next run", async () => {
    const failingCaller = fixtureFile({
      sourceID: `${REPO}:${BRANCH}:src/failing.ts`,
      documentId: "doc-failing",
      path: "src/failing.ts",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const okCaller = fixtureFile({
      sourceID: `${REPO}:${BRANCH}:src/ok.ts`,
      documentId: "doc-ok",
      path: "src/ok.ts",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const documentStore = fakeDocumentStore([failingCaller, okCaller]);
    const workerRunner = fakeWorkerRunner(
      new Map([
        [failingCaller.sourceID, analysisWithImport({ importedName: "a", fromModule: "./a", usedBy: [`${REPO}:${BRANCH}:src/failing.ts#main`] })],
        [okCaller.sourceID, analysisWithImport({ importedName: "b", fromModule: "./b", usedBy: [`${REPO}:${BRANCH}:src/ok.ts#main`] })],
      ]),
    );

    const edges: ResolvedImportEdge[] = [
      { fromQualifiedName: `${REPO}:${BRANCH}:src/failing.ts#main`, toQualifiedName: null, toPath: `${REPO}:${BRANCH}:src/a.ts`, toModule: "./a" },
      { fromQualifiedName: `${REPO}:${BRANCH}:src/ok.ts#main`, toQualifiedName: null, toPath: `${REPO}:${BRANCH}:src/b.ts`, toModule: "./b" },
    ];
    const resolver = fakeResolver("typescript", () => edges);
    const graphStore = fakeGraphStore(failingCaller.documentId);

    const fileWriteFailures: Array<{ sourceID: string }> = [];
    const useCase = new ResolveCrossFileEdges(
      baseDeps({
        documentStore,
        workerRunner,
        crossFileResolvers: [resolver],
        graphStore,
        onFileWriteFailure: (context) => fileWriteFailures.push({ sourceID: context.sourceID }),
      }),
    );

    const firstRun = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    // Both files were attempted; the OK file's write succeeded despite the
    // other file's failure in the same container/run.
    expect(graphStore.calls.map((c) => c.documentId).sort()).toEqual([okCaller.documentId, failingCaller.documentId].sort());
    expect(fileWriteFailures).toEqual([{ sourceID: failingCaller.sourceID }]);
    expect(firstRun.fileWriteFailures).toBe(1);
    expect(firstRun.carriedOverFileCount).toBe(1);

    // Second run: both files are now OLDER than the (just-advanced) cursor,
    // so cursor filtering alone would skip both — but the failing file must
    // still be re-parsed because it was carried over.
    const secondRun = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);
    expect(workerRunner.calls[1]!.map((f) => f.sourceID)).toEqual([failingCaller.sourceID]);
    void secondRun;
  });
});

// docs/plans/plan-workstream-d.md Phase 4 — the two ADDITIVE result fields feeding
// crossContainerResolutionRate (packages/indexing/src/domain/cross-container-resolution-rate.ts)
// via resolution-scheduler.ts's own per-tenant trailing window.
describe("ResolveCrossFileEdges — crossContainerEdgesResolved / crossContainerEdgesDropped", () => {
  const OTHER_REPO = "acme/shared-lib";

  it("counts a successfully-written edge whose toPath points at a DIFFERENT container as resolved, and an in-container edge as neither", async () => {
    const callerFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/caller.ts`, documentId: "doc-caller", path: "src/caller.ts" });
    const localFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/local.ts`, documentId: "doc-local", path: "src/local.ts" });
    const documentStore = fakeDocumentStore([callerFile, localFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([
        [callerFile.sourceID, analysisWithImport({ importedName: "shared", fromModule: "@acme/shared", usedBy: [`${REPO}:${BRANCH}:src/caller.ts#main`] })],
        [localFile.sourceID, analysisWithImport({ importedName: "local", fromModule: "./local", usedBy: [`${REPO}:${BRANCH}:src/local.ts#main`] })],
      ]),
    );

    // A cross-container match (synthetic toPath pointing at OTHER_REPO — TypeScriptCrossFileResolver's
    // own crossContainerToPath shape) alongside a plain in-container edge from a different file.
    const crossContainerEdge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/caller.ts#main`,
      toQualifiedName: null,
      toPath: `${OTHER_REPO}:${BRANCH}:#external-package:@acme/shared`,
      toModule: "@acme/shared",
    };
    const inContainerEdge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/local.ts#main`,
      toQualifiedName: `${REPO}:${BRANCH}:src/other.ts#local`,
      toPath: `${REPO}:${BRANCH}:src/other.ts`,
      toModule: "./local",
    };
    const resolver = fakeResolver("typescript", () => [crossContainerEdge, inContainerEdge]);
    const graphStore = fakeGraphStore();

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver], graphStore }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(result.importsResolved).toBe(2); // both edges wrote successfully.
    expect(result.crossContainerEdgesResolved).toBe(1); // only the OTHER_REPO-pointing one counts.
    // The synthetic cross-container target is materialized in the same write; the in-container one is not.
    const allEntities = graphStore.entityBundles.flat();
    expect(allEntities).toEqual([{ type: "file", name: `${OTHER_REPO}:${BRANCH}:#external-package:@acme/shared` }]);
    expect(result.crossContainerEdgesDropped).toBe(0);
  });

  it("returns 0/0 when a run produces no edges at all", async () => {
    const useCase = new ResolveCrossFileEdges(baseDeps({}));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(result.crossContainerEdgesResolved).toBe(0);
    expect(result.crossContainerEdgesDropped).toBe(0);
  });

  it("counts a cross-container edge whose owning file's write fails as dropped, not resolved", async () => {
    const callerFile = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/caller.ts`, documentId: "doc-caller", path: "src/caller.ts" });
    const documentStore = fakeDocumentStore([callerFile]);
    const workerRunner = fakeWorkerRunner(
      new Map([[callerFile.sourceID, analysisWithImport({ importedName: "shared", fromModule: "@acme/shared", usedBy: [`${REPO}:${BRANCH}:src/caller.ts#main`] })]]),
    );

    const crossContainerEdge: ResolvedImportEdge = {
      fromQualifiedName: `${REPO}:${BRANCH}:src/caller.ts#main`,
      toQualifiedName: null,
      toPath: `${OTHER_REPO}:${BRANCH}:#external-package:@acme/shared`,
      toModule: "@acme/shared",
    };
    const resolver = fakeResolver("typescript", () => [crossContainerEdge]);
    // Throws for callerFile's own documentId, so this cross-container edge's write fails.
    const graphStore = fakeGraphStore(callerFile.documentId);

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, workerRunner, crossFileResolvers: [resolver], graphStore }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH, NO_CANDIDATES);

    expect(result.fileWriteFailures).toBe(1);
    expect(result.crossContainerEdgesResolved).toBe(0);
    expect(result.crossContainerEdgesDropped).toBe(1);
  });
});

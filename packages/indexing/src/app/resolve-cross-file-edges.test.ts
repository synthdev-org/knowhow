// Unit coverage for `ResolveCrossFileEdges`'s OWN orchestration logic
// (docs/plans/plan-code-ast-analysis.md Phase 4's own testing brief) — every
// port faked, no real Postgres, no real worker_threads.Worker (rule-testing
// rule 1/4). `TypeScriptCrossFileResolver`'s own resolution algorithm has
// its own unit tests already (adapters/__tests__/typescript-cross-file-
// resolver.test.ts, a prior phase) — not duplicated here.

import { describe, expect, it, vi } from "vitest";

import type { CrossFileResolver, ResolvedImportEdge, UnresolvedImport } from "@knowhow/code-analysis";
import type { CodeFileAnalysis } from "@knowhow/code-analysis";

import type { CodeContainerFile, ContextDefaults, EntityExtractionRelationshipWrite } from "../domain/dtos.js";
import type { CodeAnalysisWorkerParseInput } from "../domain/ports.js";
import { ResolveCrossFileEdges, type ResolveCrossFileEdgesDeps } from "./resolve-cross-file-edges.js";

const TENANT_ID = "tenant-1";
const REPO = "acme/repo";
const BRANCH = "main";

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
  };
}

function fakeResolver(language: string, resolve: (imports: UnresolvedImport[], repoFiles: unknown) => ResolvedImportEdge[]): CrossFileResolver {
  return {
    supports: (candidate: string) => candidate === language,
    // Wrapped in `async` (docs/plans/plan-extend-graph.md Phase 9's port-signature widening) —
    // `resolve`'s own synchronous body (including a synchronous `throw`, per the
    // "one language's resolve() throws" test below) is preserved unchanged; wrapping it in an
    // async function turns a synchronous throw into a rejected promise automatically, which is
    // exactly what the real async resolvers' own failure mode looks like now.
    resolve: async (imports: UnresolvedImport[], repoFiles: unknown) => resolve(imports, repoFiles),
  };
}

function fakeGraphStore(throwForDocumentId?: string) {
  const calls: Array<{ relationships: EntityExtractionRelationshipWrite[]; documentId: string }> = [];
  return {
    calls,
    upsertEntities: vi.fn(async (bundle: { entities: unknown[]; relationships: unknown[] }, documentId: string) => {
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
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH);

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
    await useCase.execute(TENANT_ID, REPO, BRANCH);

    expect(workerRunner.calls[0]!.map((f) => f.sourceID).sort()).toEqual([fileA.sourceID, fileB.sourceID].sort());
  });

  it("a second run with no file changes re-parses nothing (the incremental property)", async () => {
    const fileA = fixtureFile({ sourceID: `${REPO}:${BRANCH}:src/a.ts`, documentId: "doc-a", path: "src/a.ts", updatedAt: "2026-01-01T00:00:00.000Z" });
    const documentStore = fakeDocumentStore([fileA]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    await useCase.execute(TENANT_ID, REPO, BRANCH); // first run: full pass, advances cursor to "now" (2026-06-01).
    await useCase.execute(TENANT_ID, REPO, BRANCH); // second run: fileA's updatedAt predates the new cursor.

    expect(workerRunner.calls).toHaveLength(2);
    expect(workerRunner.calls[1]).toEqual([]);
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
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH);

    expect(result.durationMs).toBe(250);
  });

  it("reports durationMs: 0 when the injected clock does not advance (regression — no NaN/undefined)", async () => {
    const documentStore = fakeDocumentStore([]);
    const cursorStore = fakeCursorStore(null);
    const workerRunner = fakeWorkerRunner(new Map());

    const useCase = new ResolveCrossFileEdges(baseDeps({ documentStore, cursorStore, workerRunner }));
    const result = await useCase.execute(TENANT_ID, REPO, BRANCH);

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

    const result = await useCase.execute(TENANT_ID, REPO, BRANCH);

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
    await useCase.execute(TENANT_ID, REPO, BRANCH);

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
    await useCase.execute(TENANT_ID, REPO, BRANCH);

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

    const firstRun = await useCase.execute(TENANT_ID, REPO, BRANCH);

    // Both files were attempted; the OK file's write succeeded despite the
    // other file's failure in the same container/run.
    expect(graphStore.calls.map((c) => c.documentId).sort()).toEqual([okCaller.documentId, failingCaller.documentId].sort());
    expect(fileWriteFailures).toEqual([{ sourceID: failingCaller.sourceID }]);
    expect(firstRun.fileWriteFailures).toBe(1);
    expect(firstRun.carriedOverFileCount).toBe(1);

    // Second run: both files are now OLDER than the (just-advanced) cursor,
    // so cursor filtering alone would skip both — but the failing file must
    // still be re-parsed because it was carried over.
    const secondRun = await useCase.execute(TENANT_ID, REPO, BRANCH);
    expect(workerRunner.calls[1]!.map((f) => f.sourceID)).toEqual([failingCaller.sourceID]);
    void secondRun;
  });
});

// Unit coverage for RunConfluenceExport — docs/plans/plan-complete-wiki.md
// Phase 5's own Tests subsection: "against faked ConfluenceWriteClient/
// ConfluenceExportPageMapStore/WikiContent — the bulk of this phase's
// coverage." `ConfluenceExportConfigStore`/`ConfluenceExportCredentialCipher`/
// `StructureStore` are also faked (rule-testing rule 4 — ports only) but not
// individually re-announced in that sentence, the same way it doesn't
// re-announce every Phase-4 dependency either.
//
// The write client and page-map store fakes below are STATEFUL, in-memory,
// realistic implementations (not just call-recorders) — mirrors wiki/app's
// own fakes.ts convention ("a test can EITHER assert on the resulting state
// ... OR assert on call args/count") — because several named cases here
// (adoption, version-conflict self-heal, the lease claim/release/fencing
// cases) need REAL create/update/version semantics to exercise correctly,
// not scripted call-by-call responses.

import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { Clock, ConfluenceExportConfig, ConfluenceExportConfigStore } from "../domain/confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import { ConfluenceWriteError } from "../domain/classify-confluence-write-error.js";
import type {
  ConfluenceExportPageMapRecord,
  ConfluenceExportPageMapStore,
  ConfluenceWriteClient,
  ConfluenceWriteClientConfig,
} from "../domain/confluence-export-ports.js";
import type { PageContent, PageKind, PageRef, StructureTree, StructureTreeNode } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { RunConfluenceExport, type RunConfluenceExportDeps } from "./run-confluence-export.js";

const TENANT_ID = "tenant-1";
const SPACE_KEY = "KB";
const ROOT_PAGE_ID = "root-1";
const BASE_URL = "https://example.atlassian.net/wiki";
const DECRYPTED_TOKEN = "decrypted-plaintext-token";
const NOW_ISO = "2026-08-12T00:00:00.000Z";

// --- deterministic clock -----------------------------------------------

function fixedClock(iso: string = NOW_ISO): Clock {
  return { now: () => new Date(iso) };
}

// --- deferred (no sleep-based waits — rule-testing rule 6) --------------

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Flushes pending microtasks without any real wall-clock delay —
 *  deterministic given the fixed, small number of `await`s
 *  `RunConfluenceExport.execute` performs before reaching a gated fake (used
 *  by the concurrent-overlap cases below), not a fixed sleep. */
async function flushMicrotasks(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

// --- fake ConfluenceWriteClient (stateful — real create/update/version
// semantics, mirrors confluence-test-server.ts's own in-memory model) ------

interface FakeConfluencePage {
  id: string;
  spaceKey: string;
  parentId: string;
  title: string;
  storageHtml: string;
  version: number;
}

function createFakeWriteClient(): { client: ConfluenceWriteClient; pages: Map<string, FakeConfluencePage> } {
  const pages = new Map<string, FakeConfluencePage>();

  const findPageByTitle = vi.fn(async (spaceKey: string, title: string) => {
    const match = [...pages.values()].find((page) => page.spaceKey === spaceKey && page.title === title);
    return match ? { id: match.id, version: match.version } : null;
  });

  const createPage = vi.fn(async (spaceKey: string, parentId: string, title: string, storageHtml: string) => {
    const id = `cf-${randomUUID()}`;
    pages.set(id, { id, spaceKey, parentId, title, storageHtml, version: 1 });
    return { id, version: 1 };
  });

  const updatePage = vi.fn(async (pageId: string, title: string, storageHtml: string, version: number) => {
    const existing = pages.get(pageId);
    if (!existing) {
      throw new Error(`fake write client: no such page "${pageId}"`);
    }
    if (existing.version !== version) {
      throw new ConfluenceWriteError("version_conflict", "Confluence write request failed: version conflict (HTTP 409)");
    }
    const updated: FakeConfluencePage = { ...existing, title, storageHtml, version: existing.version + 1 };
    pages.set(pageId, updated);
    return { id: pageId, version: updated.version };
  });

  return { client: { findPageByTitle, createPage, updatePage }, pages };
}

// --- fake ConfluenceExportPageMapStore (stateful) -----------------------

function createFakePageMapStore(): ConfluenceExportPageMapStore {
  const state = new Map<string, ConfluenceExportPageMapRecord>();
  const key = (tenantId: string, wikiPageId: string): string => `${tenantId}:${wikiPageId}`;

  return {
    get: vi.fn(async (tenantId: string, wikiPageId: string) => state.get(key(tenantId, wikiPageId)) ?? null),
    upsert: vi.fn(async (input) => {
      const record: ConfluenceExportPageMapRecord = { ...input, lastSyncedAt: NOW_ISO };
      state.set(key(input.tenantId, input.wikiPageId), record);
      return record;
    }),
    deleteAllForTenant: vi.fn(async (tenantId: string) => {
      for (const mapKey of [...state.keys()]) {
        if (mapKey.startsWith(`${tenantId}:`)) {
          state.delete(mapKey);
        }
      }
    }),
  };
}

// --- fake WikiContent (stateful, built from a small tree fixture) -------

interface FakeWikiPage {
  slug: string;
  title: string;
  kind?: PageKind;
  body?: string;
  children?: FakeWikiPage[];
}

function toStructureTreeNode(page: FakeWikiPage): StructureTreeNode {
  return {
    slug: page.slug,
    title: page.title,
    kind: page.kind ?? "entity",
    children: (page.children ?? []).map(toStructureTreeNode),
  };
}

function pageRefFor(slug: string): string {
  return `wikipage:${slug}-id`;
}

// Deliberately no explicit return-type annotation — letting TypeScript infer
// the precise `vi.fn(async (ref: PageRef): Promise<PageContent> => ...)`
// mock types is what keeps `.mockImplementationOnce`/`.mockRejectedValueOnce`/
// `.getMockImplementation()` correctly typed at every call site below,
// rather than the widened `Mock<Procedure | Constructable>` shape a manual
// `ReturnType<typeof vi.fn>` annotation would produce.
function createFakeWikiContent(tree: FakeWikiPage[]) {
  const bySlug = new Map<string, FakeWikiPage>();
  const index = (nodes: FakeWikiPage[]): void => {
    for (const node of nodes) {
      bySlug.set(node.slug, node);
      if (node.children) index(node.children);
    }
  };
  index(tree);

  const getStructureTree = vi.fn(async (): Promise<StructureTree> => ({ nodes: tree.map(toStructureTreeNode) }));

  const getPage = vi.fn(async (ref: PageRef): Promise<PageContent> => {
    const slug = "slug" in ref ? ref.slug : undefined;
    const page = slug !== undefined ? bySlug.get(slug) : undefined;
    if (!page) {
      throw new Error(`fake wiki content: no page for ref ${JSON.stringify(ref)}`);
    }
    return {
      ref: pageRefFor(page.slug),
      slug: page.slug,
      title: page.title,
      body: page.body ?? `# ${page.title}\n\nBody for ${page.title}.`,
      citations: [],
      memberEntities: [],
      breadcrumbs: [],
      updatedAt: NOW_ISO,
    };
  });

  return { wikiContent: { getPage, getStructureTree } };
}

// --- fake ConfluenceExportConfigStore (stateful lease claim/release) ----

interface FakeConfigStoreState {
  status: "active" | "disabled";
  exportClaimedAt: string | null;
  lastExportAt: string | null;
  lastExportError: string | null;
}

function createFakeConfigStore(overrides: Partial<Pick<ConfluenceExportConfig, "status">> = {}): {
  store: Pick<ConfluenceExportConfigStore, "claimExportLease" | "releaseExportLease" | "recordExportResult">;
  state: FakeConfigStoreState;
  claimExportLease: ReturnType<typeof vi.fn>;
  releaseExportLease: ReturnType<typeof vi.fn>;
  recordExportResult: ReturnType<typeof vi.fn>;
} {
  const state: FakeConfigStoreState = {
    status: overrides.status ?? "active",
    exportClaimedAt: null,
    lastExportAt: null,
    lastExportError: null,
  };

  const claimExportLease = vi.fn(async (tenantId: string, claimedAt: string, leaseDurationMs: number): Promise<ConfluenceExportConfig | null> => {
    if (state.status !== "active") {
      return null;
    }
    const stillActive = state.exportClaimedAt !== null && new Date(claimedAt).getTime() - new Date(state.exportClaimedAt).getTime() < leaseDurationMs;
    if (stillActive) {
      return null;
    }
    state.exportClaimedAt = claimedAt;
    return {
      tenantId,
      baseUrl: BASE_URL,
      spaceKey: SPACE_KEY,
      rootPageId: ROOT_PAGE_ID,
      apiTokenCiphertext: Buffer.from("ciphertext"),
      status: state.status,
      lastExportAt: state.lastExportAt,
      lastExportError: state.lastExportError,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    };
  });

  const releaseExportLease = vi.fn(async (_tenantId: string, claimedAt: string): Promise<void> => {
    if (state.exportClaimedAt === claimedAt) {
      state.exportClaimedAt = null;
    }
  });

  const recordExportResult = vi.fn(async (_tenantId: string, lastExportAt: string, lastExportError: string | null): Promise<void> => {
    state.lastExportAt = lastExportAt;
    state.lastExportError = lastExportError;
  });

  return { store: { claimExportLease, releaseExportLease, recordExportResult }, state, claimExportLease, releaseExportLease, recordExportResult };
}

function fakeCipher(): Pick<ConfluenceExportCredentialCipher, "decrypt"> {
  return { decrypt: vi.fn((_ciphertext: Buffer) => DECRYPTED_TOKEN) };
}

function fakeStructureStore(): Pick<StructureStore, "getTenantConfig"> {
  return {
    getTenantConfig: vi.fn(async (tenantId: string) => ({
      tenantId,
      accessLevel: "internal" as const,
      status: "active" as const,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    })),
  };
}

interface Harness {
  run: RunConfluenceExport;
  writeClient: ConfluenceWriteClient;
  writeClientPages: Map<string, FakeConfluencePage>;
  pageMapStore: ConfluenceExportPageMapStore;
  configStore: ReturnType<typeof createFakeConfigStore>;
  wikiContentMocks: ReturnType<typeof createFakeWikiContent>["wikiContent"];
  createWriteClient: ReturnType<typeof vi.fn>;
}

function buildHarness(
  tree: FakeWikiPage[],
  depsOverrides: Partial<RunConfluenceExportDeps> = {},
  configStoreOverrides: Partial<Pick<ConfluenceExportConfig, "status">> = {},
): Harness {
  const { client: writeClient, pages: writeClientPages } = createFakeWriteClient();
  const pageMapStore = createFakePageMapStore();
  const configStore = createFakeConfigStore(configStoreOverrides);
  const { wikiContent: wikiContentMocks } = createFakeWikiContent(tree);
  const createWriteClient = vi.fn((_config: ConfluenceWriteClientConfig) => writeClient);

  const run = new RunConfluenceExport({
    confluenceExportConfigStore: configStore.store,
    confluenceExportCredentialCipher: fakeCipher(),
    confluenceExportPageMapStore: pageMapStore,
    structureStore: fakeStructureStore(),
    wikiContent: wikiContentMocks,
    createWriteClient,
    clock: fixedClock(),
    ...depsOverrides,
  });

  return { run, writeClient, writeClientPages, pageMapStore, configStore, wikiContentMocks, createWriteClient };
}

describe("RunConfluenceExport — no viewer", () => {
  it("reads wiki content with a viewer-less QueryContext (org rows only) and reports one export read", async () => {
    const onVisibilityRead = vi.fn();
    const { run, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }], { onVisibilityRead });

    await run.execute({ tenantId: TENANT_ID });

    const ctx = (wikiContentMocks.getStructureTree.mock.calls[0] as unknown as [object])[0];
    expect("viewer" in ctx).toBe(false);
    expect(onVisibilityRead).toHaveBeenCalledExactlyOnceWith("export");
  });
});

describe("RunConfluenceExport — create/adopt/update per node", () => {
  it("new page with no existing same-titled page creates it under the configured root", async () => {
    const { run, writeClient, writeClientPages } = buildHarness([{ slug: "a", title: "Page A" }]);

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 1, updated: 0, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.createPage).toHaveBeenCalledWith(SPACE_KEY, ROOT_PAGE_ID, "Page A", expect.any(String));
    expect([...writeClientPages.values()]).toHaveLength(1);
  });

  it("adopts an existing same-titled page found via findPageByTitle instead of duplicating it", async () => {
    const { run, writeClient, writeClientPages } = buildHarness([{ slug: "a", title: "Page A" }]);
    // Simulate "a same-titled page already exists under the root from a
    // prior manual setup" — pre-seeded directly into the write client's own
    // state, bypassing createPage.
    writeClientPages.set("cf-preexisting", { id: "cf-preexisting", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>old</p>", version: 3 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 0, updated: 1, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.createPage).not.toHaveBeenCalled();
    expect(writeClient.updatePage).toHaveBeenCalledWith("cf-preexisting", "Page A", expect.any(String), 3);
    expect([...writeClientPages.values()]).toHaveLength(1); // still exactly one page — no duplicate
  });

  it("nested structure tree: parent is created before its child, and the child's parentId is the parent's Confluence page id", async () => {
    const { run, writeClientPages } = buildHarness([
      { slug: "parent", title: "Parent", children: [{ slug: "child", title: "Child" }] },
    ]);

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.created).toBe(2);
    const parent = [...writeClientPages.values()].find((page) => page.title === "Parent");
    const child = [...writeClientPages.values()].find((page) => page.title === "Child");
    expect(parent).toBeDefined();
    expect(child?.parentId).toBe(parent?.id);
  });

  it("an already-mapped page is updated with its stored Confluence version", async () => {
    const { run, writeClient, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }]);
    writeClientPages.set("cf-existing", { id: "cf-existing", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>old</p>", version: 5 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "a-id", confluencePageId: "cf-existing", confluenceVersion: 5 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 0, updated: 1, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.updatePage).toHaveBeenCalledWith("cf-existing", "Page A", expect.any(String), 5);
    expect(writeClient.createPage).not.toHaveBeenCalled();
    expect(writeClient.findPageByTitle).not.toHaveBeenCalled(); // no need for the safety net once mapped
  });
});

describe("RunConfluenceExport — version-conflict self-heal", () => {
  it("a 409 on run N is skipped and counted distinctly, and re-syncs the stored version so run N+1 succeeds instead of repeating the conflict", async () => {
    const { run, writeClient, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }]);

    // The write client's ACTUAL page is at version 2 (a human edited it
    // directly in Confluence since the last export), but the page map still
    // has the STALE version 1.
    writeClientPages.set("cf-a", { id: "cf-a", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>human edit</p>", version: 2 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "a-id", confluencePageId: "cf-a", confluenceVersion: 1 });

    const runN = await run.execute({ tenantId: TENANT_ID });

    expect(runN).toEqual({ outcome: "completed", created: 0, updated: 0, skippedVersionConflict: 1, failed: 0 });
    // Self-healed: the map's stored version now matches Confluence's actual
    // current version (2), not the run's own attempted (stale) version.
    const resynced = await pageMapStore.get(TENANT_ID, "a-id");
    expect(resynced?.confluenceVersion).toBe(2);
    // The human's edit was never overwritten this run.
    expect(writeClientPages.get("cf-a")?.storageHtml).toBe("<p>human edit</p>");

    const runNPlus1 = await run.execute({ tenantId: TENANT_ID });

    expect(runNPlus1).toEqual({ outcome: "completed", created: 0, updated: 1, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.updatePage).toHaveBeenLastCalledWith("cf-a", "Page A", expect.any(String), 2);
  });

  it("if the re-sync lookup itself finds nothing, the stale stored version is left as-is (no crash, no force-overwrite)", async () => {
    const { run, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }]);
    writeClientPages.set("cf-a", { id: "cf-a", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "A different title now", storageHtml: "<p>x</p>", version: 2 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "a-id", confluencePageId: "cf-a", confluenceVersion: 1 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.skippedVersionConflict).toBe(1);
    // findPageByTitle("KB", "Page A") finds nothing (the real page's title
    // changed) — the stored version is left untouched, not corrupted.
    const stillStale = await pageMapStore.get(TENANT_ID, "a-id");
    expect(stillStale?.confluenceVersion).toBe(1);
  });

  it("a resynced-into-a-different-Confluence-page 409 nests the node's children under the RESYNCED id, not the stale mapped one", async () => {
    // Regression case: the node's OWN self-heal correctly upserts the page
    // map with the resynced id/version, but exportOneNode previously
    // returned the STALE `existing.confluencePageId` from before the
    // resync — this node's children would nest under a Confluence page id
    // the map store no longer agrees is current.
    const { run, writeClientPages, pageMapStore } = buildHarness([
      { slug: "parent", title: "Parent", children: [{ slug: "child", title: "Child" }] },
    ]);
    writeClientPages.set("cf-stale", { id: "cf-stale", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Parent", storageHtml: "<p>old</p>", version: 5 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "parent-id", confluencePageId: "cf-stale", confluenceVersion: 1 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 1, updated: 0, skippedVersionConflict: 1, failed: 0 });
    const parentMap = await pageMapStore.get(TENANT_ID, "parent-id");
    expect(parentMap?.confluencePageId).toBe("cf-stale");
    expect(parentMap?.confluenceVersion).toBe(5);
    const child = [...writeClientPages.values()].find((page) => page.title === "Child");
    // The child was created under the RESYNCED id ("cf-stale", the page's
    // current real id/version), not orphaned or created under a
    // no-longer-current parent id.
    expect(child?.parentId).toBe("cf-stale");
  });
});

describe("RunConfluenceExport — adopt-by-title version conflict (concurrent edit between findPageByTitle and updatePage)", () => {
  it("self-heals like the already-mapped branch: re-syncs and maps the CURRENT id/version instead of failing the node", async () => {
    const { run, writeClient, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }]);
    writeClientPages.set("cf-preexisting", { id: "cf-preexisting", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>old</p>", version: 3 });

    // Simulate a concurrent edit landing between this node's own
    // findPageByTitle read and its updatePage write, by making updatePage
    // reject with a version_conflict on its first call only.
    const originalUpdatePage = writeClient.updatePage;
    let firstCall = true;
    vi.spyOn(writeClient, "updatePage").mockImplementation(async (...args) => {
      if (firstCall) {
        firstCall = false;
        // Someone else updates the real page in between.
        writeClientPages.set("cf-preexisting", { ...writeClientPages.get("cf-preexisting")!, version: 4 });
        throw new ConfluenceWriteError("version_conflict", "Confluence write request failed: version conflict (HTTP 409)");
      }
      return originalUpdatePage(...args);
    });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 0, updated: 0, skippedVersionConflict: 1, failed: 0 });
    const mapped = await pageMapStore.get(TENANT_ID, "a-id");
    expect(mapped?.confluencePageId).toBe("cf-preexisting");
    expect(mapped?.confluenceVersion).toBe(4); // the CURRENT (post-concurrent-edit) version, not stale
  });

  it("if the re-sync after an adopt-branch 409 finds nothing, falls back to the id from the original findPageByTitle lookup", async () => {
    const { run, writeClient, writeClientPages, pageMapStore } = buildHarness([
      { slug: "a", title: "Page A", children: [{ slug: "b", title: "Page B" }] },
    ]);
    writeClientPages.set("cf-preexisting", { id: "cf-preexisting", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>old</p>", version: 3 });

    vi.spyOn(writeClient, "updatePage").mockImplementationOnce(async () => {
      // The page vanishes/renames between findPageByTitle and updatePage —
      // the re-sync findPageByTitle("Page A") below will find nothing.
      writeClientPages.delete("cf-preexisting");
      throw new ConfluenceWriteError("version_conflict", "Confluence write request failed: version conflict (HTTP 409)");
    });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.skippedVersionConflict).toBe(1);
    expect(await pageMapStore.get(TENANT_ID, "a-id")).toBeNull(); // never mapped — the re-sync found nothing
    // The child still nests under the last-known id from the original
    // findPageByTitle lookup, rather than crashing or being silently
    // dropped.
    const childCreateCall = vi.mocked(writeClient.createPage).mock.calls.find((call) => call[2] === "Page B");
    expect(childCreateCall?.[1]).toBe("cf-preexisting");
  });
});

describe("RunConfluenceExport — per-node failure isolation", () => {
  it("one node's failure does not abort the walk — siblings still export", async () => {
    const { run, wikiContentMocks } = buildHarness([
      { slug: "good-1", title: "Good 1" },
      { slug: "bad", title: "Bad" },
      { slug: "good-2", title: "Good 2" },
    ]);
    const originalGetPage = wikiContentMocks.getPage.getMockImplementation()!;
    wikiContentMocks.getPage.mockImplementation(async (ref: PageRef) => {
      if ("slug" in ref && ref.slug === "bad") {
        throw new Error("synthesis exploded");
      }
      return originalGetPage(ref);
    });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 2, updated: 0, skippedVersionConflict: 0, failed: 1 });
  });

  it("a failed node's children are skipped entirely (no valid Confluence parent to nest under)", async () => {
    const { run, wikiContentMocks } = buildHarness([
      { slug: "bad-parent", title: "Bad Parent", children: [{ slug: "orphan-child", title: "Orphan Child" }] },
    ]);
    const originalGetPage = wikiContentMocks.getPage.getMockImplementation()!;
    wikiContentMocks.getPage.mockImplementation(async (ref: PageRef) => {
      if ("slug" in ref && ref.slug === "bad-parent") {
        throw new Error("synthesis exploded");
      }
      return originalGetPage(ref);
    });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "completed", created: 0, updated: 0, skippedVersionConflict: 0, failed: 1 });
    expect(wikiContentMocks.getPage).not.toHaveBeenCalledWith({ slug: "orphan-child" }, expect.anything());
  });
});

describe("RunConfluenceExport — sibling concurrency", () => {
  it("exports sibling nodes concurrently rather than one at a time", async () => {
    const gates = { a: createDeferred<void>(), b: createDeferred<void>() };
    const { run, wikiContentMocks } = buildHarness([
      { slug: "a", title: "Page A" },
      { slug: "b", title: "Page B" },
    ]);
    const originalGetPage = wikiContentMocks.getPage.getMockImplementation()!;
    wikiContentMocks.getPage.mockImplementation(async (ref) => {
      const slug = "slug" in ref ? ref.slug : undefined;
      if (slug === "a") await gates.a.promise;
      if (slug === "b") await gates.b.promise;
      return originalGetPage(ref);
    });

    const resultPromise = run.execute({ tenantId: TENANT_ID });
    await flushMicrotasks();
    // Both siblings' getPage calls are in flight simultaneously — a
    // sequential for-loop would only have started "a" by this point.
    expect(wikiContentMocks.getPage).toHaveBeenCalledTimes(2);

    gates.a.resolve();
    gates.b.resolve();
    const result = await resultPromise;

    expect(result).toEqual({ outcome: "completed", created: 2, updated: 0, skippedVersionConflict: 0, failed: 0 });
  });
});

describe("RunConfluenceExport — top-level (pre-walk) failures", () => {
  it("a WikiContent.getStructureTree rejection is caught at the top level, counted as run_failed, and still updates last_export_error", async () => {
    const { run, configStore, wikiContentMocks } = buildHarness([]);
    wikiContentMocks.getStructureTree.mockRejectedValueOnce(new Error("search/app unreachable"));

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("run_failed");
    expect(configStore.recordExportResult).toHaveBeenCalledWith(TENANT_ID, NOW_ISO, expect.stringContaining("search/app unreachable"));
  });

  it("last_export_error is cleared on a subsequent clean run", async () => {
    const { run, configStore, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }]);
    wikiContentMocks.getStructureTree.mockRejectedValueOnce(new Error("boom"));

    const failed = await run.execute({ tenantId: TENANT_ID });
    expect(failed.outcome).toBe("run_failed");
    expect(configStore.state.lastExportError).toContain("boom");

    const clean = await run.execute({ tenantId: TENANT_ID });
    expect(clean.outcome).toBe("completed");
    expect(configStore.state.lastExportError).toBeNull();
  });

  it("still resolves a run_failed outcome (never an unhandled rejection) when recordExportResult itself also fails", async () => {
    const { run, configStore, wikiContentMocks } = buildHarness([]);
    wikiContentMocks.getStructureTree.mockRejectedValueOnce(new Error("search/app unreachable"));
    configStore.recordExportResult.mockRejectedValueOnce(new Error("DB write failed"));

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("run_failed");
    // The lease is still released even though recordExportResult rejected.
    expect(configStore.releaseExportLease).toHaveBeenCalledWith(TENANT_ID, NOW_ISO);
  });

  it("a recordExportResult failure AFTER a fully successful walk still reports completed with the real per-node counts, not run_failed", async () => {
    const { run, writeClient, writeClientPages, configStore } = buildHarness([{ slug: "a", title: "Page A" }]);
    configStore.recordExportResult.mockRejectedValueOnce(new Error("DB write failed"));

    const result = await run.execute({ tenantId: TENANT_ID });

    // The walk itself succeeded — a real Confluence page was created — so
    // the outcome must stay "completed" with the true counts, never
    // "run_failed" (which would contradict created=1/failed=0 and the
    // per-node onPageOutcome callbacks already fired as "created").
    expect(result).toEqual({ outcome: "completed", created: 1, updated: 0, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.createPage).toHaveBeenCalledWith(SPACE_KEY, ROOT_PAGE_ID, "Page A", expect.any(String));
    expect([...writeClientPages.values()]).toHaveLength(1);
    // The lease is still released even though recordExportResult rejected.
    expect(configStore.releaseExportLease).toHaveBeenCalledWith(TENANT_ID, NOW_ISO);
  });

  it("threads the tenant's configured accessLevel into QueryContext for both getStructureTree and getPage", async () => {
    const structureStore: Pick<StructureStore, "getTenantConfig"> = {
      getTenantConfig: vi.fn(async (tenantId: string) => ({
        tenantId,
        accessLevel: "restricted" as const,
        status: "active" as const,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      })),
    };
    const { run, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }], { structureStore });

    await run.execute({ tenantId: TENANT_ID });

    expect(wikiContentMocks.getStructureTree).toHaveBeenCalledWith(expect.objectContaining({ accessLevel: "restricted", tenantId: TENANT_ID }));
    expect(wikiContentMocks.getPage).toHaveBeenCalledWith({ slug: "a" }, expect.objectContaining({ accessLevel: "restricted", tenantId: TENANT_ID }));
  });
});

describe("RunConfluenceExport — export lease (claim/release/fencing)", () => {
  it("a second call while a lease is already claimed (unexpired) no-ops with already_running and makes no write-client calls", async () => {
    const gate = createDeferred<StructureTree>();
    const { run, writeClient, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }]);
    wikiContentMocks.getStructureTree.mockImplementationOnce(() => gate.promise);

    const run1Promise = run.execute({ tenantId: TENANT_ID });
    await flushMicrotasks();
    // run1 has claimed the lease and is now blocked on getStructureTree.

    const run2Result = await run.execute({ tenantId: TENANT_ID });

    expect(run2Result).toEqual({ outcome: "already_running", created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.createPage).not.toHaveBeenCalled();
    expect(writeClient.updatePage).not.toHaveBeenCalled();
    expect(writeClient.findPageByTitle).not.toHaveBeenCalled();

    gate.resolve({ nodes: [{ slug: "a", title: "Page A", kind: "entity", children: [] }] });
    const run1Result = await run1Promise;
    expect(run1Result.outcome).toBe("completed");
  });

  it("an expired lease (older than lease_duration, never released — e.g. a crashed prior run) is still claimable", async () => {
    const { run, configStore } = buildHarness([{ slug: "a", title: "Page A" }], { clock: { now: () => new Date("2026-08-12T00:05:00.000Z") }, leaseDurationMs: 60_000 });
    // Simulate a stale, never-released claim from an earlier (crashed) run.
    configStore.state.exportClaimedAt = "2026-08-12T00:00:00.000Z"; // 5 minutes before "now", lease is 1 minute

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("completed");
  });

  it("no-ops with already_running when the tenant's config is not active (not just when a lease is held)", async () => {
    const { run, writeClient } = buildHarness([{ slug: "a", title: "Page A" }], {}, { status: "disabled" });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result).toEqual({ outcome: "already_running", created: 0, updated: 0, skippedVersionConflict: 0, failed: 0 });
    expect(writeClient.createPage).not.toHaveBeenCalled();
  });

  it("the fencing-token release case: a run whose lease was reclaimed by another caller before its own finally runs does not clear the new claimant's export_claimed_at", async () => {
    const gate = createDeferred<StructureTree>();
    const { run, configStore, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }], { leaseDurationMs: 60_000 });
    wikiContentMocks.getStructureTree.mockImplementationOnce(() => gate.promise);

    const run1Promise = run.execute({ tenantId: TENANT_ID });
    await flushMicrotasks();
    expect(configStore.state.exportClaimedAt).toBe(NOW_ISO); // run1's own claim landed

    // Simulate "another caller" reclaiming the (by-then-stale) lease after
    // run1's own claim expired, WITHOUT going through run1's own release —
    // exactly the race the fencing token exists for.
    const reclaimedAt = "2026-08-12T01:00:00.000Z";
    configStore.state.exportClaimedAt = reclaimedAt;

    // Let run1 proceed to completion — its own finally releases using ITS
    // OWN (now-stale) claimedAt (NOW_ISO), which must NOT clear the new
    // claimant's active lease.
    gate.resolve({ nodes: [{ slug: "a", title: "Page A", kind: "entity", children: [] }] });
    await run1Promise;

    expect(configStore.releaseExportLease).toHaveBeenCalledWith(TENANT_ID, NOW_ISO);
    expect(configStore.state.exportClaimedAt).toBe(reclaimedAt); // unchanged by run1's release
  });
});

describe("RunConfluenceExport — observability callbacks (wiki_confluence_export_pages_total / wiki_confluence_export_runs_total)", () => {
  it("fires onPageOutcome({kind:'created'}) per created node and onRunOutcome('completed') once for the run", async () => {
    const onPageOutcome = vi.fn();
    const onRunOutcome = vi.fn();
    const { run } = buildHarness([{ slug: "a", title: "Page A" }], { onPageOutcome, onRunOutcome });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("completed");
    expect(onPageOutcome).toHaveBeenCalledTimes(1);
    expect(onPageOutcome).toHaveBeenCalledWith({ kind: "created" });
    expect(onRunOutcome).toHaveBeenCalledTimes(1);
    expect(onRunOutcome).toHaveBeenCalledWith("completed");
  });

  it("fires onPageOutcome({kind:'updated'}) for an already-mapped page update", async () => {
    const onPageOutcome = vi.fn();
    const { run, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }], { onPageOutcome });
    writeClientPages.set("cf-existing", { id: "cf-existing", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>old</p>", version: 5 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "a-id", confluencePageId: "cf-existing", confluenceVersion: 5 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.updated).toBe(1);
    expect(onPageOutcome).toHaveBeenCalledWith({ kind: "updated" });
  });

  it("fires onPageOutcome({kind:'skipped_version_conflict'}) on a 409, never a 'failed' outcome", async () => {
    const onPageOutcome = vi.fn();
    const { run, writeClientPages, pageMapStore } = buildHarness([{ slug: "a", title: "Page A" }], { onPageOutcome });
    writeClientPages.set("cf-a", { id: "cf-a", spaceKey: SPACE_KEY, parentId: ROOT_PAGE_ID, title: "Page A", storageHtml: "<p>human edit</p>", version: 2 });
    await pageMapStore.upsert({ tenantId: TENANT_ID, wikiPageId: "a-id", confluencePageId: "cf-a", confluenceVersion: 1 });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.skippedVersionConflict).toBe(1);
    expect(onPageOutcome).toHaveBeenCalledWith({ kind: "skipped_version_conflict" });
    expect(onPageOutcome).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "failed" }));
  });

  it("fires onPageOutcome({kind:'failed', reason}) with the write client's classified ConfluenceWriteError kind", async () => {
    const onPageOutcome = vi.fn();
    const failingWriteClient: ConfluenceWriteClient = {
      findPageByTitle: vi.fn(async () => null),
      createPage: vi.fn(async () => {
        throw new ConfluenceWriteError("auth", "Confluence write request failed: authentication/authorization failure (HTTP 401)");
      }),
      updatePage: vi.fn(async () => {
        throw new Error("unused in this test");
      }),
    };
    const { run } = buildHarness([{ slug: "a", title: "Page A" }], {
      onPageOutcome,
      createWriteClient: vi.fn((_config: ConfluenceWriteClientConfig) => failingWriteClient),
    });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.failed).toBe(1);
    expect(onPageOutcome).toHaveBeenCalledWith({ kind: "failed", reason: "auth" });
  });

  it("fires onPageOutcome({kind:'failed', reason:'unknown'}) when the thrown error is not a ConfluenceWriteError", async () => {
    const onPageOutcome = vi.fn();
    const { run, wikiContentMocks } = buildHarness([{ slug: "a", title: "Page A" }], { onPageOutcome });
    wikiContentMocks.getPage.mockRejectedValueOnce(new Error("synthesis exploded"));

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.failed).toBe(1);
    expect(onPageOutcome).toHaveBeenCalledWith({ kind: "failed", reason: "unknown" });
  });

  it("fires onRunOutcome('run_failed') for a top-level (pre-walk) failure, without any onPageOutcome call", async () => {
    const onRunOutcome = vi.fn();
    const onPageOutcome = vi.fn();
    const { run, wikiContentMocks } = buildHarness([], { onRunOutcome, onPageOutcome });
    wikiContentMocks.getStructureTree.mockRejectedValueOnce(new Error("search/app unreachable"));

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("run_failed");
    expect(onRunOutcome).toHaveBeenCalledTimes(1);
    expect(onRunOutcome).toHaveBeenCalledWith("run_failed");
    expect(onPageOutcome).not.toHaveBeenCalled();
  });

  it("fires onRunOutcome('already_running') on lease contention (config not active), without any onPageOutcome call", async () => {
    const onRunOutcome = vi.fn();
    const onPageOutcome = vi.fn();
    const { run } = buildHarness([{ slug: "a", title: "Page A" }], { onRunOutcome, onPageOutcome }, { status: "disabled" });

    const result = await run.execute({ tenantId: TENANT_ID });

    expect(result.outcome).toBe("already_running");
    expect(onRunOutcome).toHaveBeenCalledTimes(1);
    expect(onRunOutcome).toHaveBeenCalledWith("already_running");
    expect(onPageOutcome).not.toHaveBeenCalled();
  });
});

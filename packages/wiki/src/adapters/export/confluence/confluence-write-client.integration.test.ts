// Integration (adapter contract) coverage against the new, wiki-owned fake
// Confluence server (confluence-test-server.ts, docs/plans/
// plan-complete-wiki.md Phase 5). Two describe blocks:
//
//   1. "adapter contract" — ConfluenceWriteClient's own create/update/find
//      round trip over a REAL HTTP transport (not a scripted `fetch` stub,
//      unlike confluence-write-client.test.ts), proving the client honors
//      its port contract — narrowed to wiring/contract, not full walk
//      semantics (those are already proven at the unit level,
//      run-confluence-export.test.ts).
//   2. "full walk" — RunConfluenceExport driven end-to-end against the same
//      real server with a small in-memory KB fixture (**reclassified from
//      "E2E" to integration**, a `plan-review` finding, pass 3: the first
//      revision's "E2E" case called RunConfluenceExport directly rather than
//      through a public entry point — CLI or scheduler — violating
//      rule-testing rule 8; the genuine E2E, through the real
//      `wiki-admin-cli.ts export-confluence` command, is Phase 6's job once
//      that CLI exists). Only the write-client side of this test is a real
//      dependency (rule-testing rule 7's "real HTTP client against a
//      contract" — the ADAPTER under test); WikiContent/StructureStore/the
//      config+page-map stores are reasonably faked, mirroring the small
//      amount of test-fixture duplication this phase's own confluence-
//      test-server.ts header comment already accepts as a lesser concern
//      than the alternative (importing another module's internal test
//      support).

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Clock, ConfluenceExportConfig, ConfluenceExportConfigStore } from "../../../domain/confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../../../domain/confluence-export-credential-cipher.js";
import type { ConfluenceExportPageMapRecord, ConfluenceExportPageMapStore, ConfluenceWriteClientConfig } from "../../../domain/confluence-export-ports.js";
import type { PageContent, PageRef, StructureTree } from "../../../domain/dtos.js";
import type { StructureStore } from "../../../domain/ports.js";
import { RunConfluenceExport } from "../../../app/run-confluence-export.js";
import { ConfluenceWriteClient } from "./confluence-write-client.js";
import { startFakeConfluenceServer, type FakeConfluenceServer } from "./confluence-test-server.js";

const ALWAYS_ALLOWED = async (): Promise<boolean> => true;
const SPACE_KEY = "KB";
const ROOT_PAGE_ID = "root-1";
const TENANT_ID = "tenant-integration-1";
const NOW_ISO = "2026-08-12T00:00:00.000Z";

function client(baseUrl: string): ConfluenceWriteClient {
  return new ConfluenceWriteClient({
    baseUrl,
    apiToken: "test-token",
    isAllowedBaseUrl: ALWAYS_ALLOWED,
    timeoutMs: 5_000,
  });
}

describe("ConfluenceWriteClient — adapter contract, against a real fake Confluence server", () => {
  let server: FakeConfluenceServer;

  beforeAll(async () => {
    server = await startFakeConfluenceServer();
  });

  afterAll(async () => {
    await server.close();
  });

  it("findPageByTitle returns null when nothing matches", async () => {
    const result = await client(server.baseUrl).findPageByTitle(SPACE_KEY, "Nothing Here Yet");
    expect(result).toBeNull();
  });

  it("createPage then findPageByTitle round-trip over real HTTP", async () => {
    const created = await client(server.baseUrl).createPage(SPACE_KEY, ROOT_PAGE_ID, "New Page", "<p>hello</p>");
    expect(created.version).toBe(1);

    const found = await client(server.baseUrl).findPageByTitle(SPACE_KEY, "New Page");
    expect(found).toEqual(created);
  });

  it("updatePage increments the version and persists the new content, over real HTTP", async () => {
    const created = await client(server.baseUrl).createPage(SPACE_KEY, ROOT_PAGE_ID, "Editable Page", "<p>v1</p>");

    const updated = await client(server.baseUrl).updatePage(created.id, "Editable Page", "<p>v2</p>", created.version);

    expect(updated.version).toBe(created.version + 1);
    expect(server.pages.get(created.id)?.storageHtml).toBe("<p>v2</p>");
  });

  it("updatePage against a stale version rejects with a version_conflict-classified error, over real HTTP", async () => {
    const created = await client(server.baseUrl).createPage(SPACE_KEY, ROOT_PAGE_ID, "Conflict Page", "<p>v1</p>");
    await client(server.baseUrl).updatePage(created.id, "Conflict Page", "<p>v2</p>", created.version); // now at version 2

    await expect(client(server.baseUrl).updatePage(created.id, "Conflict Page", "<p>v3-stale</p>", created.version)).rejects.toMatchObject({
      kind: "version_conflict",
    });
  });
});

// --- minimal local fakes for the "full walk" test below ------------------
// Deliberately NOT shared with run-confluence-export.test.ts's own (more
// elaborate, lease-focused) fakes — this file's fakes only need to be "good
// enough" for one straight-line two-run scenario, not every branch that
// file already covers at the unit level.

function fakeCipher(): Pick<ConfluenceExportCredentialCipher, "decrypt"> {
  return { decrypt: (ciphertext: Buffer) => ciphertext.toString("utf-8") };
}

function fakeConfigStore(baseUrl: string): Pick<ConfluenceExportConfigStore, "claimExportLease" | "releaseExportLease" | "recordExportResult"> {
  const config: ConfluenceExportConfig = {
    tenantId: TENANT_ID,
    baseUrl,
    spaceKey: SPACE_KEY,
    rootPageId: ROOT_PAGE_ID,
    apiTokenCiphertext: Buffer.from("unused-token"),
    status: "active",
    lastExportAt: null,
    lastExportError: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
  return {
    claimExportLease: async () => config,
    releaseExportLease: async () => {},
    recordExportResult: async () => {},
  };
}

function fakePageMapStore(): ConfluenceExportPageMapStore {
  const state = new Map<string, ConfluenceExportPageMapRecord>();
  const key = (tenantId: string, wikiPageId: string): string => `${tenantId}:${wikiPageId}`;
  return {
    get: async (tenantId, wikiPageId) => state.get(key(tenantId, wikiPageId)) ?? null,
    upsert: async (input) => {
      const record: ConfluenceExportPageMapRecord = { ...input, lastSyncedAt: NOW_ISO };
      state.set(key(input.tenantId, input.wikiPageId), record);
      return record;
    },
    deleteAllForTenant: async (tenantId) => {
      for (const mapKey of [...state.keys()]) {
        if (mapKey.startsWith(`${tenantId}:`)) state.delete(mapKey);
      }
    },
  };
}

function fakeStructureStore(): Pick<StructureStore, "getTenantConfig"> {
  return {
    getTenantConfig: async (tenantId: string) => ({
      tenantId,
      accessLevel: "internal",
      status: "active",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }),
  };
}

interface KbFixturePage {
  slug: string;
  title: string;
  body: string;
  children?: KbFixturePage[];
}

function fakeWikiContent(tree: KbFixturePage[]): Pick<StructureStore, never> & { getPage: (ref: PageRef, ctx: unknown) => Promise<PageContent>; getStructureTree: () => Promise<StructureTree> } {
  const bySlug = new Map<string, KbFixturePage>();
  const index = (nodes: KbFixturePage[]): void => {
    for (const node of nodes) {
      bySlug.set(node.slug, node);
      if (node.children) index(node.children);
    }
  };
  index(tree);

  return {
    getStructureTree: async () => ({
      nodes: tree.map(function toNode(page): { slug: string; title: string; kind: "entity"; children: unknown[] } {
        return { slug: page.slug, title: page.title, kind: "entity", children: (page.children ?? []).map(toNode) };
      }),
    }),
    getPage: async (ref: PageRef) => {
      const slug = "slug" in ref ? ref.slug : undefined;
      const page = slug !== undefined ? bySlug.get(slug) : undefined;
      if (!page) throw new Error(`fixture: no page for ref ${JSON.stringify(ref)}`);
      return {
        ref: `wikipage:${page.slug}-id`,
        slug: page.slug,
        title: page.title,
        body: page.body,
        citations: [],
        memberEntities: [],
        breadcrumbs: [],
        updatedAt: NOW_ISO,
      };
    },
  } as never;
}

describe("RunConfluenceExport — full walk against a real fake Confluence server (reclassified from E2E to integration, rule-testing rule 8)", () => {
  let server: FakeConfluenceServer;

  beforeAll(async () => {
    server = await startFakeConfluenceServer();
  });

  afterAll(async () => {
    await server.close();
  });

  it("seeds a small KB fixture, exports the resulting page tree/content, then runs again and still calls updatePage (no skip-if-unchanged)", async () => {
    const fixture: KbFixturePage[] = [
      { slug: "parent", title: "Parent Page", body: "# Parent\n\nTop-level content.", children: [{ slug: "child", title: "Child Page", body: "# Child\n\nNested content." }] },
    ];

    const clock: Clock = { now: () => new Date(NOW_ISO) };
    const run = new RunConfluenceExport({
      confluenceExportConfigStore: fakeConfigStore(server.baseUrl),
      confluenceExportCredentialCipher: fakeCipher(),
      confluenceExportPageMapStore: fakePageMapStore(),
      structureStore: fakeStructureStore(),
      wikiContent: fakeWikiContent(fixture),
      createWriteClient: (config: ConfluenceWriteClientConfig) =>
        new ConfluenceWriteClient({ baseUrl: config.baseUrl, apiToken: config.apiToken, isAllowedBaseUrl: ALWAYS_ALLOWED, timeoutMs: 5_000 }),
      clock,
    });

    const firstRun = await run.execute({ tenantId: TENANT_ID });
    expect(firstRun).toEqual({ outcome: "completed", created: 2, updated: 0, skippedVersionConflict: 0, failed: 0 });

    const parent = [...server.pages.values()].find((page) => page.title === "Parent Page");
    const child = [...server.pages.values()].find((page) => page.title === "Child Page");
    expect(parent).toBeDefined();
    expect(parent?.parentId).toBe(ROOT_PAGE_ID);
    expect(parent?.storageHtml).toContain("Parent");
    expect(child?.parentId).toBe(parent?.id);
    expect(child?.storageHtml).toContain("Child");
    expect(parent?.version).toBe(1);

    const secondRun = await run.execute({ tenantId: TENANT_ID });

    // The "no skip-if-unchanged" design (docs/plans/plan-complete-wiki.md
    // Phase 5) is actually what ships: every mapped page is re-written on
    // every run, so the second run still calls updatePage (not create, not
    // skipped) for both pages, bumping their Confluence version.
    expect(secondRun).toEqual({ outcome: "completed", created: 0, updated: 2, skippedVersionConflict: 0, failed: 0 });
    expect(server.pages.get(parent!.id)?.version).toBe(2);
    expect(server.pages.get(child!.id)?.version).toBe(2);
  });
});

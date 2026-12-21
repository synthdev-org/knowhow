import { describe, expect, it } from "vitest";

import type { ProjectSource } from "@knowhow/projects";

import { CodeDocumentPurger } from "./code-document-purger.js";

const src = (over: Partial<ProjectSource> & { config?: Record<string, unknown> }): ProjectSource => ({
  id: "s", projectId: "p", tenantId: "t1", source: "code", containerKey: "k", config: { repo: "r", branch: "main" },
  scopes: ["x"], trustTier: 2, sensitivity: "internal", status: "active", createdAt: "c", updatedAt: "u", ...over,
});

function setup(envShares = false) {
  // documents[tenant|repo|branch] -> sourceIDs
  const documents = new Map<string, Set<string>>([
    ["t1|r|main", new Set(["r:main:a", "r:main:b"])],
    ["t1|q|main", new Set(["q:main:a"])],
    ["t2|r|main", new Set(["r:main:a"])],
  ]);
  const purger = new CodeDocumentPurger({
    listFiles: async (t, r, b) => [...(documents.get(`${t}|${r}|${b}`) ?? [])].map((sourceID) => ({ sourceID })),
    deleteDocument: async (t, source, id) => {
      expect(source).toBe("code");
      const [repo, branch] = id.split(":");
      documents.get(`${t}|${repo}|${branch}`)?.delete(id);
    },
    envShares: () => envShares,
  });
  return { purger, documents };
}

describe("CodeDocumentPurger", () => {
  it("deletes exactly its repo+branch documents in its tenant, and a re-run deletes nothing", async () => {
    const { purger, documents } = setup();
    expect(await purger.purge(src({}), [])).toEqual({ deleted: 2, skippedShared: false });
    expect(await purger.purge(src({}), [])).toEqual({ deleted: 0, skippedShared: false });
    expect(documents.get("t1|q|main")!.size).toBe(1);
    expect(documents.get("t2|r|main")!.size).toBe(1);
  });

  it("skips a source whose repo+branch another project's source shares", async () => {
    const { purger, documents } = setup();
    const other = src({ id: "o", projectId: "p2", containerKey: "k2" });
    expect(await purger.purge(src({}), [other])).toEqual({ deleted: 0, skippedShared: true });
    expect(documents.get("t1|r|main")!.size).toBe(2);
  });

  it("a different branch or another tenant's source does not count as shared", async () => {
    const { purger } = setup();
    const others = [src({ id: "o1", config: { repo: "r", branch: "dev" } }), src({ id: "o2", tenantId: "t2" })];
    expect((await purger.purge(src({}), others)).deleted).toBe(2);
  });

  it("skips when an env-declared container shares the documents", async () => {
    const { purger, documents } = setup(true);
    expect((await purger.purge(src({}), [])).skippedShared).toBe(true);
    expect(documents.get("t1|r|main")!.size).toBe(2);
  });

  it("skips a malformed config rather than guessing a repo", async () => {
    const { purger } = setup();
    expect(await purger.purge(src({ config: {} }), [])).toEqual({ deleted: 0, skippedShared: true });
  });
});

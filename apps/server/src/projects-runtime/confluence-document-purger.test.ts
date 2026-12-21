import { describe, expect, it } from "vitest";

import { projectInstanceKey, type ProjectSource } from "@knowhow/projects";

import { ConfluenceDocumentPurger } from "./confluence-document-purger.js";
import { projectSource } from "./test-support.js";

const src = (over: Partial<ProjectSource> = {}) => projectSource({ source: "confluence", containerKey: "ENG", projectId: "p1", ...over });
const mine = projectInstanceKey("p1", "confluence");

describe("ConfluenceDocumentPurger", () => {
  it("deletes only the project's confluence instance, never env or another project, and a re-run deletes nothing", async () => {
    const docs = new Set([`${mine}:1001`, `${mine}:1002`, `${projectInstanceKey("p2", "confluence")}:1001`, "env-confluence:1001", `${projectInstanceKey("p1", "slack")}:1001`]);
    const purger = new ConfluenceDocumentPurger({
      listRefs: async (_t, source) => {
        expect(source).toBe("confluence");
        return [...docs].map((sourceID) => ({ sourceID }));
      },
      deleteDocument: async (_t, source, id) => {
        expect(source).toBe("confluence");
        docs.delete(id);
      },
    });
    expect(await purger.purge(src())).toEqual({ deleted: 2, skippedShared: false });
    expect(await purger.purge(src())).toEqual({ deleted: 0, skippedShared: false });
    expect([...docs].sort()).toEqual([`${projectInstanceKey("p1", "slack")}:1001`, `${projectInstanceKey("p2", "confluence")}:1001`, "env-confluence:1001"].sort());
  });

  it("a project id that is a prefix of another does not match it", async () => {
    const docs = new Set([`${projectInstanceKey("p10", "confluence")}:1`]);
    const purger = new ConfluenceDocumentPurger({ listRefs: async () => [...docs].map((sourceID) => ({ sourceID })), deleteDocument: async (_t, _s, id) => void docs.delete(id) });
    expect(await purger.purge(src({ projectId: "p1" }))).toEqual({ deleted: 0, skippedShared: false });
  });
});

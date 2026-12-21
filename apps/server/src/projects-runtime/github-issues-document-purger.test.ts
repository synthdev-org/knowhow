import { describe, expect, it } from "vitest";

import { projectInstanceKey, type ProjectSource } from "@knowhow/projects";

import { GitHubIssuesDocumentPurger } from "./github-issues-document-purger.js";
import { projectSource } from "./test-support.js";

const src = (over: Partial<ProjectSource> = {}) => projectSource({ source: "github", containerKey: "acme/widgets", projectId: "p1", ...over });
const mine = projectInstanceKey("p1", "github");

describe("GitHubIssuesDocumentPurger", () => {
  it("deletes only this source's documents (its project instance and repository), and a re-run deletes nothing", async () => {
    const docs = new Set([
      `${mine}:acme/widgets#issue/1`,
      `${mine}:acme/widgets#pull/2`,
      `${mine}:acme/widgets-extra#issue/1`, // a repository whose name starts the same
      `${mine}:acme/other#issue/1`, // another repository of the same project
      `${projectInstanceKey("p2", "github")}:acme/widgets#issue/1`, // another project, same repository
      `env-github:acme/widgets#issue/1`, // env instance
    ]);
    const purger = new GitHubIssuesDocumentPurger({
      listRefs: async () => [...docs].map((sourceID) => ({ sourceID })),
      deleteDocument: async (_t, source, id) => {
        expect(source).toBe("github");
        docs.delete(id);
      },
    });
    expect(await purger.purge(src())).toEqual({ deleted: 2, skippedShared: false });
    expect(await purger.purge(src())).toEqual({ deleted: 0, skippedShared: false });
    expect(docs.size).toBe(4);
    expect([...docs].some((d) => d.startsWith("env-github:"))).toBe(true);
  });
});

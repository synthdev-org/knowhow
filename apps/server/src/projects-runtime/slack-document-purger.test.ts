import { describe, expect, it } from "vitest";

import { projectInstanceKey, type ProjectSource } from "@knowhow/projects";

import { SlackDocumentPurger } from "./slack-document-purger.js";
import { projectSource } from "./test-support.js";

const src = (over: Partial<ProjectSource> = {}) => projectSource({ source: "slack", containerKey: "C0123456789", projectId: "p1", ...over });
const mine = projectInstanceKey("p1", "slack");

function setup() {
  const docs = new Set([
    `${mine}:C0123456789:1700000000.000100`,
    `${mine}:C0123456789:2023-11-14`,
    `${mine}:C0999999999:1700000000.000100`, // another channel of the same project
    `${projectInstanceKey("p2", "slack")}:C0123456789:1700000000.000100`, // another project, same channel id
    `env-slack:C0123456789:1700000000.000100`, // env instance
  ]);
  const purger = new SlackDocumentPurger({
    listRefs: async () => [...docs].map((sourceID) => ({ sourceID })),
    deleteDocument: async (_t, source, id) => {
      expect(source).toBe("slack");
      docs.delete(id);
    },
  });
  return { purger, docs };
}

describe("SlackDocumentPurger", () => {
  it("deletes only this source's documents (its project instance and channel), and a re-run deletes nothing", async () => {
    const { purger, docs } = setup();
    expect(await purger.purge(src())).toEqual({ deleted: 2, skippedShared: false });
    expect(await purger.purge(src())).toEqual({ deleted: 0, skippedShared: false });
    expect(docs.size).toBe(3);
    expect([...docs].some((d) => d.startsWith("env-slack:"))).toBe(true);
  });
});

// Unit test for DisableWikiConfluenceExportConfig (rule-testing rule 4 —
// faked ConfluenceExportConfigAdmin port from @knowhow/wiki).

import { describe, expect, it } from "vitest";

import type { ConfluenceExportConfigAdmin, DisableConfluenceExportConfigInput } from "@knowhow/wiki";

import { ForbiddenError } from "../domain/errors.js";
import { DisableWikiConfluenceExportConfig } from "./disable-wiki-confluence-export-config.js";

function fakeAdmin(calls: DisableConfluenceExportConfigInput[]): ConfluenceExportConfigAdmin {
  return {
    create: async () => {
      throw new Error("not used by this test");
    },
    update: async () => {
      throw new Error("not used by this test");
    },
    disable: async (input: DisableConfluenceExportConfigInput) => {
      calls.push(input);
    },
  };
}

describe("DisableWikiConfluenceExportConfig.execute", () => {
  it("rejects a member acting user before touching the ConfluenceExportConfigAdmin port", async () => {
    const calls: DisableConfluenceExportConfigInput[] = [];
    const useCase = new DisableWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(calls) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the ConfluenceExportConfigAdmin port for an admin acting user", async () => {
    const calls: DisableConfluenceExportConfigInput[] = [];
    const useCase = new DisableWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(calls) });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1" });
    expect(calls).toEqual([{ tenantId: "t-1" }]);
  });
});

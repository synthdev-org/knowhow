// Unit test for UpdateWikiConfluenceExportConfig (rule-testing rule 4 —
// faked ConfluenceExportConfigAdmin port from @knowhow/wiki).

import { describe, expect, it } from "vitest";

import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
  UpdateConfluenceExportConfigInput,
} from "@knowhow/wiki";

import { ForbiddenError } from "../domain/errors.js";
import { UpdateWikiConfluenceExportConfig } from "./update-wiki-confluence-export-config.js";

function fakeAdmin(result: ConfluenceExportConfig, calls: UpdateConfluenceExportConfigInput[]): ConfluenceExportConfigAdmin {
  return {
    create: async () => {
      throw new Error("not used by this test");
    },
    update: async (input: UpdateConfluenceExportConfigInput) => {
      calls.push(input);
      return result;
    },
    disable: async () => {
      throw new Error("not used by this test");
    },
  };
}

const config: ConfluenceExportConfig = {
  tenantId: "t-1",
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
  apiTokenCiphertext: Buffer.from("ciphertext"),
  status: "active",
  lastExportAt: null,
  lastExportError: null,
  createdAt: "2026-08-12T00:00:00.000Z",
  updatedAt: "2026-08-12T00:00:00.000Z",
};

const baseInput = {
  tenantId: "t-1",
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
};

describe("UpdateWikiConfluenceExportConfig.execute", () => {
  it("rejects a member acting user before touching the ConfluenceExportConfigAdmin port", async () => {
    const calls: UpdateConfluenceExportConfigInput[] = [];
    const useCase = new UpdateWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(config, calls) });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the ConfluenceExportConfigAdmin port for an admin acting user, passing apiToken/clearApiToken through unchanged", async () => {
    const calls: UpdateConfluenceExportConfigInput[] = [];
    const useCase = new UpdateWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(config, calls) });

    await expect(
      useCase.execute({ actingRole: "admin", ...baseInput, apiToken: "brand-new-sixteen-char" }),
    ).resolves.toEqual(config);
    expect(calls).toEqual([{ ...baseInput, apiToken: "brand-new-sixteen-char", clearApiToken: undefined }]);

    await useCase.execute({ actingRole: "admin", ...baseInput, clearApiToken: true });
    expect(calls[1]).toEqual({ ...baseInput, apiToken: undefined, clearApiToken: true });
  });
});

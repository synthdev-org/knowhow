// Unit test for CreateWikiConfluenceExportConfig (rule-testing rule 4 —
// faked ConfluenceExportConfigAdmin port from @knowhow/wiki).

import { describe, expect, it } from "vitest";

import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
  CreateConfluenceExportConfigInput,
} from "@knowhow/wiki";

import { ForbiddenError } from "../domain/errors.js";
import { CreateWikiConfluenceExportConfig } from "./create-wiki-confluence-export-config.js";

function fakeAdmin(result: ConfluenceExportConfig, calls: CreateConfluenceExportConfigInput[]): ConfluenceExportConfigAdmin {
  return {
    create: async (input: CreateConfluenceExportConfigInput) => {
      calls.push(input);
      return result;
    },
    update: async () => {
      throw new Error("not used by this test");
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
  apiToken: "sixteen-char-token",
};

describe("CreateWikiConfluenceExportConfig.execute", () => {
  it("rejects a member acting user before touching the ConfluenceExportConfigAdmin port", async () => {
    const calls: CreateConfluenceExportConfigInput[] = [];
    const useCase = new CreateWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(config, calls) });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("delegates to the ConfluenceExportConfigAdmin port for an admin acting user, returning its result verbatim", async () => {
    const calls: CreateConfluenceExportConfigInput[] = [];
    const useCase = new CreateWikiConfluenceExportConfig({ confluenceExportConfigAdmin: fakeAdmin(config, calls) });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
    expect(calls).toEqual([baseInput]);
  });
});

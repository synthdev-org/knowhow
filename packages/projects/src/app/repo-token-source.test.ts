import { describe, expect, it } from "vitest";

import { AesGcmSecretProtector } from "../adapters/crypto/aes-gcm-secret-protector.js";
import { InstallationRevokedError } from "../domain/github.js";
import { ProjectRepoTokenSource } from "./repo-token-source.js";

describe("ProjectRepoTokenSource", () => {
  const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 5) });

  it("mints an app token narrowed to the repo name", async () => {
    const minted: unknown[][] = [];
    const source = new ProjectRepoTokenSource({ tokens: { mint: async (...a) => (minted.push(a), "tok") }, store: { getSourceSecret: async () => undefined }, protector });
    expect(await source.tokenFor({ tenantId: "t", sourceId: "s", config: { auth: "app", connectionId: "c1", name: "widgets" } })).toBe("tok");
    expect(minted).toEqual([["t", "c1", "widgets"]]);
  });

  it("opens the pasted token only in its own context", async () => {
    const sealed = await protector.seal("github_pat_x", { tenantId: "t", recordId: "s", kind: "github_pat" });
    const source = new ProjectRepoTokenSource({ tokens: { mint: async () => "no" }, store: { getSourceSecret: async () => sealed }, protector });
    expect(await source.tokenFor({ tenantId: "t", sourceId: "s", config: { auth: "pat" } })).toBe("github_pat_x");
    await expect(source.tokenFor({ tenantId: "t", sourceId: "other", config: { auth: "pat" } })).rejects.toThrow(/could not be opened/);
  });

  it("fails the one source when its secret or connection is gone", async () => {
    const source = new ProjectRepoTokenSource({ tokens: { mint: async () => "no" }, store: { getSourceSecret: async () => undefined }, protector });
    await expect(source.tokenFor({ tenantId: "t", sourceId: "s", config: { auth: "pat" } })).rejects.toBeInstanceOf(InstallationRevokedError);
    await expect(source.tokenFor({ tenantId: "t", sourceId: "s", config: { auth: "app" } })).rejects.toBeInstanceOf(InstallationRevokedError);
  });
});

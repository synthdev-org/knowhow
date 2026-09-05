import { describe, expect, it, vi } from "vitest";

import { ValidationError } from "./errors.js";
import { CreateConfluenceExportConfig, MIN_API_TOKEN_LENGTH } from "./create-confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigStore,
  CreateConfluenceExportConfigInput,
  InsertConfluenceExportConfigRecord,
} from "../domain/confluence-export-config.js";

const VALID_INPUT: CreateConfluenceExportConfigInput = {
  tenantId: "tenant-1",
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
  apiToken: "sixteen-char-token",
};

function fakeCipher(): { cipher: Pick<ConfluenceExportCredentialCipher, "encrypt">; encrypt: ReturnType<typeof vi.fn> } {
  const encrypt = vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`));
  return { cipher: { encrypt }, encrypt };
}

function fakeStore(): { store: Pick<ConfluenceExportConfigStore, "insert">; insert: ReturnType<typeof vi.fn> } {
  const insert = vi.fn(
    async (input: InsertConfluenceExportConfigRecord): Promise<ConfluenceExportConfig> => ({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      apiTokenCiphertext: input.apiTokenCiphertext,
      status: "active",
      lastExportAt: null,
      lastExportError: null,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    }),
  );
  return { store: { insert }, insert };
}

describe("CreateConfluenceExportConfig", () => {
  it("inserts and returns the config on valid input, storing the encrypted token", async () => {
    const { store, insert } = fakeStore();
    const { cipher, encrypt } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    const result = await useCase.execute(VALID_INPUT);

    expect(encrypt).toHaveBeenCalledWith("sixteen-char-token");
    expect(insert).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      baseUrl: "https://example.atlassian.net/wiki",
      spaceKey: "KB",
      rootPageId: "12345",
      apiTokenCiphertext: Buffer.from("encrypted:sixteen-char-token"),
    });
    expect(result.status).toBe("active");
  });

  it("rejects a baseUrl that is not a valid https:// URL", async () => {
    const { store } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, baseUrl: "http://example.com" })).rejects.toBeInstanceOf(ValidationError);
    await expect(useCase.execute({ ...VALID_INPUT, baseUrl: "not-a-url" })).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects an empty spaceKey or rootPageId", async () => {
    const { store } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, spaceKey: "  " })).rejects.toBeInstanceOf(ValidationError);
    await expect(useCase.execute({ ...VALID_INPUT, rootPageId: "" })).rejects.toBeInstanceOf(ValidationError);
  });

  it(`rejects an apiToken shorter than ${MIN_API_TOKEN_LENGTH} characters`, async () => {
    const { store } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, apiToken: "short" })).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects a whitespace-only apiToken even when it is long enough to pass the length check (required on create, unlike update)", async () => {
    const { store } = fakeStore();
    const { cipher } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    await expect(useCase.execute({ ...VALID_INPUT, apiToken: " ".repeat(MIN_API_TOKEN_LENGTH + 4) })).rejects.toBeInstanceOf(ValidationError);
  });

  it("encrypts and stores the TRIMMED apiToken, not the raw copy-pasted value with surrounding whitespace", async () => {
    const { store, insert } = fakeStore();
    const { cipher, encrypt } = fakeCipher();
    const useCase = new CreateConfluenceExportConfig({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher });

    await useCase.execute({ ...VALID_INPUT, apiToken: "  sixteen-char-token\n" });

    expect(encrypt).toHaveBeenCalledWith("sixteen-char-token");
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ apiTokenCiphertext: Buffer.from("encrypted:sixteen-char-token") }));
  });
});

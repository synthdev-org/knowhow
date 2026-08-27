// Proves ConfluenceExportConfigAdminService actually satisfies the
// ConfluenceExportConfigAdmin port it declares `implements` — i.e. that
// accounts/app's thin wrappers (which depend on ConfluenceExportConfigAdmin)
// can be composed with this module's real implementation, not just a
// hand-written fake. Mirrors connectors/webhook/app/
// webhook-container-admin.test.ts's identical structure/purpose.

import { describe, expect, it, vi } from "vitest";

import { ConfluenceExportConfigNotFoundError, ValidationError } from "./errors.js";
import { ConfluenceExportConfigAdminService } from "./confluence-export-config-admin.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
  ConfluenceExportConfigStore,
  CreateConfluenceExportConfigInput,
  InsertConfluenceExportConfigRecord,
  UpdateConfluenceExportConfigRecord,
} from "../domain/confluence-export-config.js";
import type { ConfluenceExportPageMapStore } from "../domain/confluence-export-ports.js";

const VALID_CREATE_INPUT: CreateConfluenceExportConfigInput = {
  tenantId: "tenant-1",
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
  apiToken: "sixteen-char-token",
};

function configFrom(input: InsertConfluenceExportConfigRecord | UpdateConfluenceExportConfigRecord, status: "active" | "disabled" = "active"): ConfluenceExportConfig {
  return {
    tenantId: input.tenantId,
    baseUrl: input.baseUrl,
    spaceKey: input.spaceKey,
    rootPageId: input.rootPageId,
    apiTokenCiphertext: input.apiTokenCiphertext ?? Buffer.alloc(0),
    status: "status" in input ? input.status : status,
    lastExportAt: null,
    lastExportError: null,
    createdAt: "2026-08-12T00:00:00.000Z",
    updatedAt: "2026-08-12T00:00:00.000Z",
  };
}

function fakeCipher(): Pick<ConfluenceExportCredentialCipher, "encrypt"> & { encrypt: ReturnType<typeof vi.fn> } {
  return { encrypt: vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`)) };
}

function fakeStore(): {
  store: Pick<ConfluenceExportConfigStore, "insert" | "update" | "disable" | "findByTenantId" | "hasActiveLease">;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  disable: ReturnType<typeof vi.fn>;
  findByTenantId: ReturnType<typeof vi.fn>;
  hasActiveLease: ReturnType<typeof vi.fn>;
} {
  const insert = vi.fn(async (input: InsertConfluenceExportConfigRecord) => configFrom(input));
  const update = vi.fn(async (input: UpdateConfluenceExportConfigRecord) => configFrom(input));
  const disable = vi.fn(async () => {});
  const findByTenantId = vi.fn(async () =>
    configFrom({ tenantId: "tenant-1", baseUrl: "https://old.atlassian.net", spaceKey: "OLD", rootPageId: "1", apiTokenCiphertext: Buffer.from("existing") }),
  );
  // Defaults to "no active lease" — this file's own tests are not about the
  // lease check (see update-confluence-export-config.test.ts for those).
  const hasActiveLease = vi.fn(async (): Promise<boolean> => false);
  return { store: { insert, update, disable, findByTenantId, hasActiveLease }, insert, update, disable, findByTenantId, hasActiveLease };
}

function fakePageMapStore(): Pick<ConfluenceExportPageMapStore, "deleteAllForTenant"> {
  return { deleteAllForTenant: vi.fn(async (): Promise<void> => {}) };
}

describe("ConfluenceExportConfigAdminService", () => {
  it("satisfies the ConfluenceExportConfigAdmin port shape (structural — compiles only if create/update/disable are all present)", () => {
    const { store } = fakeStore();
    const admin: ConfluenceExportConfigAdmin = new ConfluenceExportConfigAdminService({
      confluenceExportConfigStore: store,
      confluenceExportCredentialCipher: fakeCipher(),
      confluenceExportPageMapStore: fakePageMapStore(),
    });
    expect(admin.create).toBeInstanceOf(Function);
    expect(admin.update).toBeInstanceOf(Function);
    expect(admin.disable).toBeInstanceOf(Function);
  });

  it("delegates create() to CreateConfluenceExportConfig's own write-time validation and store insert", async () => {
    const { store, insert } = fakeStore();
    const admin = new ConfluenceExportConfigAdminService({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: fakeCipher(), confluenceExportPageMapStore: fakePageMapStore() });

    const result = await admin.create(VALID_CREATE_INPUT);

    expect(insert).toHaveBeenCalled();
    expect(result.tenantId).toBe("tenant-1");

    await expect(admin.create({ ...VALID_CREATE_INPUT, spaceKey: "" })).rejects.toBeInstanceOf(ValidationError);
  });

  it("delegates update() to UpdateConfluenceExportConfig, propagating a not-found miss", async () => {
    const { store, update, findByTenantId } = fakeStore();
    findByTenantId.mockResolvedValueOnce(null);
    const admin = new ConfluenceExportConfigAdminService({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: fakeCipher(), confluenceExportPageMapStore: fakePageMapStore() });

    await expect(
      admin.update({ tenantId: "tenant-1", baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1" }),
    ).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it("delegates disable() to DisableConfluenceExportConfig", async () => {
    const { store, disable } = fakeStore();
    const admin = new ConfluenceExportConfigAdminService({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: fakeCipher(), confluenceExportPageMapStore: fakePageMapStore() });

    await admin.disable({ tenantId: "tenant-1" });
    expect(disable).toHaveBeenCalledWith("tenant-1");
  });

  it("shares one injected ConfluenceExportCredentialCipher across both create and update", async () => {
    const { store } = fakeStore();
    const cipher = fakeCipher();
    const admin = new ConfluenceExportConfigAdminService({ confluenceExportConfigStore: store, confluenceExportCredentialCipher: cipher, confluenceExportPageMapStore: fakePageMapStore() });

    await admin.create(VALID_CREATE_INPUT);
    await admin.update({ tenantId: "tenant-1", baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", apiToken: "another-sixteen-char" });

    expect(cipher.encrypt).toHaveBeenCalledTimes(2);
  });
});

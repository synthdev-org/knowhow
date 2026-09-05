import { describe, expect, it, vi } from "vitest";

import { MIN_API_TOKEN_LENGTH } from "./create-confluence-export-config.js";
import { ConfluenceExportConfigNotFoundError, ExportInProgressError, ValidationError } from "./errors.js";
import { UpdateConfluenceExportConfig } from "./update-confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigStore,
  UpdateConfluenceExportConfigInput,
  UpdateConfluenceExportConfigRecord,
} from "../domain/confluence-export-config.js";
import type { ConfluenceExportPageMapStore } from "../domain/confluence-export-ports.js";

const TENANT_ID = "tenant-1";

const VALID_INPUT: UpdateConfluenceExportConfigInput = {
  tenantId: TENANT_ID,
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
};

function currentConfig(overrides?: Partial<ConfluenceExportConfig>): ConfluenceExportConfig {
  return {
    tenantId: TENANT_ID,
    baseUrl: "https://old.atlassian.net/wiki",
    spaceKey: "OLD",
    rootPageId: "999",
    apiTokenCiphertext: Buffer.from("existing-ciphertext"),
    status: "active",
    lastExportAt: null,
    lastExportError: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

/** A `current` row whose destination fields already match `VALID_INPUT` —
 *  the fixture the "non-destination-changing" test cases below need. */
function sameDestinationConfig(overrides?: Partial<ConfluenceExportConfig>): ConfluenceExportConfig {
  return currentConfig({
    baseUrl: VALID_INPUT.baseUrl,
    spaceKey: VALID_INPUT.spaceKey,
    rootPageId: VALID_INPUT.rootPageId,
    ...overrides,
  });
}

function fakeCipher(): { cipher: Pick<ConfluenceExportCredentialCipher, "encrypt">; encrypt: ReturnType<typeof vi.fn> } {
  const encrypt = vi.fn((plaintext: string): Buffer => Buffer.from(`encrypted:${plaintext}`));
  return { cipher: { encrypt }, encrypt };
}

function fakeStore(current: ConfluenceExportConfig | null): {
  store: Pick<ConfluenceExportConfigStore, "update" | "findByTenantId" | "hasActiveLease">;
  update: ReturnType<typeof vi.fn>;
  findByTenantId: ReturnType<typeof vi.fn>;
  hasActiveLease: ReturnType<typeof vi.fn>;
} {
  const findByTenantId = vi.fn(async () => current);
  // Defaults to "no active lease" so every pre-existing (destination-
  // changing, per their own fixtures) test below continues to succeed
  // without opting into the new lease-conflict behavior explicitly.
  const hasActiveLease = vi.fn(async (): Promise<boolean> => false);
  const update = vi.fn(
    async (input: UpdateConfluenceExportConfigRecord): Promise<ConfluenceExportConfig> => ({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      apiTokenCiphertext: input.apiTokenCiphertext ?? (current?.apiTokenCiphertext ?? Buffer.alloc(0)),
      status: input.status,
      lastExportAt: current?.lastExportAt ?? null,
      lastExportError: current?.lastExportError ?? null,
      createdAt: current?.createdAt ?? "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z",
    }),
  );
  return { store: { update, findByTenantId, hasActiveLease }, update, findByTenantId, hasActiveLease };
}

function fakePageMapStore(): {
  pageMapStore: Pick<ConfluenceExportPageMapStore, "deleteAllForTenant">;
  deleteAllForTenant: ReturnType<typeof vi.fn>;
} {
  const deleteAllForTenant = vi.fn(async (): Promise<void> => {});
  return { pageMapStore: { deleteAllForTenant }, deleteAllForTenant };
}

describe("UpdateConfluenceExportConfig", () => {
  // Named per docs/plans/plan-complete-wiki.md Phase 4's own "Tests" section
  // — the omitted-apiToken-means-unchanged vs. explicit-clearApiToken-means-
  // clear-and-disable vs. explicit-new-value-means-replace distinction.
  describe("the three-way apiToken intent distinction", () => {
    it("omitted apiToken and clearApiToken leaves the credential AND status unchanged", async () => {
      const { store, update } = fakeStore(currentConfig({ status: "active" }));
      const { cipher, encrypt } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await useCase.execute(VALID_INPUT);

      expect(encrypt).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        baseUrl: VALID_INPUT.baseUrl,
        spaceKey: VALID_INPUT.spaceKey,
        rootPageId: VALID_INPUT.rootPageId,
        status: "active",
        apiTokenCiphertext: undefined,
      });
    });

    it("explicit clearApiToken: true forces status to 'disabled', leaves the ciphertext write undefined (store keeps existing bytes), and discards a simultaneously-supplied apiToken", async () => {
      const { store, update } = fakeStore(currentConfig({ status: "active" }));
      const { cipher, encrypt } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      const result = await useCase.execute({ ...VALID_INPUT, apiToken: "should-be-ignored-16", clearApiToken: true });

      expect(encrypt).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        baseUrl: VALID_INPUT.baseUrl,
        spaceKey: VALID_INPUT.spaceKey,
        rootPageId: VALID_INPUT.rootPageId,
        status: "disabled",
        apiTokenCiphertext: undefined,
      });
      expect(result.status).toBe("disabled");
    });

    it("an explicit new apiToken rotates the credential and sets status to 'active'", async () => {
      const { store, update } = fakeStore(currentConfig({ status: "disabled" }));
      const { cipher, encrypt } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      const result = await useCase.execute({ ...VALID_INPUT, apiToken: "brand-new-sixteen-char" });

      expect(encrypt).toHaveBeenCalledWith("brand-new-sixteen-char");
      expect(update).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        baseUrl: VALID_INPUT.baseUrl,
        spaceKey: VALID_INPUT.spaceKey,
        rootPageId: VALID_INPUT.rootPageId,
        status: "active",
        apiTokenCiphertext: Buffer.from("encrypted:brand-new-sixteen-char"),
      });
      expect(result.status).toBe("active");
    });

    it("rejects a whitespace-only apiToken on rotation even when it is long enough to pass the raw length check", async () => {
      const { store, update } = fakeStore(currentConfig({ status: "disabled" }));
      const { cipher, encrypt } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await expect(useCase.execute({ ...VALID_INPUT, apiToken: " ".repeat(MIN_API_TOKEN_LENGTH + 4) })).rejects.toBeInstanceOf(ValidationError);
      expect(encrypt).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });

    it("encrypts and stores the TRIMMED apiToken on rotation, not the raw copy-pasted value with surrounding whitespace", async () => {
      const { store, update } = fakeStore(currentConfig({ status: "disabled" }));
      const { cipher, encrypt } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await useCase.execute({ ...VALID_INPUT, apiToken: "  brand-new-sixteen-char\n" });

      expect(encrypt).toHaveBeenCalledWith("brand-new-sixteen-char");
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ apiTokenCiphertext: Buffer.from("encrypted:brand-new-sixteen-char") }));
    });
  });

  it("rejects an invalid baseUrl/spaceKey/rootPageId the same way create does", async () => {
    const { store } = fakeStore(currentConfig());
    const { cipher } = fakeCipher();
    const { pageMapStore } = fakePageMapStore();
    const useCase = new UpdateConfluenceExportConfig({
      confluenceExportConfigStore: store,
      confluenceExportCredentialCipher: cipher,
      confluenceExportPageMapStore: pageMapStore,
    });

    await expect(useCase.execute({ ...VALID_INPUT, baseUrl: "http://insecure.example.com" })).rejects.toBeInstanceOf(ValidationError);
  });

  it("does not validate the discarded apiToken's length when clearApiToken: true, even if it is too short", async () => {
    const { store } = fakeStore(currentConfig());
    const { cipher } = fakeCipher();
    const { pageMapStore } = fakePageMapStore();
    const useCase = new UpdateConfluenceExportConfig({
      confluenceExportConfigStore: store,
      confluenceExportCredentialCipher: cipher,
      confluenceExportPageMapStore: pageMapStore,
    });

    await expect(useCase.execute({ ...VALID_INPUT, apiToken: "short", clearApiToken: true })).resolves.toBeDefined();
  });

  it("throws ConfluenceExportConfigNotFoundError when the tenant has no config row, but only after field validation passes", async () => {
    const { store } = fakeStore(null);
    const { cipher } = fakeCipher();
    const { pageMapStore } = fakePageMapStore();
    const useCase = new UpdateConfluenceExportConfig({
      confluenceExportConfigStore: store,
      confluenceExportCredentialCipher: cipher,
      confluenceExportPageMapStore: pageMapStore,
    });

    // Invalid field + missing row -> validation error wins (400 before 404).
    await expect(useCase.execute({ ...VALID_INPUT, spaceKey: "" })).rejects.toBeInstanceOf(ValidationError);

    // Well-formed input against a missing row -> not-found.
    await expect(useCase.execute(VALID_INPUT)).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
  });

  // docs/plans/plan-complete-wiki.md Phase 5's own Tests subsection —
  // Phase 4's deferred "Sequencing note" (see this use case's own header
  // comment for the full reasoning), now delivered here.
  describe("destination-change page-map clearing + lease check (Phase 4's 'Sequencing note', delivered in Phase 5)", () => {
    it("a destination-changing update deletes the tenant's page-map rows", async () => {
      const { store } = fakeStore(currentConfig()); // baseUrl/spaceKey/rootPageId all differ from VALID_INPUT
      const { cipher } = fakeCipher();
      const { pageMapStore, deleteAllForTenant } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await useCase.execute(VALID_INPUT);

      expect(deleteAllForTenant).toHaveBeenCalledWith(TENANT_ID);
    });

    it("a non-destination-changing update (apiToken/status only) does not delete the tenant's page-map rows", async () => {
      const { store } = fakeStore(sameDestinationConfig());
      const { cipher } = fakeCipher();
      const { pageMapStore, deleteAllForTenant } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await useCase.execute({ ...VALID_INPUT, apiToken: "brand-new-sixteen-char" });

      expect(deleteAllForTenant).not.toHaveBeenCalled();
    });

    it("does not even check the lease for a non-destination-changing update", async () => {
      const { store, hasActiveLease } = fakeStore(sameDestinationConfig());
      const { cipher } = fakeCipher();
      const { pageMapStore } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await useCase.execute({ ...VALID_INPUT, apiToken: "brand-new-sixteen-char" });

      expect(hasActiveLease).not.toHaveBeenCalled();
    });

    it("a destination-changing update while an unexpired lease is held is rejected with ExportInProgressError, page-map rows untouched", async () => {
      const { store, hasActiveLease } = fakeStore(currentConfig());
      hasActiveLease.mockResolvedValueOnce(true);
      const { cipher } = fakeCipher();
      const { pageMapStore, deleteAllForTenant } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await expect(useCase.execute(VALID_INPUT)).rejects.toBeInstanceOf(ExportInProgressError);
      expect(deleteAllForTenant).not.toHaveBeenCalled();
    });

    it("an expired (not held, or lease older than leaseDurationMs) lease does not block a destination-changing update", async () => {
      const { store, hasActiveLease } = fakeStore(currentConfig());
      hasActiveLease.mockResolvedValueOnce(false);
      const { cipher } = fakeCipher();
      const { pageMapStore, deleteAllForTenant } = fakePageMapStore();
      const useCase = new UpdateConfluenceExportConfig({
        confluenceExportConfigStore: store,
        confluenceExportCredentialCipher: cipher,
        confluenceExportPageMapStore: pageMapStore,
      });

      await expect(useCase.execute(VALID_INPUT)).resolves.toBeDefined();
      expect(deleteAllForTenant).toHaveBeenCalledWith(TENANT_ID);
    });
  });
});

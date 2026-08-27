// Unit tests for DeleteDocument (plan-phase-2.md "DeleteDocument:
// no-op-on-absent behavior — your use case's own contract, independent of
// how the adapter implements idempotency").

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import type { DocumentStore } from "../domain/ports.js";
import { DeleteDocument } from "./delete-document.js";

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeDocumentStore(): DocumentStore {
  return {
    writeDocument: vi.fn(),
    deleteDocument: vi.fn(async () => {}),
    listDocumentRefs: vi.fn(),
    getStoredDocument: vi.fn(),
  } as unknown as DocumentStore;
}

describe("DeleteDocument", () => {
  it("delegates to documentStore.deleteDocument after confirming the tenant is usable", async () => {
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore();
    const useCase = new DeleteDocument({ tenantResolver, documentStore });

    await useCase.execute("tenant-1", "confluence", "page-1");

    expect(tenantResolver.resolve).toHaveBeenCalledWith("tenant-1");
    expect(documentStore.deleteDocument).toHaveBeenCalledWith("tenant-1", "confluence", "page-1");
  });

  it("resolves successfully (no-op) when the underlying store reports nothing to delete", async () => {
    // DeleteDocument's own contract is "no-op-on-absent is a success" — it
    // never inspects whether documentStore actually deleted a row; it just
    // doesn't throw when the store's own no-op-safe deleteDocument resolves.
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore();
    const useCase = new DeleteDocument({ tenantResolver, documentStore });

    await expect(useCase.execute("tenant-1", "confluence", "absent-page")).resolves.toBeUndefined();
  });

  it("throws and never calls documentStore when the tenant is unusable", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "not_found" });
    const documentStore = fakeDocumentStore();
    const useCase = new DeleteDocument({ tenantResolver, documentStore });

    // Exact message text, including the "delete document" action label passed
    // to assertTenantUsable — not just a substring match on the reason — so a
    // mutant that blanks out the action string can't survive.
    await expect(useCase.execute("tenant-1", "confluence", "page-1")).rejects.toThrow(
      'cannot delete document: tenant "tenant-1" is not_found',
    );
    expect(documentStore.deleteDocument).not.toHaveBeenCalled();
  });

  it("propagates a documentStore failure rather than swallowing it", async () => {
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore();
    (documentStore.deleteDocument as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("db unreachable");
    });
    const useCase = new DeleteDocument({ tenantResolver, documentStore });

    await expect(useCase.execute("tenant-1", "confluence", "page-1")).rejects.toThrow("db unreachable");
  });
});

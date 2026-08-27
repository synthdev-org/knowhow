// Unit tests for ListDocumentRefs (plan-phase-2.md "ListDocumentRefs: shape/
// delegation").

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import type { DocumentRef } from "../domain/dtos.js";
import type { DocumentStore } from "../domain/ports.js";
import { ListDocumentRefs } from "./list-document-refs.js";

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeDocumentStore(refs: DocumentRef[]): DocumentStore {
  return {
    writeDocument: vi.fn(),
    deleteDocument: vi.fn(),
    listDocumentRefs: vi.fn(async () => refs),
    getStoredDocument: vi.fn(),
  } as unknown as DocumentStore;
}

describe("ListDocumentRefs", () => {
  it("delegates to documentStore.listDocumentRefs and returns its shape unchanged", async () => {
    const refs: DocumentRef[] = [{ sourceID: "page-1" }, { sourceID: "page-2" }];
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore(refs);
    const useCase = new ListDocumentRefs({ tenantResolver, documentStore });

    const result = await useCase.execute("tenant-1", "confluence");

    expect(result).toEqual(refs);
    expect(documentStore.listDocumentRefs).toHaveBeenCalledWith("tenant-1", "confluence");
  });

  it("returns an empty array when nothing is indexed for the source", async () => {
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore([]);
    const useCase = new ListDocumentRefs({ tenantResolver, documentStore });

    await expect(useCase.execute("tenant-1", "confluence")).resolves.toEqual([]);
  });

  it("throws and never calls documentStore when the tenant is unusable", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const documentStore = fakeDocumentStore([]);
    const useCase = new ListDocumentRefs({ tenantResolver, documentStore });

    await expect(useCase.execute("tenant-1", "confluence")).rejects.toThrow(/offboarding/);
    expect(documentStore.listDocumentRefs).not.toHaveBeenCalled();
  });

  it("labels the tenant-unusable error with the exact action name \"list document refs\"", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const documentStore = fakeDocumentStore([]);
    const useCase = new ListDocumentRefs({ tenantResolver, documentStore });

    await expect(useCase.execute("tenant-1", "confluence")).rejects.toThrow(
      'cannot list document refs: tenant "tenant-1" is offboarding',
    );
  });
});

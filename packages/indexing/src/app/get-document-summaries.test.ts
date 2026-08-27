// Unit tests for GetDocumentSummaries (docs/specs/spec-manage-confluence-
// index.md Decision 3; docs/plans/plan-manage-confluence-index.md WP3).
// Mirrors list-document-refs.test.ts's exact shape — a faked DocumentStore
// port, no real Postgres (rule-testing rule 4).

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { describe, expect, it, vi } from "vitest";

import type { DocumentSourceSummary } from "../domain/dtos.js";
import type { DocumentStore } from "../domain/ports.js";
import { GetDocumentSummaries } from "./get-document-summaries.js";

function fakeTenantResolver(resolution: TenantResolution = { ok: true, dbTarget: null }): TenantResolver {
  return { resolve: vi.fn(async () => resolution) };
}

function fakeDocumentStore(summaries: DocumentSourceSummary[]): Pick<DocumentStore, "getSummariesByIds"> {
  return { getSummariesByIds: vi.fn(async () => summaries) };
}

describe("GetDocumentSummaries.getSummariesByIds", () => {
  it("returns sourceUrl for exactly the requested sourceIds, tenant-scoped", async () => {
    const summaries: DocumentSourceSummary[] = [
      { sourceId: "page-1", sourceUrl: "https://example.atlassian.net/wiki/page-1" },
      { sourceId: "page-2", sourceUrl: null },
    ];
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore(summaries);
    const useCase = new GetDocumentSummaries({ tenantResolver, documentStore });

    const result = await useCase.getSummariesByIds("tenant-1", "confluence", ["page-1", "page-2"]);

    expect(result).toEqual(summaries);
    expect(documentStore.getSummariesByIds).toHaveBeenCalledWith("tenant-1", "confluence", ["page-1", "page-2"]);
  });

  it("returns an empty array when none of the requested sourceIds match a stored document", async () => {
    const tenantResolver = fakeTenantResolver();
    const documentStore = fakeDocumentStore([]);
    const useCase = new GetDocumentSummaries({ tenantResolver, documentStore });

    await expect(useCase.getSummariesByIds("tenant-1", "confluence", ["deleted-page"])).resolves.toEqual([]);
  });

  it("throws and never calls documentStore when the tenant is unusable", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const documentStore = fakeDocumentStore([]);
    const useCase = new GetDocumentSummaries({ tenantResolver, documentStore });

    await expect(useCase.getSummariesByIds("tenant-1", "confluence", ["page-1"])).rejects.toThrow(/offboarding/);
    expect(documentStore.getSummariesByIds).not.toHaveBeenCalled();
  });

  it("labels the tenant-unusable error with the exact action name \"get document summaries\"", async () => {
    const tenantResolver = fakeTenantResolver({ ok: false, reason: "offboarding" });
    const documentStore = fakeDocumentStore([]);
    const useCase = new GetDocumentSummaries({ tenantResolver, documentStore });

    await expect(useCase.getSummariesByIds("tenant-1", "confluence", ["page-1"])).rejects.toThrow(
      'cannot get document summaries: tenant "tenant-1" is offboarding',
    );
  });
});

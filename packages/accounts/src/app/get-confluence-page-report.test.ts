// Unit tests for GetConfluencePageReport (rule-testing rule 4 — faked
// ListDocumentStatus/DocumentSummaryReader ports; no real Postgres). spec-
// manage-confluence-index.md Decision 3; plan-manage-confluence-index.md
// WP3.
//
// `read, "ConnectorHealth"` is granted to BOTH roles unconditionally
// (Role is a closed "admin" | "member" union — role.ts) — mirrors get-
// connector-health.test.ts's own structure/comment exactly: no role can
// fail this particular gate, so the "CASL gate is genuinely wired" proof
// lives at domain/authorization.test.ts's full role/action/subject table,
// not here.

import { describe, expect, it, vi } from "vitest";

import type { DocumentStatusSummary, ListDocumentStatusOpts, ListDocumentStatusPage } from "@knowhow/connectors-runtime";
import type { DocumentSourceSummary } from "@knowhow/indexing";

import { GetConfluencePageReport } from "./get-confluence-page-report.js";

function row(overrides: Partial<DocumentStatusSummary> = {}): DocumentStatusSummary {
  return {
    sourceId: "page-1",
    containerKey: "ARCH",
    spaceKey: "ARCH",
    title: "Architecture overview",
    lastAttemptedAt: "2026-08-20T00:00:00.000Z",
    lastSuccessAt: "2026-08-20T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function fakeListDocumentStatus(page: ListDocumentStatusPage) {
  return { execute: vi.fn(async (_tenantId: string, _source: string, _opts: ListDocumentStatusOpts) => page) };
}

function fakeGetDocumentSummaries(summaries: DocumentSourceSummary[]) {
  return { getSummariesByIds: vi.fn(async (_tenantId: string, _source: string, _sourceIds: readonly string[]) => summaries) };
}

describe("GetConfluencePageReport.execute", () => {
  it("merges a ListDocumentStatus page with the matching GetDocumentSummaries batch by sourceId", async () => {
    const listDocumentStatus = fakeListDocumentStatus({
      rows: [row({ sourceId: "page-1" }), row({ sourceId: "page-2", title: "Runbook" })],
    });
    const getDocumentSummaries = fakeGetDocumentSummaries([
      { sourceId: "page-1", sourceUrl: "https://example.atlassian.net/wiki/page-1" },
      { sourceId: "page-2", sourceUrl: null },
    ]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });

    expect(result.rows).toEqual([
      { ...row({ sourceId: "page-1" }), sourceUrl: "https://example.atlassian.net/wiki/page-1" },
      { ...row({ sourceId: "page-2", title: "Runbook" }), sourceUrl: null },
    ]);
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const listDocumentStatus = fakeListDocumentStatus({ rows: [row()] });
    const getDocumentSummaries = fakeGetDocumentSummaries([{ sourceId: "page-1", sourceUrl: "https://x" }]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    const result = await useCase.execute({ actingRole: "member", tenantId: "tenant-a", limit: 50 });

    expect(result.rows).toEqual([{ ...row(), sourceUrl: "https://x" }]);
  });

  it("omits (does not error on) a status row whose document was deleted from indexing/ between the two reads", async () => {
    const listDocumentStatus = fakeListDocumentStatus({
      rows: [row({ sourceId: "page-1" }), row({ sourceId: "deleted-page" })],
    });
    // GetDocumentSummaries only returns a row for a sourceId that still exists.
    const getDocumentSummaries = fakeGetDocumentSummaries([{ sourceId: "page-1", sourceUrl: "https://x" }]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });

    expect(result.rows).toEqual([{ ...row({ sourceId: "page-1" }), sourceUrl: "https://x" }]);
    expect(result.rows.some((r) => r.sourceId === "deleted-page")).toBe(false);
  });

  it("includes a status row that has never succeeded, with a null sourceUrl, rather than dropping it like a deleted document", async () => {
    // A page that has been attempted but never once succeeded
    // (lastSuccessAt: null) has NO row in indexing/'s documents table yet —
    // documents only gets a row on a successful write — so GetDocumentSummaries
    // legitimately has no summary for it. Unlike the deleted-document case
    // above, this row must still surface (as "Never indexed",
    // confluence-page-status.ts), not be silently dropped.
    const listDocumentStatus = fakeListDocumentStatus({
      rows: [row({ sourceId: "never-indexed", lastSuccessAt: null })],
    });
    const getDocumentSummaries = fakeGetDocumentSummaries([]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });

    expect(result.rows).toEqual([{ ...row({ sourceId: "never-indexed", lastSuccessAt: null }), sourceUrl: null }]);
  });

  it("passes cursor/limit/filter through to ListDocumentStatus unmodified", async () => {
    const listDocumentStatus = fakeListDocumentStatus({ rows: [] });
    const getDocumentSummaries = fakeGetDocumentSummaries([]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    await useCase.execute({
      actingRole: "admin",
      tenantId: "tenant-a",
      cursor: "cursor-abc",
      limit: 25,
      filter: { needsAttentionOnly: true, search: "runbook" },
    });

    expect(listDocumentStatus.execute).toHaveBeenCalledWith("tenant-a", "confluence", {
      cursor: "cursor-abc",
      limit: 25,
      filter: { needsAttentionOnly: true, search: "runbook" },
    });
  });

  it("calls GetDocumentSummaries with at most 50 sourceIds even when ListDocumentStatus's clamp is somehow bypassed", async () => {
    const oversizedRows = Array.from({ length: 60 }, (_, i) => row({ sourceId: `page-${i}` }));
    const listDocumentStatus = fakeListDocumentStatus({ rows: oversizedRows });
    const getDocumentSummaries = fakeGetDocumentSummaries([]);
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    await useCase.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });

    expect(getDocumentSummaries.getSummariesByIds).toHaveBeenCalledTimes(1);
    const [, , calledSourceIds] = getDocumentSummaries.getSummariesByIds.mock.calls[0]!;
    expect(calledSourceIds).toHaveLength(50);
  });

  it("propagates a GetDocumentSummaries rejection as a rejection, not a partial or empty success", async () => {
    const listDocumentStatus = fakeListDocumentStatus({ rows: [row()] });
    const getDocumentSummaries = { getSummariesByIds: vi.fn(async () => Promise.reject(new Error("indexing unavailable"))) };
    const useCase = new GetConfluencePageReport({ listDocumentStatus, getDocumentSummaries });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 })).rejects.toThrow("indexing unavailable");
  });

  it("carries nextCursor through when ListDocumentStatus returns one, and omits it when there is none", async () => {
    const withCursor = new GetConfluencePageReport({
      listDocumentStatus: fakeListDocumentStatus({ rows: [row()], nextCursor: "cursor-next" }),
      getDocumentSummaries: fakeGetDocumentSummaries([{ sourceId: "page-1", sourceUrl: "https://x" }]),
    });
    const withoutCursor = new GetConfluencePageReport({
      listDocumentStatus: fakeListDocumentStatus({ rows: [row()] }),
      getDocumentSummaries: fakeGetDocumentSummaries([{ sourceId: "page-1", sourceUrl: "https://x" }]),
    });

    const resultWithCursor = await withCursor.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });
    const resultWithoutCursor = await withoutCursor.execute({ actingRole: "admin", tenantId: "tenant-a", limit: 50 });

    expect(resultWithCursor.nextCursor).toBe("cursor-next");
    expect(resultWithoutCursor.nextCursor).toBeUndefined();
  });
});

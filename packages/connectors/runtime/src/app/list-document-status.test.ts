// Unit tests for ListDocumentStatus (docs/specs/spec-manage-confluence-
// index.md Decision 3; docs/plans/plan-manage-confluence-index.md WP2/WP3).
// Faked DocumentStatusStore (test-support.ts's `fakeDocumentStatusStore`,
// which replicates the real Postgres adapter's filter/sort/cursor
// semantics in memory) — per rule-testing rule 4, fakes only at ports. The
// real SQL adapter's OWN honoring of this same contract is proven
// separately by `pg-document-status-store.integration.test.ts` against a
// real Postgres instance (rule-testing rule 7).

import { describe, expect, it } from "vitest";

import { sanitizeLastError } from "../domain/sanitize-last-error.js";
import { DocumentStatusLimitExceededError, ListDocumentStatus, MAX_DOCUMENT_STATUS_LIMIT } from "./list-document-status.js";
import { fakeDocumentStatusStore } from "./test-support.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const SOURCE = "confluence";

describe("ListDocumentStatus", () => {
  it("clamps a limit above the maximum down to the maximum, rather than rejecting it", async () => {
    const { store } = fakeDocumentStatusStore();
    const useCase = new ListDocumentStatus({ documentStatusStore: store });

    await expect(useCase.execute(TENANT_ID, SOURCE, { limit: MAX_DOCUMENT_STATUS_LIMIT + 1 })).resolves.toEqual({ rows: [] });
    expect(store.listByTenant).toHaveBeenCalledWith(TENANT_ID, SOURCE, expect.objectContaining({ limit: MAX_DOCUMENT_STATUS_LIMIT }));
  });

  it("rejects a non-positive or fractional limit", async () => {
    const { store } = fakeDocumentStatusStore();
    const useCase = new ListDocumentStatus({ documentStatusStore: store });

    await expect(useCase.execute(TENANT_ID, SOURCE, { limit: 0 })).rejects.toBeInstanceOf(DocumentStatusLimitExceededError);
    await expect(useCase.execute(TENANT_ID, SOURCE, { limit: 2.5 })).rejects.toBeInstanceOf(DocumentStatusLimitExceededError);
  });

  it("accepts a limit at exactly the maximum", async () => {
    const { store } = fakeDocumentStatusStore();
    const useCase = new ListDocumentStatus({ documentStatusStore: store });

    await expect(useCase.execute(TENANT_ID, SOURCE, { limit: MAX_DOCUMENT_STATUS_LIMIT })).resolves.toEqual({ rows: [] });
  });

  it("sanitizes secret-shaped substrings from lastError while the raw store value stays unchanged", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    rows.set("k", {
      tenantId: TENANT_ID,
      source: SOURCE,
      sourceId: "acme-confluence:page-1",
      containerKey: "ARCH",
      spaceKey: "ARCH",
      title: "Architecture overview",
      lastAttemptedAt: "2026-08-20T00:00:00.000000Z",
      lastSuccessAt: null,
      lastError: "request failed: Authorization: Bearer sekret-token-value",
    });

    const useCase = new ListDocumentStatus({ documentStatusStore: store });
    const page = await useCase.execute(TENANT_ID, SOURCE, { limit: 10 });

    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]?.lastError).toBe(sanitizeLastError("request failed: Authorization: Bearer sekret-token-value"));
    expect(page.rows[0]?.lastError).not.toContain("sekret-token-value");
    // The raw row underneath is untouched — sanitization happens only at
    // this read boundary, never mutating the store's own data.
    expect(rows.get("k")?.lastError).toBe("request failed: Authorization: Bearer sekret-token-value");
  });

  it("maps every DocumentStatusRow field onto the returned DTO", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    rows.set("k", {
      tenantId: TENANT_ID,
      source: SOURCE,
      sourceId: "acme-confluence:page-1",
      containerKey: "ARCH",
      spaceKey: "ARCH",
      title: "Architecture overview",
      lastAttemptedAt: "2026-08-20T00:00:00.000000Z",
      lastSuccessAt: "2026-08-20T00:00:00.000000Z",
      lastError: null,
    });

    const useCase = new ListDocumentStatus({ documentStatusStore: store });
    const page = await useCase.execute(TENANT_ID, SOURCE, { limit: 10 });

    expect(page.rows).toEqual([
      {
        sourceId: "acme-confluence:page-1",
        containerKey: "ARCH",
        spaceKey: "ARCH",
        title: "Architecture overview",
        lastAttemptedAt: "2026-08-20T00:00:00.000000Z",
        lastSuccessAt: "2026-08-20T00:00:00.000000Z",
        lastError: null,
      },
    ]);
  });

  it("filter.search matches title or spaceKey case-insensitively, against the full dataset before pagination", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    rows.set("a", makeRow({ sourceId: "a", title: "Architecture Overview", spaceKey: "ENG" }));
    rows.set("b", makeRow({ sourceId: "b", title: "Pricing plan", spaceKey: "ARCH" }));
    rows.set("c", makeRow({ sourceId: "c", title: "Unrelated page", spaceKey: "SALES" }));

    const useCase = new ListDocumentStatus({ documentStatusStore: store });
    const page = await useCase.execute(TENANT_ID, SOURCE, { limit: 10, filter: { search: "arch" } });

    expect(page.rows.map((r) => r.sourceId).sort()).toEqual(["a", "b"]);
  });

  it("filter.needsAttentionOnly matches never-succeeded and most-recent-failed rows, not a row that recovered after an earlier failure", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    rows.set("never", makeRow({ sourceId: "never", lastSuccessAt: null, lastAttemptedAt: "2026-08-20T00:00:00.000000Z" }));
    rows.set(
      "failed-latest",
      makeRow({
        sourceId: "failed-latest",
        lastSuccessAt: "2026-08-19T00:00:00.000000Z",
        lastAttemptedAt: "2026-08-20T00:00:00.000000Z",
        lastError: "boom",
      }),
    );
    // Recovered: succeeded AFTER an earlier failure — last_success_at equals
    // last_attempted_at, so this must NOT count as needing attention, even
    // though the row's history includes a failure. Proves the predicate is
    // `lastSuccessAt < lastAttemptedAt`, not a stale `lastError` check.
    rows.set(
      "recovered",
      makeRow({
        sourceId: "recovered",
        lastSuccessAt: "2026-08-20T00:00:00.000000Z",
        lastAttemptedAt: "2026-08-20T00:00:00.000000Z",
        lastError: null,
      }),
    );

    const useCase = new ListDocumentStatus({ documentStatusStore: store });
    const page = await useCase.execute(TENANT_ID, SOURCE, { limit: 10, filter: { needsAttentionOnly: true } });

    expect(page.rows.map((r) => r.sourceId).sort()).toEqual(["failed-latest", "never"]);
  });

  it("passes cursor/limit through to the store and surfaces its nextCursor when there are more rows", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    for (let i = 0; i < 3; i += 1) {
      rows.set(`p${i}`, makeRow({ sourceId: `p${i}`, lastAttemptedAt: `2026-08-2${i}T00:00:00.000000Z` }));
    }

    const useCase = new ListDocumentStatus({ documentStatusStore: store });
    const firstPage = await useCase.execute(TENANT_ID, SOURCE, { limit: 2 });

    expect(firstPage.rows).toHaveLength(2);
    expect(firstPage.nextCursor).toBeDefined();

    const secondPage = await useCase.execute(TENANT_ID, SOURCE, { limit: 2, cursor: firstPage.nextCursor });
    expect(secondPage.rows).toHaveLength(1);
    expect(secondPage.nextCursor).toBeUndefined();

    // No overlap/duplication/omission across the page boundary.
    const allSourceIds = [...firstPage.rows, ...secondPage.rows].map((r) => r.sourceId).sort();
    expect(allSourceIds).toEqual(["p0", "p1", "p2"]);
  });
});

function makeRow(overrides: {
  sourceId: string;
  title?: string;
  spaceKey?: string | null;
  lastAttemptedAt?: string;
  lastSuccessAt?: string | null;
  lastError?: string | null;
}) {
  return {
    tenantId: TENANT_ID,
    source: SOURCE,
    sourceId: overrides.sourceId,
    containerKey: "ARCH",
    spaceKey: overrides.spaceKey ?? "ARCH",
    title: overrides.title ?? "A page",
    lastAttemptedAt: overrides.lastAttemptedAt ?? "2026-08-20T00:00:00.000000Z",
    lastSuccessAt: overrides.lastSuccessAt === undefined ? "2026-08-20T00:00:00.000000Z" : overrides.lastSuccessAt,
    lastError: overrides.lastError ?? null,
  };
}

// Unit majority for PgTenantLister: `listCreatedBefore` against a faked
// `PgClient` — the port boundary (rule-testing rule 4) — never a real
// Postgres connection. Covers the row -> DTO mapping (rule-testing rule 1:
// new logic needs a unit test), including the raw-ISO-string case a fake
// can hand back even though a real `pg` driver already parses TIMESTAMPTZ
// into `Date`.

import { describe, expect, it } from "vitest";

import { PgTenantLister } from "./pg-tenant-lister.js";
import type { PgClient } from "./pg-client.js";

function fakeClient(rows: unknown[]): PgClient {
  return {
    query: async () => ({ rows: rows as never[] }),
  };
}

describe("PgTenantLister.listCreatedBefore", () => {
  it("maps rows to TenantSummary, parsing a real Date through unchanged", async () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const lister = new PgTenantLister(fakeClient([{ id: "tenant-1", created_at: createdAt }]));

    await expect(lister.listCreatedBefore(new Date("2026-02-01"))).resolves.toEqual([
      { id: "tenant-1", createdAt },
    ]);
  });

  it("parses a raw ISO string row into a real Date", async () => {
    const lister = new PgTenantLister(
      fakeClient([{ id: "tenant-2", created_at: "2026-01-01T00:00:00.000Z" }]),
    );

    const [summary] = await lister.listCreatedBefore(new Date("2026-02-01"));

    expect(summary?.createdAt).toBeInstanceOf(Date);
    expect(summary?.createdAt.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("returns an empty array when no tenant matches the cutoff", async () => {
    const lister = new PgTenantLister(fakeClient([]));

    await expect(lister.listCreatedBefore(new Date("2026-02-01"))).resolves.toEqual([]);
  });

  it("pages through results via keyset pagination instead of one unbounded query, when a page comes back full", async () => {
    // A fake big enough to exercise a full page (1000) followed by a
    // partial page, proving the loop advances its cursor from the LAST row
    // of each page rather than re-fetching the same page forever.
    const PAGE_SIZE = 1000;
    const allRows = Array.from({ length: PAGE_SIZE + 3 }, (_, i) => ({
      id: `tenant-${String(i).padStart(5, "0")}`,
      created_at: new Date(2026, 0, 1, 0, 0, i),
    }));

    const calls: unknown[][] = [];
    const client: PgClient = {
      query: async (_sql, params) => {
        calls.push(params ?? []);
        const [, cursorCreatedAt, cursorId] = (params ?? []) as [unknown, Date, string];
        const startIndex = allRows.findIndex(
          (row) => row.created_at.getTime() > cursorCreatedAt.getTime() || (row.created_at.getTime() === cursorCreatedAt.getTime() && row.id > cursorId),
        );
        const page = startIndex === -1 ? [] : allRows.slice(startIndex, startIndex + PAGE_SIZE);
        return { rows: page as never[] };
      },
    };

    const lister = new PgTenantLister(client);
    const result = await lister.listCreatedBefore(new Date("2027-01-01"));

    expect(result).toHaveLength(allRows.length);
    expect(result.map((r) => r.id)).toEqual(allRows.map((r) => r.id));
    // One full page + one partial (trailing) page — never a single
    // unbounded query for the whole table.
    expect(calls).toHaveLength(2);
  });
});

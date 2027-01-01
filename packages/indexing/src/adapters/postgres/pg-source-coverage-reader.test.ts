// Unit coverage for PgSourceCoverageReader's own logic over a fake pool (the SQL's visibility behavior is covered by the
// integration test): row mapping, the overfetch-by-one truncation, the limit clamp, and that the caller's rank, viewer and
// viewer groups are what reach the query (never defaulted wider).
import { describe, expect, it } from "vitest";

import type { PgPool } from "./pg-pool.js";
import { MAX_SOURCE_COVERAGE_ROWS, PgSourceCoverageReader } from "./pg-source-coverage-reader.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const GROUP = "22222222-2222-2222-2222-222222222222";

function fake(rows: Record<string, unknown>[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const pool: PgPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: /documents d/.test(sql) ? rows : [] } as never;
      },
      release: () => undefined,
    }),
  };
  return { calls, reader: new PgSourceCoverageReader({ default: pool }, { resolve: async () => ({ ok: true, dbTarget: null }) }) };
}

const row = (o: Record<string, unknown>) => ({ source: "code", container_key: "r", n: "3", last_indexed_at: "2026-01-02 03:04:05+00", all_llm: true, any_llm: true, ...o });

describe("PgSourceCoverageReader", () => {
  it("maps the enrichment stamp to on, mixed and off and the count to a number", async () => {
    const { reader } = fake([row({}), row({ container_key: "m", all_llm: false }), row({ container_key: "o", all_llm: false, any_llm: false })]);
    const { rows } = await reader.list({ tenantId: TENANT, accessLevel: "internal", viewer: null, viewerGroups: [], limit: 10 });
    expect(rows.map((r) => [r.containerKey, r.llmEnrichment, r.documentCount])).toEqual([["r", "on", 3], ["m", "mixed", 3], ["o", "off", 3]]);
    expect(rows[0]!.lastIndexedAt).toBe("2026-01-02T03:04:05.000Z");
  });

  it("reports truncation when it finds more than the limit and returns only the limit", async () => {
    const { reader } = fake([row({ container_key: "a" }), row({ container_key: "b" }), row({ container_key: "c" })]);
    const out = await reader.list({ tenantId: TENANT, accessLevel: "internal", viewer: null, viewerGroups: [], limit: 2 });
    expect(out.truncated).toBe(true);
    expect(out.rows.map((r) => r.containerKey)).toEqual(["a", "b"]);
  });

  it("binds the caller's rank, viewer and only well-formed groups, and clamps the limit", async () => {
    const { reader, calls } = fake([]);
    await reader.list({ tenantId: TENANT, accessLevel: "restricted", viewer: "user:x", viewerGroups: [GROUP, "not-a-uuid"], limit: 10_000 });
    const q = calls.find((c) => /documents d/.test(c.sql))!;
    expect(q.params).toEqual([TENANT, 2, "user:x", [GROUP], MAX_SOURCE_COVERAGE_ROWS + 1]);
  });

  it("passes no groups when there is no viewer", async () => {
    const { reader, calls } = fake([]);
    await reader.list({ tenantId: TENANT, accessLevel: "public", viewer: null, viewerGroups: [GROUP], limit: 5 });
    expect(calls.find((c) => /documents d/.test(c.sql))!.params).toEqual([TENANT, 0, null, [], 6]);
  });
});

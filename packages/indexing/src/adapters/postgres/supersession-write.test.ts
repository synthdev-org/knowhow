// Unit tests for the shared `resolveAndInsertSupersession` helper, extracted
// out of `pg-document-store.ts` (Layer 2's original home) so
// `adapters/age/age-graph-store.ts` (Layer 4) reuses the same implementation
// (this stage's task brief — see this file's own header comment for the full
// reasoning). These tests mirror the coverage `pg-document-store.test.ts`
// already had for its own now-removed private copy, exercised directly
// against this standalone function instead of through the whole
// `writeDocument` sequence.

import { describe, expect, it } from "vitest";

import type { PgConnection } from "./pg-pool.js";
import { insertSupersessionEdge, resolveAndInsertSupersession } from "./supersession-write.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

function fakeConnection(responder: (sql: string, params?: unknown[]) => { rows: unknown[] }): {
  client: PgConnection;
  calls: RecordedQuery[];
} {
  const calls: RecordedQuery[] = [];
  const client: PgConnection = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return responder(sql, params) as never;
    },
  };
  return { client, calls };
}

describe("resolveAndInsertSupersession", () => {
  it("queries candidates scoped to the tenant, excluding the superseding row's own id", async () => {
    const { client, calls } = fakeConnection((sql) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    await resolveAndInsertSupersession(client, TENANT_ID, "fc-new", "some phrase");

    const candidatesQuery = calls.find((c) => c.sql.includes("FROM fact_context fc"));
    expect(candidatesQuery?.params).toEqual([TENANT_ID]);
  });

  it("writes fact_supersessions with the resolved target when a candidate matches", async () => {
    const { client, calls } = fakeConnection((sql) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [{ fact_context_id: "fc-target", content: "the December 2025 policy text" }] };
      }
      return { rows: [] };
    });

    await resolveAndInsertSupersession(client, TENANT_ID, "fc-new", "the December 2025 policy");

    const insert = calls.find((c) => c.sql.includes("INSERT INTO fact_supersessions"));
    expect(insert?.params).toEqual([TENANT_ID, "fc-new", "fc-target", "in_text"]);
  });

  it("excludes a candidate whose fact_context_id equals the superseding id itself", async () => {
    const { client, calls } = fakeConnection((sql) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [{ fact_context_id: "fc-new", content: "self-referential text" }] };
      }
      return { rows: [] };
    });

    await resolveAndInsertSupersession(client, TENANT_ID, "fc-new", "self-referential");

    expect(calls.some((c) => c.sql.includes("INSERT INTO fact_supersessions"))).toBe(false);
  });

  it("skips writing (never throws) when no candidate matches the phrase", async () => {
    const { client, calls } = fakeConnection((sql) => {
      if (sql.includes("FROM fact_context fc")) {
        return { rows: [{ fact_context_id: "fc-other", content: "unrelated content" }] };
      }
      return { rows: [] };
    });

    await expect(
      resolveAndInsertSupersession(client, TENANT_ID, "fc-new", "nothing matches this phrase"),
    ).resolves.toBeUndefined();

    expect(calls.some((c) => c.sql.includes("INSERT INTO fact_supersessions"))).toBe(false);
  });
});

describe("insertSupersessionEdge", () => {
  it("inserts the edge with the given detectedBy value", async () => {
    const { client, calls } = fakeConnection(() => ({ rows: [] }));

    await insertSupersessionEdge(client, TENANT_ID, "fc-superseding", "fc-superseded", "reconciliation");

    const insert = calls.find((c) => c.sql.includes("INSERT INTO fact_supersessions"));
    expect(insert?.params).toEqual([TENANT_ID, "fc-superseding", "fc-superseded", "reconciliation"]);
  });

  it("still supports 'in_text' as an explicit detectedBy value", async () => {
    const { client, calls } = fakeConnection(() => ({ rows: [] }));

    await insertSupersessionEdge(client, TENANT_ID, "fc-superseding", "fc-superseded", "in_text");

    const insert = calls.find((c) => c.sql.includes("INSERT INTO fact_supersessions"));
    expect(insert?.params).toEqual([TENANT_ID, "fc-superseding", "fc-superseded", "in_text"]);
  });

  it("uses ON CONFLICT DO NOTHING so a re-run is idempotent", async () => {
    const { client, calls } = fakeConnection(() => ({ rows: [] }));

    await insertSupersessionEdge(client, TENANT_ID, "fc-superseding", "fc-superseded", "reconciliation");

    const insert = calls.find((c) => c.sql.includes("INSERT INTO fact_supersessions"));
    expect(insert?.sql).toContain("ON CONFLICT (superseding_id, superseded_id) DO NOTHING");
  });
});

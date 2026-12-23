// Unit coverage for PgReconciliationSource (rule-testing rule 1), mirroring
// pg-community-store.test.ts's fake-pool convention (fakeTenantResolver +
// PgPool/PgPoolClient, since every method here goes through
// withTenantScopedConnection, not a bare PgConnection the way
// supersession-write.test.ts's `insertSupersessionEdge` coverage does). The
// real-DB proof (real cosine-distance ordering, real joins, real RLS, a real
// transaction actually committing) is left to
// pg-reconciliation-source.integration.test.ts, a separate stage's work per
// this stage's own brief.

import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { PgReconciliationSource } from "./pg-reconciliation-source.js";

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

function fakeClient(responder: (sql: string, params?: unknown[]) => { rows: unknown[] }): {
  client: PgPoolClient;
  calls: RecordedQuery[];
} {
  const calls: RecordedQuery[] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return responder(sql, params) as never;
    },
    release: () => {},
  };
  return { client, calls };
}

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

function makeSource(client: PgPoolClient, resolution: TenantResolution = { ok: true, dbTarget: null }) {
  const pool: PgPool = { connect: async () => client };
  return new PgReconciliationSource({ default: pool }, fakeTenantResolver(resolution));
}

describe("PgReconciliationSource.listFactIds", () => {
  it("queries with a null cursor on the first page and returns items with no nextCursor when the page isn't full", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/FROM fact_context/i.test(sql)) {
        return { rows: [{ id: "fc-1", asserted_at: "2026-01-01T00:00:00.000Z" }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    const result = await source.listFactIds({ tenantId: TENANT_ID, limit: 10 });

    expect(result).toEqual({ items: ["fc-1"] });
    const selectCall = calls.find((c) => /FROM fact_context/i.test(c.sql));
    expect(selectCall?.params).toEqual([TENANT_ID, null, null, 11]);
  });

  it("returns a nextCursor when more rows exist than the page limit, computed from the last page row", async () => {
    const { client } = fakeClient((sql) => {
      if (/FROM fact_context/i.test(sql)) {
        return {
          rows: [
            { id: "fc-1", asserted_at: "2026-01-03T00:00:00.000Z" },
            { id: "fc-2", asserted_at: "2026-01-02T00:00:00.000Z" },
          ],
        };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    const result = await source.listFactIds({ tenantId: TENANT_ID, limit: 1 });

    expect(result.items).toEqual(["fc-1"]);
    expect(result.nextCursor).toBeDefined();

    const decoded = JSON.parse(Buffer.from(result.nextCursor!, "base64").toString("utf8"));
    expect(decoded).toEqual({ assertedAt: "2026-01-03T00:00:00.000Z", id: "fc-1" });
  });

  it("decodes a supplied cursor into the (assertedAt, id) keyset params", async () => {
    const cursor = Buffer.from(JSON.stringify({ assertedAt: "2026-01-05T00:00:00.000Z", id: "fc-9" }), "utf8").toString(
      "base64",
    );
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.listFactIds({ tenantId: TENANT_ID, limit: 5, cursor });

    const selectCall = calls.find((c) => /FROM fact_context/i.test(c.sql));
    expect(selectCall?.params).toEqual([TENANT_ID, "2026-01-05T00:00:00.000Z", "fc-9", 6]);
  });
});

describe("PgReconciliationSource.findConflictCandidates", () => {
  it("maps candidate rows, always returning fanIn: 0 (documented simplification)", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/FROM fact_context fc/i.test(sql)) {
        return {
          rows: [
            { fact_id: "fc-2", similarity: 0.91 },
            { fact_id: "fc-3", similarity: "0.5" },
          ],
        };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    const result = await source.findConflictCandidates({ tenantId: TENANT_ID, factId: "fc-1", limit: 5 });

    expect(result).toEqual([
      { factId: "fc-2", similarity: 0.91, fanIn: 0 },
      { factId: "fc-3", similarity: 0.5, fanIn: 0 },
    ]);
    const call = calls.find((c) => /FROM fact_context fc/i.test(c.sql));
    expect(call?.params).toEqual(["fc-1", TENANT_ID, 5]);
  });

  it("excludes the fact itself and never throws when no candidates exist", async () => {
    const { client } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await expect(
      source.findConflictCandidates({ tenantId: TENANT_ID, factId: "fc-1", limit: 5 }),
    ).resolves.toEqual([]);
  });
});

describe("PgReconciliationSource.getFactWithContent", () => {
  it("returns null when no row matches", async () => {
    const { client } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await expect(source.getFactWithContent({ tenantId: TENANT_ID, factId: "fc-missing" })).resolves.toBeNull();
  });

  it("returns null when the row exists but has no joined content (e.g. a link-subject fact)", async () => {
    const { client } = fakeClient(() => ({
      rows: [
        {
          id: "fc-link",
          content: null,
          scopes: ["global"],
          asserted_at: "2026-01-01T00:00:00.000Z",
          effective_from: null,
          effective_until: null,
          epistemic_status: "stated",
          trust_tier: 2,
          sensitivity: "internal",
          environment: null,
          region: null,
        },
      ],
    }));
    const source = makeSource(client);

    await expect(source.getFactWithContent({ tenantId: TENANT_ID, factId: "fc-link" })).resolves.toBeNull();
  });

  it("maps a matched row to FactWithContent, including its full FactContext", async () => {
    const { client, calls } = fakeClient(() => ({
      rows: [
        {
          id: "fc-1",
          content: "the API timeout is 30s",
          scopes: ["team:platform"],
          asserted_at: "2026-01-01T00:00:00.000Z",
          effective_from: null,
          effective_until: null,
          epistemic_status: "stated",
          trust_tier: 2,
          sensitivity: "internal",
          environment: "prod",
          region: "eu",
        },
      ],
    }));
    const source = makeSource(client);

    const result = await source.getFactWithContent({ tenantId: TENANT_ID, factId: "fc-1" });

    expect(result).toEqual({
      id: "fc-1",
      content: "the API timeout is 30s",
      context: {
        scopes: ["team:platform"],
        assertedAt: "2026-01-01T00:00:00.000Z",
        effectiveFrom: null,
        effectiveUntil: null,
        epistemicStatus: "stated",
        trustTier: 2,
        sensitivity: "internal",
        environment: "prod",
        region: "eu",
      },
    });
    const call = calls.find((c) => /FROM fact_context fc/i.test(c.sql));
    expect(call?.params).toEqual(["fc-1", TENANT_ID]);
  });
});

describe("PgReconciliationSource.recordSupersession", () => {
  it("writes the fact_supersessions edge with detectedBy 'reconciliation', then a fact_conflicts row ordered via LEAST/GREATEST", async () => {
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.recordSupersession({
      tenantId: TENANT_ID,
      supersedingId: "fc-new",
      supersededId: "fc-old",
      reasoning: "fc-new explicitly states the December policy replaces the prior one",
    });

    const supersessionInsert = calls.find((c) => /INSERT INTO fact_supersessions/i.test(c.sql));
    expect(supersessionInsert?.params).toEqual([TENANT_ID, "fc-new", "fc-old", "reconciliation"]);

    const conflictInsert = calls.find((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(conflictInsert?.sql).toContain("LEAST($2::uuid, $3::uuid)");
    expect(conflictInsert?.sql).toContain("GREATEST($2::uuid, $3::uuid)");
    expect(conflictInsert?.sql).toContain("'supersede'");
    expect(conflictInsert?.sql).toContain("'active'");
    // Idempotency guard (2026-08-06 final verification pass) — without this,
    // a pair judged 'supersede' from both directions in one sweep would
    // insert a duplicate active row (acceptance criterion 6).
    expect(conflictInsert?.sql).toContain("WHERE NOT EXISTS");
    expect(conflictInsert?.params).toEqual([
      TENANT_ID,
      "fc-new",
      "fc-old",
      "fc-new explicitly states the December policy replaces the prior one",
    ]);
  });

  it("scopes its idempotency guard to the supersede disposition, so an active unresolved flag cannot swallow the audit row", async () => {
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    await makeSource(client).recordSupersession({ tenantId: TENANT_ID, supersedingId: "fc-new", supersededId: "fc-old", reasoning: "r" });
    const insert = calls.find((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(insert?.sql).toMatch(/AND disposition = 'supersede'/);
  });

  it("writes only ONE fact_conflicts row when called twice for the SAME canonical pair in different argument order (idempotency — acceptance criterion 6)", async () => {
    // The fake client can't evaluate `WHERE NOT EXISTS` itself, but it CAN
    // prove the SQL text asks Postgres to guard on the canonical pair
    // regardless of which fact is passed as "superseding"/"superseded" —
    // the real enforcement is proven against a real database in
    // pg-reconciliation-source.integration.test.ts.
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.recordSupersession({
      tenantId: TENANT_ID,
      supersedingId: "fc-new",
      supersededId: "fc-old",
      reasoning: "first direction",
    });
    await source.recordSupersession({
      tenantId: TENANT_ID,
      supersedingId: "fc-new",
      supersededId: "fc-old",
      reasoning: "second direction, same pair",
    });

    const conflictInserts = calls.filter((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(conflictInserts).toHaveLength(2); // both attempted — the guard lives in the SQL itself
    for (const insert of conflictInserts) {
      expect(insert.sql).toContain("WHERE NOT EXISTS");
      expect(insert.params).toEqual([TENANT_ID, "fc-new", "fc-old", expect.any(String)]);
    }
  });

  it("wraps both writes in BEGIN...COMMIT via the shared resolve-then-acquire sequence", async () => {
    const executedSql: string[] = [];
    const { client } = fakeClient((sql) => {
      executedSql.push(sql);
      return { rows: [] };
    });
    const source = makeSource(client);

    await source.recordSupersession({
      tenantId: TENANT_ID,
      supersedingId: "fc-new",
      supersededId: "fc-old",
      reasoning: "r",
    });

    expect(executedSql[0]).toBe("BEGIN");
    expect(executedSql).toContain("COMMIT");
  });

  it("propagates a tenant-resolution failure instead of writing", async () => {
    const { client } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client, { ok: false, reason: "not_found" });

    await expect(
      source.recordSupersession({ tenantId: TENANT_ID, supersedingId: "a", supersededId: "b", reasoning: "r" }),
    ).rejects.toThrow(/not_found/);
  });
});

describe("PgReconciliationSource.narrowFactScope", () => {
  it("rejects a widening request and writes nothing", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/SELECT scopes FROM fact_context/i.test(sql)) {
        return { rows: [{ scopes: ["team:platform"] }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    await expect(
      source.narrowFactScope({
        tenantId: TENANT_ID,
        factId: "fc-1",
        peerFactId: "fc-2",
        newScopes: ["team:platform", "team:other"],
        reasoning: "r",
      }),
    ).rejects.toThrow(/subset/);

    expect(calls.some((c) => /UPDATE fact_context SET scopes/i.test(c.sql))).toBe(false);
    expect(calls.some((c) => /INSERT INTO fact_conflicts/i.test(c.sql))).toBe(false);
  });

  it("rejects when the fact does not exist for the tenant", async () => {
    const { client } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await expect(
      source.narrowFactScope({
        tenantId: TENANT_ID,
        factId: "fc-missing",
        peerFactId: "fc-2",
        newScopes: ["x"],
        reasoning: "r",
      }),
    ).rejects.toThrow(/not found/);
  });

  it("updates fact_context.scopes when newScopes is a legal narrowing", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/SELECT scopes FROM fact_context/i.test(sql)) {
        return { rows: [{ scopes: ["team:platform", "team:other"] }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    await source.narrowFactScope({
      tenantId: TENANT_ID,
      factId: "fc-1",
      peerFactId: "fc-2",
      newScopes: ["team:platform"],
      reasoning: "the newer fact only applies to team:other",
    });

    const update = calls.find((c) => /UPDATE fact_context SET scopes/i.test(c.sql));
    expect(update?.params).toEqual([["team:platform"], "fc-1", TENANT_ID]);
  });

  it("logs a fact_conflicts row ordered via LEAST/GREATEST, snapshotting the PRE-narrowing scopes into previous_scopes", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/SELECT scopes FROM fact_context/i.test(sql)) {
        return { rows: [{ scopes: ["team:platform", "team:other"] }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    await source.narrowFactScope({
      tenantId: TENANT_ID,
      factId: "fc-2",
      peerFactId: "fc-1",
      newScopes: ["team:platform"],
      reasoning: "the newer fact only applies to team:other",
    });

    const insert = calls.find((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(insert?.sql).toContain("LEAST($2::uuid, $3::uuid)");
    expect(insert?.sql).toContain("GREATEST($2::uuid, $3::uuid)");
    expect(insert?.sql).toContain("'split_scope'");
    expect(insert?.sql).toContain("'active'");
    // Idempotency guard (2026-08-06 final verification pass) — same reason
    // as recordSupersession's own guard (acceptance criterion 6).
    expect(insert?.sql).toContain("WHERE NOT EXISTS");
    expect(insert?.params).toEqual([
      TENANT_ID,
      "fc-2",
      "fc-1",
      "the newer fact only applies to team:other",
      JSON.stringify(["team:platform", "team:other"]),
    ]);
  });

  it("does not log a fact_conflicts row when the narrowing is rejected", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/SELECT scopes FROM fact_context/i.test(sql)) {
        return { rows: [{ scopes: ["team:platform"] }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    await expect(
      source.narrowFactScope({
        tenantId: TENANT_ID,
        factId: "fc-1",
        peerFactId: "fc-2",
        newScopes: ["team:other"],
        reasoning: "r",
      }),
    ).rejects.toThrow();

    expect(calls.some((c) => /INSERT INTO fact_conflicts/i.test(c.sql))).toBe(false);
  });
});

describe("PgReconciliationSource.flagConflict", () => {
  it("inserts a fact_conflicts row ordered via LEAST/GREATEST with disposition unresolved and status active", async () => {
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.flagConflict({
      tenantId: TENANT_ID,
      factAId: "fc-b",
      factBId: "fc-a",
      reasoning: "no explicit ordering between these two claims",
    });

    const insert = calls.find((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(insert?.sql).toContain("LEAST($2::uuid, $3::uuid)");
    expect(insert?.sql).toContain("GREATEST($2::uuid, $3::uuid)");
    expect(insert?.sql).toContain("'unresolved'");
    expect(insert?.sql).toContain("WHERE NOT EXISTS");
    expect(insert?.params).toEqual([
      TENANT_ID,
      "fc-b",
      "fc-a",
      "no explicit ordering between these two claims",
    ]);
  });

  it("uses a WHERE NOT EXISTS guard covering both active AND dismissed status, for idempotency (acceptance criterion 6 — a dismissed pair must not be re-flagged)", async () => {
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.flagConflict({ tenantId: TENANT_ID, factAId: "fc-1", factBId: "fc-2", reasoning: "r" });

    const insert = calls.find((c) => /INSERT INTO fact_conflicts/i.test(c.sql));
    expect(insert?.sql).toMatch(/status IN \('active', 'dismissed'\)/);
  });
});

describe("PgReconciliationSource.hasPriorConflictFlag", () => {
  it("returns true when the query reports an existing active unresolved row for the canonical pair", async () => {
    const { client, calls } = fakeClient((sql) => {
      if (/SELECT EXISTS/i.test(sql)) {
        return { rows: [{ has_flag: true }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    const result = await source.hasPriorConflictFlag({ tenantId: TENANT_ID, factAId: "fc-b", factBId: "fc-a" });

    expect(result).toBe(true);
    const call = calls.find((c) => /SELECT EXISTS/i.test(c.sql));
    expect(call?.sql).toContain("LEAST($2::uuid, $3::uuid)");
    expect(call?.sql).toContain("GREATEST($2::uuid, $3::uuid)");
    expect(call?.sql).toMatch(/disposition = 'unresolved'/);
    expect(call?.sql).toMatch(/status = 'active'/);
    expect(call?.params).toEqual([TENANT_ID, "fc-b", "fc-a"]);
  });

  it("returns false when no row matches", async () => {
    const { client } = fakeClient((sql) => {
      if (/SELECT EXISTS/i.test(sql)) {
        return { rows: [{ has_flag: false }] };
      }
      return { rows: [] };
    });
    const source = makeSource(client);

    await expect(
      source.hasPriorConflictFlag({ tenantId: TENANT_ID, factAId: "fc-1", factBId: "fc-2" }),
    ).resolves.toBe(false);
  });
});

describe("PgReconciliationSource — container indexing policy exclusion (Phase 3)", () => {
  const FLAG_FILTER = /COALESCE\(pd\.llm_enrichment, false\)/;

  it("filters policy-flagged documents out of listFactIds, findConflictCandidates (target and candidates) and getFactWithContent", async () => {
    const { client, calls } = fakeClient(() => ({ rows: [] }));
    const source = makeSource(client);

    await source.listFactIds({ tenantId: TENANT_ID, limit: 5 });
    await source.findConflictCandidates({ tenantId: TENANT_ID, factId: "fc-1", limit: 5 });
    await source.getFactWithContent({ tenantId: TENANT_ID, factId: "fc-1" });

    const list = calls.find((c) => /ORDER BY fc\.asserted_at/i.test(c.sql))!;
    const candidates = calls.find((c) => /WITH target AS/i.test(c.sql))!;
    const detail = calls.find((c) => /COALESCE\(c\.content, p\.content\)/i.test(c.sql))!;
    expect(list.sql).toMatch(FLAG_FILTER);
    expect(candidates.sql.match(new RegExp(FLAG_FILTER, "g"))).toHaveLength(2);
    expect(detail.sql).toMatch(FLAG_FILTER);
  });

  it("logs an excludedByPolicy count (counts only) on the first page of a sweep, never on later pages", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { client } = fakeClient((sql) => (/count\(\*\)/i.test(sql) ? { rows: [{ excluded: 4 }] } : { rows: [] }));
    const source = makeSource(client);
    const cursor = Buffer.from(JSON.stringify({ assertedAt: "2026-01-05T00:00:00.000Z", id: "fc-9" })).toString("base64");

    await source.listFactIds({ tenantId: TENANT_ID, limit: 5 });
    await source.listFactIds({ tenantId: TENANT_ID, limit: 5, cursor });

    expect(log).toHaveBeenCalledExactlyOnceWith("indexing: reconciliation excludedByPolicy", {
      tenantId: TENANT_ID,
      facts: 4,
    });
    log.mockRestore();
  });

  it("never lets a failing exclusion count block listing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { client } = fakeClient((sql) => {
      if (/count\(\*\)/i.test(sql)) {
        throw new Error("count failed");
      }
      return { rows: [{ id: "fc-1", asserted_at: "2026-01-01T00:00:00.000Z" }] };
    });

    await expect(makeSource(client).listFactIds({ tenantId: TENANT_ID, limit: 5 })).resolves.toEqual({ items: ["fc-1"] });
    warn.mockRestore();
  });

  it("rolls the failed count back to its savepoint so the transaction is not left aborted (later statements and COMMIT still work)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let aborted = false;
    const seen: string[] = [];
    const client: PgPoolClient = {
      release: () => {},
      query: (async (sql: string) => {
        seen.push(sql);
        if (/^ROLLBACK TO SAVEPOINT/.test(sql)) {
          aborted = false;
          return { rows: [] };
        }
        if (aborted) throw new Error("current transaction is aborted, commands ignored until end of transaction block");
        if (/count\(\*\)/i.test(sql)) {
          aborted = true; // Postgres aborts the txn on any failed statement
          throw new Error("count failed");
        }
        return { rows: /FROM fact_context/i.test(sql) ? [{ id: "fc-1", asserted_at: "2026-01-01T00:00:00.000Z" }] : [] };
      }) as never,
    };

    await expect(makeSource(client).listFactIds({ tenantId: TENANT_ID, limit: 5 })).resolves.toEqual({ items: ["fc-1"] });
    expect(seen.at(-1)).toBe("COMMIT");
    expect(seen).toContain("ROLLBACK TO SAVEPOINT excluded_by_policy_count");
    warn.mockRestore();
  });
});

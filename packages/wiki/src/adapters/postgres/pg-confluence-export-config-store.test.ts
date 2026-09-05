// Unit coverage for PgConfluenceExportConfigStore's own guard-clause
// branches (rule-testing rule 1/9), against a fake `PgConnection` — mirrors
// pg-structure-store.test.ts's identical fake-pool convention (pg-pool.ts's
// own stated design intent: "so this stays trivially fakeable in unit
// tests"). Real-Postgres CRUD/RLS/encrypted-at-rest coverage is
// pg-confluence-export-config-store.integration.test.ts's job instead
// (rule-testing rule 7).

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ConfluenceExportConfigAlreadyExistsError, ConfluenceExportConfigNotFoundError } from "../../app/errors.js";
import { PgConfluenceExportConfigStore } from "./pg-confluence-export-config-store.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

const alwaysOkResolver: TenantResolver = {
  resolve: async () => ({ ok: true, dbTarget: null }),
};

function isTransactionBookkeeping(sql: string): boolean {
  const trimmed = sql.trim();
  return /^BEGIN$/i.test(trimmed) || /^COMMIT$/i.test(trimmed) || /^ROLLBACK$/i.test(trimmed) || /^SELECT set_config\(/i.test(trimmed);
}

function makeStore(handler: (sql: string, params: unknown[] | undefined) => { rows: unknown[] }): PgConfluenceExportConfigStore {
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (isTransactionBookkeeping(sql)) {
        return { rows: [] as never[] };
      }
      return handler(sql, params) as { rows: never[] };
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  return new PgConfluenceExportConfigStore({ default: pool }, alwaysOkResolver);
}

describe("PgConfluenceExportConfigStore.insert", () => {
  it("maps a 23505 unique-violation on tenant_id to ConfluenceExportConfigAlreadyExistsError", async () => {
    const store = makeStore((sql) => {
      if (/^INSERT INTO wiki\.confluence_export_config/.test(sql.trim())) {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal -- simulating node-pg's own raw error shape.
        throw { code: "23505" };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.insert({ tenantId: TENANT_ID, baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", apiTokenCiphertext: Buffer.from("ct") }),
    ).rejects.toBeInstanceOf(ConfluenceExportConfigAlreadyExistsError);
  });

  it("rethrows an unrelated error unchanged", async () => {
    const store = makeStore((sql) => {
      if (/^INSERT INTO wiki\.confluence_export_config/.test(sql.trim())) {
        throw new Error("connection reset");
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.insert({ tenantId: TENANT_ID, baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", apiTokenCiphertext: Buffer.from("ct") }),
    ).rejects.toThrow("connection reset");
  });

  // Regression guard: the INSERT statement must explicitly write
  // status = 'active', never rely on the column's own DEFAULT 'disabled'
  // (that DEFAULT is a defense-in-depth fallback for rows created outside
  // this path — see the SQL constant's own header comment) — a freshly
  // created config always starts from a real, presumably-valid credential.
  it("issues an INSERT statement that explicitly sets status = 'active'", async () => {
    let capturedSql = "";
    const store = makeStore((sql) => {
      if (/^INSERT INTO wiki\.confluence_export_config/.test(sql.trim())) {
        capturedSql = sql;
        return {
          rows: [
            {
              tenant_id: TENANT_ID,
              base_url: "https://example.atlassian.net",
              space_key: "KB",
              root_page_id: "1",
              api_token_ciphertext: Buffer.from("ct"),
              status: "active",
              last_export_at: null,
              last_export_error: null,
              created_at: "2026-08-12T00:00:00.000Z",
              updated_at: "2026-08-12T00:00:00.000Z",
            },
          ],
        };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    const created = await store.insert({ tenantId: TENANT_ID, baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", apiTokenCiphertext: Buffer.from("ct") });

    expect(capturedSql).toContain("'active'");
    expect(created.status).toBe("active");
  });
});

describe("PgConfluenceExportConfigStore.update", () => {
  it("throws ConfluenceExportConfigNotFoundError when no row matches the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(
      store.update({ tenantId: TENANT_ID, baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", status: "active" }),
    ).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
  });

  it("passes null for apiTokenCiphertext when omitted, letting COALESCE preserve the stored value", async () => {
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        capturedParams = params;
        return {
          rows: [
            {
              tenant_id: TENANT_ID,
              base_url: "https://example.atlassian.net",
              space_key: "KB",
              root_page_id: "1",
              api_token_ciphertext: Buffer.from("existing"),
              status: "active",
              last_export_at: null,
              last_export_error: null,
              created_at: "2026-08-01T00:00:00.000Z",
              updated_at: "2026-08-12T00:00:00.000Z",
            },
          ],
        };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.update({ tenantId: TENANT_ID, baseUrl: "https://example.atlassian.net", spaceKey: "KB", rootPageId: "1", status: "active" });

    expect(capturedParams?.[5]).toBeNull();
  });
});

describe("PgConfluenceExportConfigStore.disable", () => {
  it("throws ConfluenceExportConfigNotFoundError when no row matches the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await expect(store.disable(TENANT_ID)).rejects.toBeInstanceOf(ConfluenceExportConfigNotFoundError);
  });
});

describe("PgConfluenceExportConfigStore.findByTenantId", () => {
  it("returns null when no row matches the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT [\s\S]* FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.findByTenantId(TENANT_ID)).toBeNull();
  });
});

function claimedRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    tenant_id: TENANT_ID,
    base_url: "https://example.atlassian.net",
    space_key: "KB",
    root_page_id: "1",
    api_token_ciphertext: Buffer.from("ct"),
    status: "active",
    last_export_at: null,
    last_export_error: null,
    created_at: "2026-08-01T00:00:00.000Z",
    updated_at: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("PgConfluenceExportConfigStore.listActiveTenantIds", () => {
  it("returns every tenant_id the bulk query yields, via a single round trip", async () => {
    let queryCount = 0;
    const store = makeStore((sql) => {
      if (/^SELECT tenant_id FROM wiki\.confluence_export_config_active_tenant_ids\(\)$/.test(sql.trim())) {
        queryCount += 1;
        return { rows: [{ tenant_id: "tenant-a" }, { tenant_id: "tenant-b" }] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    const result = await store.listActiveTenantIds();

    expect(result).toEqual(["tenant-a", "tenant-b"]);
    expect(queryCount).toBe(1);
  });

  it("returns an empty array when no tenant has an active config", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT tenant_id FROM wiki\.confluence_export_config_active_tenant_ids\(\)$/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.listActiveTenantIds()).toEqual([]);
  });
});

describe("PgConfluenceExportConfigStore.claimExportLease", () => {
  it("issues an UPDATE ... RETURNING and returns the claimed config when a row matches", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [claimedRow()] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    const result = await store.claimExportLease(TENANT_ID, "2026-08-12T00:00:00.000Z", 60_000);

    expect(capturedSql).toContain("RETURNING");
    expect(capturedSql).toContain("status = 'active'");
    expect(capturedParams?.[0]).toBe(TENANT_ID);
    expect(capturedParams?.[1]).toBe("2026-08-12T00:00:00.000Z");
    // staleBefore = claimedAt - leaseDurationMs
    expect(capturedParams?.[2]).toBe("2026-08-11T23:59:00.000Z");
    expect(result?.tenantId).toBe(TENANT_ID);
  });

  it("returns null when the UPDATE matches no row (not active, or lease still held)", async () => {
    const store = makeStore((sql) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.claimExportLease(TENANT_ID, "2026-08-12T00:00:00.000Z", 60_000)).toBeNull();
  });
});

describe("PgConfluenceExportConfigStore.releaseExportLease", () => {
  it("issues an UPDATE guarded by the fencing token (export_claimed_at = $2)", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.releaseExportLease(TENANT_ID, "2026-08-12T00:00:00.000Z");

    expect(capturedSql).toContain("export_claimed_at = NULL");
    expect(capturedSql).toContain("export_claimed_at = $2");
    expect(capturedParams).toEqual([TENANT_ID, "2026-08-12T00:00:00.000Z"]);
  });
});

describe("PgConfluenceExportConfigStore.hasActiveLease", () => {
  it("returns true when the stored export_claimed_at is unexpired as of asOf", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT export_claimed_at FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [{ export_claimed_at: "2026-08-12T00:00:00.000Z" }] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.hasActiveLease(TENANT_ID, "2026-08-12T00:00:30.000Z", 60_000)).toBe(true);
  });

  it("returns false when export_claimed_at is null", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT export_claimed_at FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [{ export_claimed_at: null }] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.hasActiveLease(TENANT_ID, "2026-08-12T00:00:30.000Z", 60_000)).toBe(false);
  });

  it("returns false when export_claimed_at is older than leaseDurationMs", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT export_claimed_at FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [{ export_claimed_at: "2026-08-12T00:00:00.000Z" }] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.hasActiveLease(TENANT_ID, "2026-08-12T01:00:00.000Z", 60_000)).toBe(false);
  });

  it("returns true at the exact leaseDurationMs boundary, matching claimExportLease's own strict-greater-than-elapsed reclaim rule", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT export_claimed_at FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [{ export_claimed_at: "2026-08-12T00:00:00.000Z" }] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.hasActiveLease(TENANT_ID, "2026-08-12T00:01:00.000Z", 60_000)).toBe(true);
  });

  it("returns false when no row exists for the tenant", async () => {
    const store = makeStore((sql) => {
      if (/^SELECT export_claimed_at FROM wiki\.confluence_export_config/.test(sql.trim())) {
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    expect(await store.hasActiveLease(TENANT_ID, "2026-08-12T00:00:30.000Z", 60_000)).toBe(false);
  });
});

describe("PgConfluenceExportConfigStore.recordExportResult", () => {
  it("issues an UPDATE writing last_export_at/last_export_error, never touching export_claimed_at", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        capturedSql = sql;
        capturedParams = params;
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.recordExportResult(TENANT_ID, "2026-08-12T00:05:00.000Z", "boom");

    expect(capturedSql).toContain("last_export_at = $2");
    expect(capturedSql).toContain("last_export_error = $3");
    expect(capturedSql).not.toContain("export_claimed_at");
    expect(capturedParams).toEqual([TENANT_ID, "2026-08-12T00:05:00.000Z", "boom"]);
  });

  it("writes a null lastExportError for a clean run", async () => {
    let capturedParams: unknown[] | undefined;
    const store = makeStore((sql, params) => {
      if (/^UPDATE wiki\.confluence_export_config/.test(sql.trim())) {
        capturedParams = params;
        return { rows: [] };
      }
      throw new Error(`unexpected query in test: ${sql}`);
    });

    await store.recordExportResult(TENANT_ID, "2026-08-12T00:05:00.000Z", null);

    expect(capturedParams?.[2]).toBeNull();
  });
});

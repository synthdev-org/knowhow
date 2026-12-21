// Unit coverage for PgCodeContainerReader's request validation, fail-closed sensitivity handling
// and result shaping against a fake pool (SQL-side caps and exclusions are proven against real
// Postgres in pg-code-container-reader.integration.test.ts).

import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { ContainerSensitivityUnavailableError, InvalidCodeContainerReadError } from "../../domain/errors.js";
import { PgCodeContainerReader } from "./pg-code-container-reader.js";
import type { PgPool, TenantPoolMap } from "./pg-pool.js";

const SCOPE = { tenantId: "t1", repo: "r", branch: "b", excludePathRegexes: ["^vendor/"] };

function readerWith(handler: (sql: string, params: unknown[]) => unknown[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool: PgPool = {
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: handler(sql, params) as never[] };
      },
      release: () => {},
    }),
  };
  const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  return { reader: new PgCodeContainerReader({ default: pool } as TenantPoolMap, resolver), calls };
}

function aggregate(overrides: Record<string, unknown> = {}) {
  return { document_count: 3, included_count: 2, sensitivities: ["internal", "restricted"], missing_sensitivity_count: 0, trust_tier: "2", ...overrides };
}

function metadataHandler(agg: Record<string, unknown>) {
  return (sql: string) => {
    if (/count\(\*\)::int AS document_count/.test(sql)) return [agg];
    if (/SELECT DISTINCT scope/.test(sql)) return [{ scope: "global" }, { scope: "team-a" }];
    if (/FROM documents\s+WHERE/.test(sql)) {
      return [{ source_id: "s1", path: "src/a.ts", language: "typescript", size_bytes: "12", content_hash: "h1" }];
    }
    return [];
  };
}

describe("PgCodeContainerReader.readMetadata", () => {
  it("returns the most restrictive sensitivity, scopes, tier and a truncated flag", async () => {
    const { reader } = readerWith(metadataHandler(aggregate()));
    const result = await reader.readMetadata(SCOPE, 1);

    expect(result.contextDefaults).toEqual({ sensitivity: "restricted", trustTier: 2, scopes: ["global", "team-a"] });
    expect(result.files).toEqual([{ sourceID: "s1", path: "src/a.ts", language: "typescript", sizeBytes: 12, contentHash: "h1" }]);
    expect(result.includedFileCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("passes the cap and the exclusions as bound parameters, never in the SQL text", async () => {
    const { reader, calls } = readerWith(metadataHandler(aggregate()));
    await reader.readMetadata(SCOPE, 7);

    const fileQuery = calls.find((c) => /LIMIT \$5/.test(c.sql))!;
    expect(fileQuery.params).toEqual(["t1", "r", "b", ["^vendor/"], 7]);
    expect(calls.every((c) => !c.sql.includes("vendor"))).toBe(true);
  });

  it("returns null context defaults for a container with no documents", async () => {
    const { reader } = readerWith(() => [aggregate({ document_count: 0, included_count: 0, sensitivities: [] })]);
    expect(await reader.readMetadata(SCOPE, 10)).toEqual({ files: [], includedFileCount: 0, truncated: false, contextDefaults: null });
  });

  it.each([
    ["a document without sensitivity", { missing_sensitivity_count: 1 }],
    ["an unknown sensitivity value", { sensitivities: ["internal", "top-secret"] }],
  ])("fails closed on %s", async (_name, overrides) => {
    const { reader } = readerWith(metadataHandler(aggregate(overrides)));
    await expect(reader.readMetadata(SCOPE, 10)).rejects.toBeInstanceOf(ContainerSensitivityUnavailableError);
  });

  it("treats a missing or odd trust tier as the least trusted (3)", async () => {
    const { reader } = readerWith(metadataHandler(aggregate({ trust_tier: null })));
    expect((await reader.readMetadata(SCOPE, 10)).contextDefaults?.trustTier).toBe(3);
  });

  it.each([0, -1, 1.5, 20_001])("rejects maxFiles %s before any query", async (maxFiles) => {
    const { reader, calls } = readerWith(() => []);
    await expect(reader.readMetadata(SCOPE, maxFiles)).rejects.toBeInstanceOf(InvalidCodeContainerReadError);
    expect(calls).toEqual([]);
  });

  it("rejects too many, empty or over-long exclusion patterns", async () => {
    const { reader } = readerWith(() => []);
    for (const excludePathRegexes of [Array(101).fill("a"), [""], ["a".repeat(513)]]) {
      await expect(reader.readMetadata({ ...SCOPE, excludePathRegexes }, 10)).rejects.toBeInstanceOf(InvalidCodeContainerReadError);
    }
  });
});

describe("PgCodeContainerReader.readContentBatch", () => {
  it("returns the files and lists requested ids that were not returned, sorted", async () => {
    const { reader, calls } = readerWith(() => [{ source_id: "a", content: "x" }]);
    const batch = await reader.readContentBatch(SCOPE, ["c", "a", "b", "a"], 1000);

    expect(batch).toEqual({ files: [{ sourceID: "a", content: "x" }], omittedSourceIDs: ["b", "c"] });
    expect(calls.find((c) => /running_bytes/.test(c.sql))!.params).toEqual(["t1", "r", "b", ["^vendor/"], ["c", "a", "b", "a"], 1000]);
  });

  it("skips the query for an empty id list and rejects an oversized batch or byte cap", async () => {
    const { reader, calls } = readerWith(() => []);
    expect(await reader.readContentBatch(SCOPE, [], 10)).toEqual({ files: [], omittedSourceIDs: [] });
    expect(calls).toEqual([]);
    await expect(reader.readContentBatch(SCOPE, Array.from({ length: 501 }, (_, i) => String(i)), 10)).rejects.toBeInstanceOf(InvalidCodeContainerReadError);
    await expect(reader.readContentBatch(SCOPE, ["a"], 64 * 1024 * 1024 + 1)).rejects.toBeInstanceOf(InvalidCodeContainerReadError);
  });
});

describe("PgCodeContainerReader.listContainers", () => {
  it("drops rows without repo or branch", async () => {
    const { reader } = readerWith(() => [{ repo: "r", branch: "b" }, { repo: null, branch: "b" }]);
    expect(await reader.listContainers("t1")).toEqual([{ repo: "r", branch: "b" }]);
  });
});

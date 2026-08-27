// Unit tests for ExportLlmUsageCsv (rule-testing rule 4 — faked
// ListLlmUsageEntries, accounts/app's own wrapper, code-review finding) and
// its pure CSV-formatting helpers (formatCsvHeader/formatCsvRow/
// formatCsvFooter), tested independently of the HTTP streaming mechanics
// per docs/plans/plan-llm-usage-dashboard.md WP2's "Tests" subsection.

import { describe, expect, it, vi } from "vitest";

import type { UsageEntryPage, UsageLogEntry } from "@knowhow/llm-usage";

import { ExportLlmUsageCsv, formatCostUsd, formatCsvFooter, formatCsvHeader, formatCsvRow } from "./export-llm-usage-csv.js";

function entry(overrides: Partial<UsageLogEntry> = {}): UsageLogEntry {
  return {
    id: "entry-1",
    provider: "bedrock",
    model: "claude",
    host: "bedrock.us-east-1.amazonaws.com",
    callSite: "layer1_prefix_fusion",
    inputTokens: 100,
    outputTokens: 50,
    cachedInputTokens: null,
    costUsd: 0.01,
    latencyMs: 250,
    status: "success",
    errorType: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

async function collect(gen: AsyncGenerator<string, void, void>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return chunks;
}

describe("formatCsvHeader", () => {
  it("returns a fixed header row matching UsageLogEntry's fields", () => {
    expect(formatCsvHeader()).toBe("timestamp,provider,model,callSite,inputTokens,outputTokens,costUsd,latencyMs,status,errorType\n");
  });
});

describe("formatCsvRow", () => {
  it("formats a plain success row with no escaping needed", () => {
    expect(formatCsvRow(entry())).toBe("2026-08-01T00:00:00.000Z,bedrock,claude,layer1_prefix_fusion,100,50,0.01,250,success,\n");
  });

  it("renders a null costUsd as an empty field, not the string 'null'", () => {
    expect(formatCsvRow(entry({ costUsd: null }))).toContain(",100,50,,250,success,");
  });

  it("renders a negative costUsd (e.g. a provider credit/refund) as a plain number, not quote-prefixed into text (code-review finding)", () => {
    expect(formatCsvRow(entry({ costUsd: -0.5 }))).toContain(",100,50,-0.5,250,success,");
  });

  it("renders a negative cost that rounds away to zero at 10-digit precision as \"0\", not the confusing literal \"-0\" (code-review finding)", () => {
    expect(formatCsvRow(entry({ costUsd: -1e-11 }))).toContain(",100,50,0,250,success,");
  });

  it("renders errorType for an error row", () => {
    expect(formatCsvRow(entry({ status: "error", errorType: "timeout" }))).toContain(",error,timeout\n");
  });

  it("quotes and doubles embedded quotes in a field containing a comma", () => {
    const row = formatCsvRow(entry({ provider: 'acme, "custom"' }));
    expect(row).toContain('"acme, ""custom"""');
  });

  it("quotes a field containing an embedded newline", () => {
    const row = formatCsvRow(entry({ model: "line1\nline2" }));
    expect(row).toContain('"line1\nline2"');
  });

  it("quotes a field containing a bare carriage return with no accompanying newline (code-review finding)", () => {
    const row = formatCsvRow(entry({ model: "line1\rline2" }));
    expect(row).toContain('"line1\rline2"');
  });
});

describe("formatCsvFooter", () => {
  it("carries the total exported row count", () => {
    expect(formatCsvFooter(0)).toBe("# export complete,rows=0\n");
    expect(formatCsvFooter(123)).toBe("# export complete,rows=123\n");
  });
});

describe("formatCostUsd", () => {
  it("strips trailing zeros from a simple decimal", () => {
    expect(formatCostUsd(0.01)).toBe("0.01");
  });

  it("strips a trailing decimal point left after removing a full 10-digit all-zero fraction — the longest run the bounded {1,10} regex must still match in one shot", () => {
    expect(formatCostUsd(5.00000000004)).toBe("5");
  });

  it("strips the maximum possible run of trailing zeros a toFixed(10) fraction can produce (code-review finding, typescript:S8786 regression guard: the previous unbounded `/0+$/` regex was flagged for super-linear backtracking on an unanchored quantifier)", () => {
    // 0.30000000001 rounds under toFixed(10) to "0.3000000000" — nine
    // trailing zeros, one short of the field's full 10-digit width, the
    // longest run this code path can ever actually produce.
    expect(formatCostUsd(0.30000000001)).toBe("0.3");
  });

  it("leaves a fraction with no trailing zero untouched — a run of zeros immediately followed by a non-zero digit, the shape that made the old unbounded `/0+$/` regex backtrack", () => {
    expect(formatCostUsd(5.0000000001)).toBe("5.0000000001");
  });

  it("renders an integer value with no decimal formatting at all", () => {
    expect(formatCostUsd(3)).toBe("3");
  });
});

describe("ExportLlmUsageCsv.execute", () => {
  it("yields header, then rows, then footer — for a single-page result", async () => {
    const page: UsageEntryPage = { entries: [entry({ id: "e1" }), entry({ id: "e2" })], nextCursor: null };
    const listLlmUsageEntries = { execute: vi.fn(async () => page) };
    const useCase = new ExportLlmUsageCsv({ listLlmUsageEntries });

    const chunks = await collect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" }));

    expect(chunks[0]).toBe(formatCsvHeader());
    expect(chunks[1]).toBe(formatCsvRow(entry({ id: "e1" })));
    expect(chunks[2]).toBe(formatCsvRow(entry({ id: "e2" })));
    expect(chunks[3]).toBe(formatCsvFooter(2));
    expect(chunks).toHaveLength(4);
    expect(listLlmUsageEntries.execute).toHaveBeenCalledTimes(1);
  });

  it("cursor-follows across multiple internal pages with no duplicate/missing rows, footer only after full exhaustion", async () => {
    const pageOne: UsageEntryPage = { entries: [entry({ id: "e1" }), entry({ id: "e2" })], nextCursor: "cursor-1" };
    const pageTwo: UsageEntryPage = { entries: [entry({ id: "e3" })], nextCursor: null };
    const listLlmUsageEntries = {
      execute: vi.fn(async (input: { cursor?: string }) => (input.cursor === undefined ? pageOne : pageTwo)),
    };
    const useCase = new ExportLlmUsageCsv({ listLlmUsageEntries });

    const chunks = await collect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" }));

    const rowChunks = chunks.slice(1, -1);
    expect(rowChunks).toEqual([entry({ id: "e1" }), entry({ id: "e2" }), entry({ id: "e3" })].map((e) => formatCsvRow(e)));
    expect(chunks.at(-1)).toBe(formatCsvFooter(3));
    expect(listLlmUsageEntries.execute).toHaveBeenCalledTimes(2);
    expect(listLlmUsageEntries.execute).toHaveBeenNthCalledWith(2, expect.objectContaining({ tenantId: "tenant-a", cursor: "cursor-1" }));
  });

  it("yields a headers-only-plus-footer CSV for an empty result", async () => {
    const listLlmUsageEntries = { execute: vi.fn(async () => ({ entries: [], nextCursor: null }) as UsageEntryPage) };
    const useCase = new ExportLlmUsageCsv({ listLlmUsageEntries });

    const chunks = await collect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" }));

    expect(chunks).toEqual([formatCsvHeader(), formatCsvFooter(0)]);
  });

  it("passes actingRole/filters through to every page fetch (code-review finding — now routed through accounts/app's own ListLlmUsageEntries, so its own assertCan gets the caller's role too)", async () => {
    const listLlmUsageEntries = { execute: vi.fn(async () => ({ entries: [], nextCursor: null }) as UsageEntryPage) };
    const useCase = new ExportLlmUsageCsv({ listLlmUsageEntries });

    await collect(
      useCase.execute({
        actingRole: "admin",
        tenantId: "tenant-a",
        from: "2026-08-01T00:00:00.000Z",
        to: "2026-08-08T00:00:00.000Z",
        filters: { status: "error" },
      }),
    );

    expect(listLlmUsageEntries.execute).toHaveBeenCalledWith(
      expect.objectContaining({ actingRole: "admin", tenantId: "tenant-a", filters: { status: "error" } }),
    );
  });

  it("propagates a mid-stream failure from the port to the consumer — no footer chunk is ever yielded", async () => {
    const pageOne: UsageEntryPage = { entries: [entry({ id: "e1" })], nextCursor: "cursor-1" };
    const listLlmUsageEntries = {
      execute: vi.fn(async (input: { cursor?: string }) => {
        if (input.cursor === undefined) {
          return pageOne;
        }
        throw new Error("boom");
      }),
    };
    const useCase = new ExportLlmUsageCsv({ listLlmUsageEntries });

    const gen = useCase.execute({ actingRole: "admin", tenantId: "tenant-a", from: "2026-08-01T00:00:00.000Z", to: "2026-08-08T00:00:00.000Z" });
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of gen) {
          seen.push(chunk);
        }
      })(),
    ).rejects.toThrow("boom");
    expect(seen).toEqual([formatCsvHeader(), formatCsvRow(entry({ id: "e1" }))]);
  });
});

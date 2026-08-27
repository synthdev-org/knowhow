// Unit coverage for wiki-export-health-rules.ts's own shared predicate —
// mirrors connector-health-rules.test.tsx's structure exactly. `.tsx`
// extension is required even though this file has no JSX (packages/admin's
// own vitest.config.ts only collects `src/**/*.test.tsx`).
import { describe, expect, it } from "vitest";

import type { ConfluenceExportConfigDto } from "../../api/client";

import { DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS, confluenceExportNeedsAttention } from "./wiki-export-health-rules";

const NOW = new Date("2026-08-12T00:00:00.000Z");
// Deliberately NOT the shipped default — every test below passes this
// explicitly through `config.exportIntervalMs` so a regression back to the
// hardcoded default (rather than actually reading the fetched config) would
// fail these tests instead of passing by coincidence.
const INTERVAL_MS = 60 * 60 * 1000; // 1 hour

function config(
  overrides: Partial<Pick<ConfluenceExportConfigDto, "status" | "lastExportAt" | "exportIntervalMs">> = {},
): Pick<ConfluenceExportConfigDto, "status" | "lastExportAt" | "exportIntervalMs"> {
  return {
    status: "active",
    lastExportAt: NOW.toISOString(),
    exportIntervalMs: INTERVAL_MS,
    ...overrides,
  };
}

function isoMsAgo(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

describe("confluenceExportNeedsAttention", () => {
  it("is false — fresh — when the last export was recent", () => {
    expect(confluenceExportNeedsAttention(config({ lastExportAt: isoMsAgo(60 * 1000) }), NOW)).toBe(false);
  });

  it("is false — borderline — just under twice the configured interval", () => {
    expect(confluenceExportNeedsAttention(config({ lastExportAt: isoMsAgo(2 * INTERVAL_MS - 1) }), NOW)).toBe(false);
  });

  it("is true — borderline — just over twice the configured interval", () => {
    expect(confluenceExportNeedsAttention(config({ lastExportAt: isoMsAgo(2 * INTERVAL_MS + 1) }), NOW)).toBe(true);
  });

  it("is true — stale — far beyond the threshold", () => {
    expect(confluenceExportNeedsAttention(config({ lastExportAt: isoMsAgo(10 * INTERVAL_MS) }), NOW)).toBe(true);
  });

  it("is false for a disabled config, regardless of age", () => {
    expect(confluenceExportNeedsAttention(config({ status: "disabled", lastExportAt: isoMsAgo(10 * INTERVAL_MS) }), NOW)).toBe(false);
  });

  it("is false for an active config that has never exported yet", () => {
    expect(confluenceExportNeedsAttention(config({ lastExportAt: null }), NOW)).toBe(false);
  });

  // The core regression this suite guards against: using a NON-default
  // interval must flip the verdict relative to what the old hardcoded
  // DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS (weekly-scale) would have produced
  // for the same age. 3 hours is well past "stale" for a 1-hour configured
  // interval, but nowhere near stale for the old weekly default — proving
  // the function reads `config.exportIntervalMs`, not the shipped constant.
  it("uses the CONFIGURED interval, not the shipped default, when both would disagree", () => {
    const lastExportAt = isoMsAgo(3 * INTERVAL_MS);
    expect(confluenceExportNeedsAttention(config({ lastExportAt }), NOW)).toBe(true);
    expect(confluenceExportNeedsAttention({ status: "active", lastExportAt, exportIntervalMs: DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS }, NOW)).toBe(false);
  });

  it("falls back to the shipped default interval only when exportIntervalMs is absent from the response", () => {
    const staleForDefault = isoMsAgo(DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS * 3);
    const configWithoutInterval = { status: "active" as const, lastExportAt: staleForDefault } as Pick<
      ConfluenceExportConfigDto,
      "status" | "lastExportAt" | "exportIntervalMs"
    >;
    expect(confluenceExportNeedsAttention(configWithoutInterval, NOW)).toBe(true);
  });
});

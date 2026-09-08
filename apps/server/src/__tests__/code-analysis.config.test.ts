// Unit coverage for the code-analysis/ config loader (composition-root
// wiring stage) — flagged as a gap by plan-audit against
// docs/plans/plan-code-ast-analysis.md Phase 3: previously exercised only
// indirectly via main.ts wiring, never standalone. Pure function reading
// process.env, so per docs/rules/rule-testing.md rule 1 this needs a unit
// test in the same change as the loader itself.

import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";

import { CODE_PARSER_GUARD_DEFAULTS } from "@knowhow/code-analysis";

import { loadCodeAnalysisConfig } from "../config/code-analysis.config.js";

describe("loadCodeAnalysisConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to the documented 500ms ingest timeout and the package's own guard defaults when nothing is set", () => {
    vi.stubEnv("CODE_ANALYSIS_INGEST_TIMEOUT_MICROS", undefined);
    vi.stubEnv("CODE_ANALYSIS_MAX_FILE_BYTES", undefined);
    vi.stubEnv("CODE_ANALYSIS_MAX_FILE_LINES", undefined);
    vi.stubEnv("CODE_ANALYSIS_MAX_NODE_COUNT", undefined);

    expect(loadCodeAnalysisConfig()).toEqual({
      ingestTimeoutMicros: 500_000,
      guards: CODE_PARSER_GUARD_DEFAULTS,
    });
  });

  it("parses each env var override to a number when set", () => {
    vi.stubEnv("CODE_ANALYSIS_INGEST_TIMEOUT_MICROS", "250000");
    vi.stubEnv("CODE_ANALYSIS_MAX_FILE_BYTES", "2000000");
    vi.stubEnv("CODE_ANALYSIS_MAX_FILE_LINES", "40000");
    vi.stubEnv("CODE_ANALYSIS_MAX_NODE_COUNT", "1000000");

    expect(loadCodeAnalysisConfig()).toEqual({
      ingestTimeoutMicros: 250_000,
      guards: { maxFileBytes: 2_000_000, maxFileLines: 40_000, maxNodeCount: 1_000_000 },
    });
  });

  // The ingest-time budget is deliberately smaller than the batch job's own
  // DEFAULT_TIMEOUT_MICROS (plan Phase 3, "Ingest-time parse stays on the
  // main thread") — pinned here as a config-value assertion so the two
  // call sites' timeout split can't silently collapse back to one shared
  // constant.
  it("defaults the ingest timeout strictly below the package's own batch-job default", async () => {
    const { DEFAULT_TIMEOUT_MICROS } = await import("@knowhow/code-analysis");
    expect(loadCodeAnalysisConfig().ingestTimeoutMicros).toBeLessThan(DEFAULT_TIMEOUT_MICROS);
  });

  it("throws a named config error when an override is not a valid integer", () => {
    vi.stubEnv("CODE_ANALYSIS_INGEST_TIMEOUT_MICROS", "not-a-number");

    expect(() => loadCodeAnalysisConfig()).toThrow(/CODE_ANALYSIS_INGEST_TIMEOUT_MICROS/);
  });
});

import { afterEach, describe, expect, it } from "vitest";

import { loadReconciliationConfig } from "./reconciliation.config.js";

const RECONCILIATION_ENV_VARS = [
  "RECONCILIATION_ENABLED",
  "RECONCILIATION_SWEEP_INTERVAL_MS",
  "RECONCILIATION_MAX_JUDGMENTS_PER_RUN",
  "RECONCILIATION_PRE_FILTER_THRESHOLD",
  "RECONCILIATION_TENANT_IDS",
  "RECONCILIATION_FIND_CANDIDATES_LIMIT",
  "RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE",
] as const;

function clearReconciliationEnv(): void {
  for (const name of RECONCILIATION_ENV_VARS) {
    delete process.env[name];
  }
}

afterEach(() => {
  clearReconciliationEnv();
});

describe("loadReconciliationConfig defaults", () => {
  it("defaults enabled to true when RECONCILIATION_ENABLED is unset", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().enabled).toBe(true);
  });

  it("defaults intervalMs to one week in milliseconds", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().intervalMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("defaults maxJudgmentsPerRun to 200", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().maxJudgmentsPerRun).toBe(200);
  });

  it("defaults preFilterThreshold to 0.5", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().preFilterThreshold).toBe(0.5);
  });

  it("defaults tenantIds to an empty array", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().tenantIds).toEqual([]);
  });

  it("defaults findCandidatesLimit to 20", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().findCandidatesLimit).toBe(20);
  });

  it("defaults listFactIdsPageSize to 50", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().listFactIdsPageSize).toBe(50);
  });
});

describe("loadReconciliationConfig enabled — enabledUnlessLiterallyFalse", () => {
  it("disables only on the literal string \"false\"", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_ENABLED = "false";
    expect(loadReconciliationConfig().enabled).toBe(false);
  });

  it("stays enabled for a typo'd value instead of silently disabling", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_ENABLED = "flase";
    expect(loadReconciliationConfig().enabled).toBe(true);
  });

  it("stays enabled for an empty string", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_ENABLED = "";
    expect(loadReconciliationConfig().enabled).toBe(true);
  });
});

describe("loadReconciliationConfig numeric overrides", () => {
  it("overrides intervalMs from RECONCILIATION_SWEEP_INTERVAL_MS", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_SWEEP_INTERVAL_MS = "60000";
    expect(loadReconciliationConfig().intervalMs).toBe(60000);
  });

  it("overrides maxJudgmentsPerRun from RECONCILIATION_MAX_JUDGMENTS_PER_RUN", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_MAX_JUDGMENTS_PER_RUN = "50";
    expect(loadReconciliationConfig().maxJudgmentsPerRun).toBe(50);
  });

  it("overrides preFilterThreshold from RECONCILIATION_PRE_FILTER_THRESHOLD", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_PRE_FILTER_THRESHOLD = "0.75";
    expect(loadReconciliationConfig().preFilterThreshold).toBe(0.75);
  });

  it("overrides findCandidatesLimit from RECONCILIATION_FIND_CANDIDATES_LIMIT", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_FIND_CANDIDATES_LIMIT = "5";
    expect(loadReconciliationConfig().findCandidatesLimit).toBe(5);
  });

  it("overrides listFactIdsPageSize from RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE = "10";
    expect(loadReconciliationConfig().listFactIdsPageSize).toBe(10);
  });

  it("throws a named config error for a non-numeric override", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_MAX_JUDGMENTS_PER_RUN = "not-a-number";
    expect(() => loadReconciliationConfig()).toThrow(
      /RECONCILIATION_MAX_JUDGMENTS_PER_RUN must be a number, got "not-a-number"/,
    );
  });

  it("names RECONCILIATION_SWEEP_INTERVAL_MS specifically in its own error, not a blank/wrong name", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_SWEEP_INTERVAL_MS = "not-a-number";
    expect(() => loadReconciliationConfig()).toThrow(
      /^RECONCILIATION_SWEEP_INTERVAL_MS must be a number, got "not-a-number"$/,
    );
  });

  it("names RECONCILIATION_PRE_FILTER_THRESHOLD specifically in its own error, not a blank/wrong name", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_PRE_FILTER_THRESHOLD = "not-a-number";
    expect(() => loadReconciliationConfig()).toThrow(
      /^RECONCILIATION_PRE_FILTER_THRESHOLD must be a number, got "not-a-number"$/,
    );
  });

  it("names RECONCILIATION_FIND_CANDIDATES_LIMIT specifically in its own error, not a blank/wrong name", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_FIND_CANDIDATES_LIMIT = "not-a-number";
    expect(() => loadReconciliationConfig()).toThrow(
      /^RECONCILIATION_FIND_CANDIDATES_LIMIT must be a number, got "not-a-number"$/,
    );
  });

  it("names RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE specifically in its own error, not a blank/wrong name", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE = "not-a-number";
    expect(() => loadReconciliationConfig()).toThrow(
      /^RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE must be a number, got "not-a-number"$/,
    );
  });
});

describe("loadReconciliationConfig tenantIds parsing", () => {
  it("returns an empty array when RECONCILIATION_TENANT_IDS is unset", () => {
    clearReconciliationEnv();
    expect(loadReconciliationConfig().tenantIds).toEqual([]);
  });

  it("returns an empty array when RECONCILIATION_TENANT_IDS is blank", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_TENANT_IDS = "   ";
    expect(loadReconciliationConfig().tenantIds).toEqual([]);
  });

  it("splits a comma-separated list and trims whitespace around each id", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_TENANT_IDS = "tenant-a, tenant-b ,tenant-c";
    expect(loadReconciliationConfig().tenantIds).toEqual(["tenant-a", "tenant-b", "tenant-c"]);
  });

  it("drops empty entries produced by trailing/duplicate commas", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_TENANT_IDS = "tenant-a,,tenant-b,";
    expect(loadReconciliationConfig().tenantIds).toEqual(["tenant-a", "tenant-b"]);
  });

  it("returns a single-element array for one tenant id with no commas", () => {
    clearReconciliationEnv();
    process.env.RECONCILIATION_TENANT_IDS = "only-tenant";
    expect(loadReconciliationConfig().tenantIds).toEqual(["only-tenant"]);
  });
});

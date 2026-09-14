// Unit tests for tools/contract-step-gate.ts (docs/rules/rule-testing.md rule 1 — new, branchy
// logic gating the plan's one irreversible action, per plan-knowhow-phase-3.md Phase 5's own
// explicit instruction: "does not ship as prose-only conditions"). Every collaborator is faked at
// its port (the injected countLoadFailedSinceCutover/readOldTableWatermarks/
// countQuarantinedTenants, plus a fake QueryExecutor for the two Postgres-reader factories) —
// real-Postgres coverage lives in the sibling *.integration.test.ts file (rule 7).
//
// Coverage: each of the four conditions true/false in isolation (8 cases), the AND of all of them
// (both "all pass" and "single-condition-fails-the-whole-gate" for every condition, including a
// dedicated case for (d) per the plan's own Tests subsection), plus the pure
// evaluateLicenseCycleElapsed/evaluateOldTablesQuiescentSinceCutover helpers and CLI arg parsing.

import { describe, expect, it } from "vitest";

import {
  DEFAULT_LICENSE_CYCLE_DAYS,
  createPostgresOldTableWatermarkReader,
  createPostgresQuarantinedTenantCounter,
  evaluateContractStepGate,
  evaluateLicenseCycleElapsed,
  evaluateOldTablesQuiescentSinceCutover,
  parseArgs,
  type ContractStepGateOptions,
  type OldTableWatermarks,
  type QueryExecutor,
} from "./contract-step-gate.js";

const CUTOVER_AT = new Date("2026-01-01T00:00:00.000Z");

function daysAfter(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

function allNullWatermarks(): OldTableWatermarks {
  return { oidcConfigMaxUpdatedAt: null, oidcIdentityMaxCreatedAt: null, oidcLoginAttemptMaxActivityAt: null };
}

/** A fully-passing baseline set of options — individual tests override exactly one field to
 *  isolate that condition's effect on the overall AND, per this file's own header comment. */
function baseOptions(overrides: Partial<ContractStepGateOptions> = {}): ContractStepGateOptions {
  return {
    cutoverAt: CUTOVER_AT,
    now: () => daysAfter(CUTOVER_AT, DEFAULT_LICENSE_CYCLE_DAYS + 1),
    selfHostedBackupConfirmed: true,
    countLoadFailedSinceCutover: async () => 0,
    readOldTableWatermarks: async () => allNullWatermarks(),
    countQuarantinedTenants: async () => 0,
    ...overrides,
  };
}

// -------------------------------------------------------------------------------------------
// Pure helpers
// -------------------------------------------------------------------------------------------

describe("evaluateLicenseCycleElapsed (condition c)", () => {
  it("passes once at least a full cycle has elapsed", () => {
    const result = evaluateLicenseCycleElapsed(CUTOVER_AT, daysAfter(CUTOVER_AT, 30), 30);
    expect(result.ok).toBe(true);
  });

  it("fails before a full cycle has elapsed", () => {
    const result = evaluateLicenseCycleElapsed(CUTOVER_AT, daysAfter(CUTOVER_AT, 29), 30);
    expect(result.ok).toBe(false);
  });

  it("defaults to DEFAULT_LICENSE_CYCLE_DAYS when no cycle length is supplied", () => {
    expect(evaluateLicenseCycleElapsed(CUTOVER_AT, daysAfter(CUTOVER_AT, DEFAULT_LICENSE_CYCLE_DAYS)).ok).toBe(true);
    expect(evaluateLicenseCycleElapsed(CUTOVER_AT, daysAfter(CUTOVER_AT, DEFAULT_LICENSE_CYCLE_DAYS - 1)).ok).toBe(false);
  });
});

describe("evaluateOldTablesQuiescentSinceCutover (condition b)", () => {
  it("passes when every watermark is null (tables empty)", () => {
    expect(evaluateOldTablesQuiescentSinceCutover(allNullWatermarks(), CUTOVER_AT).ok).toBe(true);
  });

  it("passes when every watermark strictly predates the cutover", () => {
    const watermarks: OldTableWatermarks = {
      oidcConfigMaxUpdatedAt: daysAfter(CUTOVER_AT, -1),
      oidcIdentityMaxCreatedAt: daysAfter(CUTOVER_AT, -2),
      oidcLoginAttemptMaxActivityAt: daysAfter(CUTOVER_AT, -3),
    };
    expect(evaluateOldTablesQuiescentSinceCutover(watermarks, CUTOVER_AT).ok).toBe(true);
  });

  it("fails when oidc_config was updated at/after cutover", () => {
    const watermarks: OldTableWatermarks = { ...allNullWatermarks(), oidcConfigMaxUpdatedAt: CUTOVER_AT };
    const result = evaluateOldTablesQuiescentSinceCutover(watermarks, CUTOVER_AT);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("accounts.oidc_config");
  });

  it("fails when oidc_identity was written after cutover", () => {
    const watermarks: OldTableWatermarks = { ...allNullWatermarks(), oidcIdentityMaxCreatedAt: daysAfter(CUTOVER_AT, 1) };
    const result = evaluateOldTablesQuiescentSinceCutover(watermarks, CUTOVER_AT);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("accounts.oidc_identity");
  });

  it("fails when oidc_login_attempt was written after cutover", () => {
    const watermarks: OldTableWatermarks = { ...allNullWatermarks(), oidcLoginAttemptMaxActivityAt: daysAfter(CUTOVER_AT, 1) };
    const result = evaluateOldTablesQuiescentSinceCutover(watermarks, CUTOVER_AT);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("accounts.oidc_login_attempt");
  });

  it("names every offending table when more than one has post-cutover activity", () => {
    const watermarks: OldTableWatermarks = {
      oidcConfigMaxUpdatedAt: daysAfter(CUTOVER_AT, 1),
      oidcIdentityMaxCreatedAt: daysAfter(CUTOVER_AT, 1),
      oidcLoginAttemptMaxActivityAt: null,
    };
    const result = evaluateOldTablesQuiescentSinceCutover(watermarks, CUTOVER_AT);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("accounts.oidc_config");
    expect(result.detail).toContain("accounts.oidc_identity");
    expect(result.detail).not.toContain("accounts.oidc_login_attempt");
  });
});

// -------------------------------------------------------------------------------------------
// evaluateContractStepGate — each condition true/false in isolation, plus the AND of all four
// (docs/rules/rule-testing.md rule 1 / plan-knowhow-phase-3.md Phase 5's own Tests subsection).
// -------------------------------------------------------------------------------------------

describe("evaluateContractStepGate", () => {
  it("passes overall when all four conditions plus the backup confirmation hold", async () => {
    const result = await evaluateContractStepGate(baseOptions());
    expect(result.ok).toBe(true);
    expect(result.zeroLoadFailedEvents.ok).toBe(true);
    expect(result.oldTablesQuiescentSinceCutover.ok).toBe(true);
    expect(result.licenseCycleElapsed.ok).toBe(true);
    expect(result.zeroQuarantinedTenants.ok).toBe(true);
    expect(result.selfHostedBackupConfirmed.ok).toBe(true);
  });

  describe("condition (a) — zero load_failed events", () => {
    it("passes in isolation when the count is zero", async () => {
      const result = await evaluateContractStepGate(baseOptions({ countLoadFailedSinceCutover: async () => 0 }));
      expect(result.zeroLoadFailedEvents.ok).toBe(true);
      expect(result.ok).toBe(true);
    });

    it("fails in isolation, and fails the whole gate, when the count is nonzero", async () => {
      const result = await evaluateContractStepGate(baseOptions({ countLoadFailedSinceCutover: async () => 3 }));
      expect(result.zeroLoadFailedEvents.ok).toBe(false);
      expect(result.zeroLoadFailedEvents.detail).toContain("3");
      expect(result.ok).toBe(false);
      // Every other condition still evaluates and reports its own true state — a single failing
      // condition must not short-circuit or mask the others' results.
      expect(result.oldTablesQuiescentSinceCutover.ok).toBe(true);
      expect(result.licenseCycleElapsed.ok).toBe(true);
      expect(result.zeroQuarantinedTenants.ok).toBe(true);
      expect(result.selfHostedBackupConfirmed.ok).toBe(true);
    });
  });

  describe("condition (b) — old tables quiescent since cutover", () => {
    it("passes in isolation when no old-table activity is at/after cutover", async () => {
      const result = await evaluateContractStepGate(baseOptions({ readOldTableWatermarks: async () => allNullWatermarks() }));
      expect(result.oldTablesQuiescentSinceCutover.ok).toBe(true);
      expect(result.ok).toBe(true);
    });

    it("fails in isolation, and fails the whole gate, when a table was written to at/after cutover", async () => {
      const result = await evaluateContractStepGate(
        baseOptions({ readOldTableWatermarks: async () => ({ ...allNullWatermarks(), oidcConfigMaxUpdatedAt: CUTOVER_AT }) }),
      );
      expect(result.oldTablesQuiescentSinceCutover.ok).toBe(false);
      expect(result.ok).toBe(false);
    });
  });

  describe("condition (c) — license/billing cycle elapsed", () => {
    it("passes in isolation once the cycle floor has elapsed", async () => {
      const result = await evaluateContractStepGate(baseOptions({ now: () => daysAfter(CUTOVER_AT, DEFAULT_LICENSE_CYCLE_DAYS) }));
      expect(result.licenseCycleElapsed.ok).toBe(true);
      expect(result.ok).toBe(true);
    });

    it("fails in isolation, and fails the whole gate, before the cycle floor has elapsed", async () => {
      const result = await evaluateContractStepGate(baseOptions({ now: () => daysAfter(CUTOVER_AT, 1) }));
      expect(result.licenseCycleElapsed.ok).toBe(false);
      expect(result.ok).toBe(false);
    });

    it("respects a custom licenseCycleDays override", async () => {
      const result = await evaluateContractStepGate(baseOptions({ now: () => daysAfter(CUTOVER_AT, 5), licenseCycleDays: 3 }));
      expect(result.licenseCycleElapsed.ok).toBe(true);
    });
  });

  describe("condition (d) — zero quarantined tenants (plan's own dedicated case)", () => {
    it("refuses while tier1_sso.cutover_tenant_status has any row with a non-null quarantined_at", async () => {
      const result = await evaluateContractStepGate(baseOptions({ countQuarantinedTenants: async () => 1 }));
      expect(result.zeroQuarantinedTenants.ok).toBe(false);
      expect(result.zeroQuarantinedTenants.detail).toContain("1");
      expect(result.ok).toBe(false);
    });

    it("passes once every tenant is cleared (count returns to zero)", async () => {
      const result = await evaluateContractStepGate(baseOptions({ countQuarantinedTenants: async () => 0 }));
      expect(result.zeroQuarantinedTenants.ok).toBe(true);
      expect(result.ok).toBe(true);
    });
  });

  describe("selfHostedBackupConfirmed — human confirmation input", () => {
    it("passes in isolation when the operator confirmed", async () => {
      const result = await evaluateContractStepGate(baseOptions({ selfHostedBackupConfirmed: true }));
      expect(result.selfHostedBackupConfirmed.ok).toBe(true);
      expect(result.ok).toBe(true);
    });

    it("fails in isolation, and fails the whole gate, when not confirmed", async () => {
      const result = await evaluateContractStepGate(baseOptions({ selfHostedBackupConfirmed: false }));
      expect(result.selfHostedBackupConfirmed.ok).toBe(false);
      expect(result.ok).toBe(false);
    });
  });

  it("refuses when every condition fails at once (not just the first one checked)", async () => {
    const result = await evaluateContractStepGate({
      cutoverAt: CUTOVER_AT,
      now: () => daysAfter(CUTOVER_AT, 1),
      selfHostedBackupConfirmed: false,
      countLoadFailedSinceCutover: async () => 5,
      readOldTableWatermarks: async () => ({ ...allNullWatermarks(), oidcLoginAttemptMaxActivityAt: daysAfter(CUTOVER_AT, 1) }),
      countQuarantinedTenants: async () => 2,
    });
    expect(result.ok).toBe(false);
    expect(result.zeroLoadFailedEvents.ok).toBe(false);
    expect(result.oldTablesQuiescentSinceCutover.ok).toBe(false);
    expect(result.licenseCycleElapsed.ok).toBe(false);
    expect(result.zeroQuarantinedTenants.ok).toBe(false);
    expect(result.selfHostedBackupConfirmed.ok).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------
// Real-Postgres collaborator factories — faked QueryExecutor (rule-testing rule 4: fakes/mocks
// only at ports; a real Pool is exercised in the integration suite).
// -------------------------------------------------------------------------------------------

describe("createPostgresOldTableWatermarkReader", () => {
  function fakeExecutor(watermarksBySql: Record<string, Date | null>): QueryExecutor {
    return {
      async query(sql: string) {
        for (const [needle, watermark] of Object.entries(watermarksBySql)) {
          if (sql.includes(needle)) return { rows: [{ watermark }] };
        }
        throw new Error(`unexpected SQL in test fake: ${sql}`);
      },
    };
  }

  it("maps each table's own real watermark column into the result shape", async () => {
    const configAt = new Date("2025-12-01T00:00:00.000Z");
    const identityAt = new Date("2025-12-02T00:00:00.000Z");
    const loginAttemptAt = new Date("2025-12-03T00:00:00.000Z");
    const reader = createPostgresOldTableWatermarkReader(
      fakeExecutor({
        "accounts.oidc_config": configAt,
        "accounts.oidc_identity": identityAt,
        "accounts.oidc_login_attempt": loginAttemptAt,
      }),
    );

    await expect(reader()).resolves.toEqual({
      oidcConfigMaxUpdatedAt: configAt,
      oidcIdentityMaxCreatedAt: identityAt,
      oidcLoginAttemptMaxActivityAt: loginAttemptAt,
    });
  });

  it("treats a missing row (empty table) as null, not a throw", async () => {
    const reader = createPostgresOldTableWatermarkReader({
      async query() {
        return { rows: [] };
      },
    });

    await expect(reader()).resolves.toEqual({
      oidcConfigMaxUpdatedAt: null,
      oidcIdentityMaxCreatedAt: null,
      oidcLoginAttemptMaxActivityAt: null,
    });
  });
});

describe("createPostgresQuarantinedTenantCounter", () => {
  it("returns the real count column", async () => {
    const counter = createPostgresQuarantinedTenantCounter({
      async query() {
        return { rows: [{ count: 2 }] };
      },
    });
    await expect(counter()).resolves.toBe(2);
  });

  it("treats a missing row as zero, not a throw", async () => {
    const counter = createPostgresQuarantinedTenantCounter({
      async query() {
        return { rows: [] };
      },
    });
    await expect(counter()).resolves.toBe(0);
  });
});

// -------------------------------------------------------------------------------------------
// CLI arg parsing
// -------------------------------------------------------------------------------------------

describe("parseArgs", () => {
  it("parses the two required args", () => {
    const args = parseArgs(["--cutover-at", "2026-01-01T00:00:00.000Z", "--load-failed-count-since-cutover", "0"]);
    expect(args.cutoverAt).toEqual(new Date("2026-01-01T00:00:00.000Z"));
    expect(args.loadFailedCount).toBe(0);
    expect(args.selfHostedBackupConfirmed).toBe(false);
  });

  it("parses --self-hosted-backup-confirmed as a boolean presence flag", () => {
    const args = parseArgs([
      "--cutover-at",
      "2026-01-01T00:00:00.000Z",
      "--load-failed-count-since-cutover",
      "0",
      "--self-hosted-backup-confirmed",
    ]);
    expect(args.selfHostedBackupConfirmed).toBe(true);
  });

  it("parses an optional --license-cycle-days override", () => {
    const args = parseArgs([
      "--cutover-at",
      "2026-01-01T00:00:00.000Z",
      "--load-failed-count-since-cutover",
      "0",
      "--license-cycle-days",
      "45",
    ]);
    expect(args.licenseCycleDays).toBe(45);
  });

  it("throws when --cutover-at is missing", () => {
    expect(() => parseArgs(["--load-failed-count-since-cutover", "0"])).toThrow(/--cutover-at is required/);
  });

  it("throws when --cutover-at is not a valid date", () => {
    expect(() => parseArgs(["--cutover-at", "not-a-date", "--load-failed-count-since-cutover", "0"])).toThrow(/not a valid date/);
  });

  it("throws when --load-failed-count-since-cutover is missing", () => {
    expect(() => parseArgs(["--cutover-at", "2026-01-01T00:00:00.000Z"])).toThrow(/--load-failed-count-since-cutover is required/);
  });

  it("throws when --load-failed-count-since-cutover is negative", () => {
    expect(() =>
      parseArgs(["--cutover-at", "2026-01-01T00:00:00.000Z", "--load-failed-count-since-cutover", "-1"]),
    ).toThrow(/non-negative/);
  });

  it("throws on an unrecognized argument", () => {
    expect(() => parseArgs(["--bogus"])).toThrow(/Unrecognized argument/);
  });
});

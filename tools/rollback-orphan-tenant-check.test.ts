// Unit tests for tools/rollback-orphan-tenant-check.ts (docs/rules/rule-testing.md rule 1 — new,
// branchy, safety-critical logic requires a unit test in the same change; this closes
// plan-knowhow-phase-3.md Phase 4's own "Observability & rollback" mitigation, which previously
// existed only as prose — see this file's own header comment for the full design). The real-DB
// wrapper (checkTenant) is exercised here against a faked Pool/query executor (rule-testing rule
// 4 — a port, not a real Postgres); the sole-writer/write-isolation style real-Postgres proof
// this plan uses elsewhere isn't needed here since this script does no writes at all, only reads
// two already-proven-correct tables via the migration script's own already-integration-tested
// role-scoped transaction helper.

import { describe, expect, it, vi } from "vitest";

import { checkTenant, isOrphanedTenant, parseArgs, type DestOidcConfigTimestamps } from "./rollback-orphan-tenant-check.js";

const CUTOVER_AT = new Date("2026-09-08T00:00:00.000Z");
const BEFORE_CUTOVER = new Date("2026-09-07T00:00:00.000Z");
const AFTER_CUTOVER = new Date("2026-09-08T12:00:00.000Z");

describe("isOrphanedTenant", () => {
  it("not orphaned when accounts.oidc_config already has a row, regardless of the dest row's timestamps", () => {
    const destRow: DestOidcConfigTimestamps = { createdAt: AFTER_CUTOVER, updatedAt: AFTER_CUTOVER };
    expect(isOrphanedTenant(true, destRow, CUTOVER_AT)).toBe(false);
  });

  it("not orphaned when tier1_sso.oidc_config has no row at all — nothing to check", () => {
    expect(isOrphanedTenant(false, null, CUTOVER_AT)).toBe(false);
  });

  it("not orphaned when the dest row predates the cutover (both timestamps before)", () => {
    const destRow: DestOidcConfigTimestamps = { createdAt: BEFORE_CUTOVER, updatedAt: BEFORE_CUTOVER };
    expect(isOrphanedTenant(false, destRow, CUTOVER_AT)).toBe(false);
  });

  it("ORPHANED: no source row, dest row created after cutover", () => {
    const destRow: DestOidcConfigTimestamps = { createdAt: AFTER_CUTOVER, updatedAt: AFTER_CUTOVER };
    expect(isOrphanedTenant(false, destRow, CUTOVER_AT)).toBe(true);
  });

  it("ORPHANED: no source row, dest row created before cutover but UPDATED after (e.g. ssoEnforced flipped post-cutover)", () => {
    const destRow: DestOidcConfigTimestamps = { createdAt: BEFORE_CUTOVER, updatedAt: AFTER_CUTOVER };
    expect(isOrphanedTenant(false, destRow, CUTOVER_AT)).toBe(true);
  });

  it("boundary: exactly at the cutover timestamp is NOT after it (strict greater-than)", () => {
    const destRow: DestOidcConfigTimestamps = { createdAt: CUTOVER_AT, updatedAt: CUTOVER_AT };
    expect(isOrphanedTenant(false, destRow, CUTOVER_AT)).toBe(false);
  });
});

describe("parseArgs", () => {
  it("parses --cutover-timestamp plus --tenant flags, regardless of flag order", () => {
    const result = parseArgs(["--tenant", "t-1", "--cutover-timestamp", "2026-09-08T00:00:00.000Z", "--tenant", "t-2"]);
    expect(result.tenantIds).toEqual(["t-1", "t-2"]);
    expect(result.cutoverAt.toISOString()).toBe("2026-09-08T00:00:00.000Z");
  });

  it("throws when --cutover-timestamp is missing", () => {
    expect(() => parseArgs(["--tenant", "t-1"])).toThrow(/--cutover-timestamp/);
  });

  it("throws when --cutover-timestamp is not a valid date", () => {
    expect(() => parseArgs(["--cutover-timestamp", "not-a-date", "--tenant", "t-1"])).toThrow(/not a valid date/);
  });

  it("throws when no tenant is given (delegates to the shared tenant-arg parser)", () => {
    expect(() => parseArgs(["--cutover-timestamp", "2026-09-08T00:00:00.000Z"])).toThrow();
  });
});

describe("checkTenant", () => {
  function fakePool(sourceHasRow: boolean, destRow: { created_at: Date; updated_at: Date } | undefined): { query: ReturnType<typeof vi.fn>; connect: () => Promise<unknown> } {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("accounts.oidc_config")) {
        return { rows: sourceHasRow ? [{ present: 1 }] : [] };
      }
      if (sql.includes("tier1_sso.oidc_config")) {
        return { rows: destRow ? [destRow] : [] };
      }
      // SET LOCAL ROLE / SET LOCAL app.tenant_id / BEGIN / COMMIT / ROLLBACK
      return { rows: [] };
    });
    return {
      query,
      connect: async () => ({ query, release: () => undefined }),
    };
  }

  it("flags a genuinely orphaned tenant", async () => {
    const sourcePool = fakePool(false, undefined);
    const destPool = fakePool(false, { created_at: AFTER_CUTOVER, updated_at: AFTER_CUTOVER });
    const result = await checkTenant(sourcePool as never, destPool as never, "t-1", CUTOVER_AT);
    expect(result).toEqual({ tenantId: "t-1", orphaned: true });
  });

  it("does not flag a tenant with an existing accounts.oidc_config row", async () => {
    const sourcePool = fakePool(true, undefined);
    const destPool = fakePool(true, { created_at: AFTER_CUTOVER, updated_at: AFTER_CUTOVER });
    const result = await checkTenant(sourcePool as never, destPool as never, "t-1", CUTOVER_AT);
    expect(result).toEqual({ tenantId: "t-1", orphaned: false });
  });

  it("treats a read failure as orphaned (fail loud, requires manual attention) rather than silently passing", async () => {
    const sourcePool = { connect: async () => { throw new Error("connection refused"); } };
    const destPool = fakePool(false, undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await checkTenant(sourcePool as never, destPool as never, "t-1", CUTOVER_AT);
    expect(result).toEqual({ tenantId: "t-1", orphaned: true });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

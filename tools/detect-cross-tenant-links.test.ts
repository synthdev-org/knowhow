// Unit tests for tools/detect-cross-tenant-links.ts (docs/rules/rule-testing.md rule 1 — new,
// branchy, safety-critical logic requires a unit test in the same change; this is
// docs/plans/plan-workstream-d.md Phase 2's own "Tests" > Unit list for the audit toolchain).
//
// Covers:
//   - `isLeakedLink`, the anti-join decision itself — a pure function, exercised directly with no
//     database at all (this file's own header comment, "The anti-join itself").
//   - `classifyAuditRunOutcome`'s four quadrants (dead-man's-switch outcome classification).
//   - The started/clean-run/per-tenant-failure heartbeat logging `main()` emits. `main()` is not
//     exported and constructs its own real `pg.Pool` internally (unlike this file's other exported
//     building blocks, e.g. `auditTenant`/`runAudit`, which already accept an injected pool/fn and
//     are trivially unit-testable on their own). To reach `main()`'s own log lines without a real
//     Postgres connection, `pg` and `@knowhow/tenancy` are faked at the module boundary
//     (`vi.doMock`, rule-testing rule 4 — these are exactly the two ports the "Access pattern /
//     credentials" and "Tenant enumeration" sections of this file's own header comment describe as
//     external dependencies) and the module is re-imported fresh with `process.argv[1]` set to
//     match its own `import.meta.url`, which is exactly the condition `isEntryPoint` (this file's
//     own guard) checks before auto-invoking `main()`. Since `main()`'s top-level invocation is
//     itself an `await` at module top level, `await import(...)` does not resolve until `main()`
//     has fully run (real ES module top-level-await semantics) — no `setTimeout`/sleep-based wait
//     is needed (rule-testing rule 6).
//   - `writeFindingsFile`'s permission guarantee (`0600` on both the findings file and its
//     checksum sibling).
//
// The real-DB proof that the anti-join SQL itself (not just `isLeakedLink`'s decision) flags a
// genuine cross-tenant leak under the real `cross_tenant_audit_reader` role lives in the sibling
// `detect-cross-tenant-links.integration.test.ts` (rule 7 — real Postgres only).

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  classifyAuditRunOutcome,
  isLeakedLink,
  writeFindingsFile,
  type AntiJoinCandidate,
  type FlaggedLink,
} from "./detect-cross-tenant-links.js";

describe("isLeakedLink", () => {
  it("planted leak: 'from' side is a non-null entity reference whose join found nothing", () => {
    const candidate: AntiJoinCandidate = {
      fromType: "entity",
      fromId: "11111111-1111-1111-1111-111111111111",
      fromEntityFound: false,
      toType: "entity",
      toId: "22222222-2222-2222-2222-222222222222",
      toEntityFound: true,
    };
    expect(isLeakedLink(candidate)).toBe(true);
  });

  it("planted leak: 'to' side is a non-null entity reference whose join found nothing", () => {
    const candidate: AntiJoinCandidate = {
      fromType: "entity",
      fromId: "11111111-1111-1111-1111-111111111111",
      fromEntityFound: true,
      toType: "entity",
      toId: "22222222-2222-2222-2222-222222222222",
      toEntityFound: false,
    };
    expect(isLeakedLink(candidate)).toBe(true);
  });

  it("planted leak: both sides missing their join still flags as leaked (not double-counted, just true)", () => {
    const candidate: AntiJoinCandidate = {
      fromType: "entity",
      fromId: "11111111-1111-1111-1111-111111111111",
      fromEntityFound: false,
      toType: "entity",
      toId: "22222222-2222-2222-2222-222222222222",
      toEntityFound: false,
    };
    expect(isLeakedLink(candidate)).toBe(true);
  });

  it("all-consistent fixture: every side's join found a row — zero false positives", () => {
    const candidates: AntiJoinCandidate[] = [
      {
        fromType: "entity",
        fromId: "11111111-1111-1111-1111-111111111111",
        fromEntityFound: true,
        toType: "entity",
        toId: "22222222-2222-2222-2222-222222222222",
        toEntityFound: true,
      },
      {
        fromType: "entity",
        fromId: "33333333-3333-3333-3333-333333333333",
        fromEntityFound: true,
        toType: "entity",
        toId: "44444444-4444-4444-4444-444444444444",
        toEntityFound: true,
      },
    ];
    for (const candidate of candidates) {
      expect(isLeakedLink(candidate)).toBe(false);
    }
  });

  it("all-consistent fixture: a non-'entity' type side whose id doesn't match anything is NOT a leak (links is polymorphic)", () => {
    const candidate: AntiJoinCandidate = {
      fromType: "chunk",
      fromId: "11111111-1111-1111-1111-111111111111",
      fromEntityFound: false,
      toType: "entity",
      toId: "22222222-2222-2222-2222-222222222222",
      toEntityFound: true,
    };
    expect(isLeakedLink(candidate)).toBe(false);
  });

  it("a null id on the 'entity' side is never flagged, regardless of the join result", () => {
    const candidate: AntiJoinCandidate = {
      fromType: "entity",
      fromId: null,
      fromEntityFound: false,
      toType: "entity",
      toId: "22222222-2222-2222-2222-222222222222",
      toEntityFound: true,
    };
    expect(isLeakedLink(candidate)).toBe(false);
  });
});

describe("classifyAuditRunOutcome", () => {
  it("quadrant: zero flags, zero failures -> 0 (clean)", () => {
    expect(classifyAuditRunOutcome(0, 0)).toBe(0);
  });

  it("quadrant: flags present, no failures -> 1 (real leaks, check itself healthy)", () => {
    expect(classifyAuditRunOutcome(3, 0)).toBe(1);
  });

  it("quadrant: no flags, failures present -> 2 (untrustworthy run)", () => {
    expect(classifyAuditRunOutcome(0, 2)).toBe(2);
  });

  it("quadrant: flags AND failures -> 2 (never reported as merely 'found leaks')", () => {
    expect(classifyAuditRunOutcome(3, 2)).toBe(2);
  });
});

describe("main()'s started/clean-run/per-tenant-failure heartbeat logging", () => {
  const originalArgv1 = process.argv[1];

  afterEach(() => {
    process.argv[1] = originalArgv1;
    vi.unstubAllEnvs();
    vi.doUnmock("pg");
    vi.doUnmock("@knowhow/tenancy");
  });

  /** Points argv[1] at this module's own path so `isEntryPoint` (detect-cross-tenant-links.ts's
   *  own guard) is true for the next dynamic import, exactly as it would be for a real `tsx
   *  tools/detect-cross-tenant-links.ts` invocation. */
  function stubEntryPointArgv(): void {
    const target = new URL("./detect-cross-tenant-links.ts", import.meta.url);
    process.argv[1] = target.pathname;
  }

  function stubRequiredEnv(): void {
    vi.stubEnv("CROSS_TENANT_AUDIT_PG_DATABASE", "test_db");
    vi.stubEnv("CROSS_TENANT_AUDIT_PG_USER", "test_user");
    vi.stubEnv("CROSS_TENANT_FINDINGS_DIR", "/tmp");
  }

  it("clean run: logs cross_tenant_leak_check_started then cross_tenant_leak_check_clean, exitCode 0", async () => {
    vi.resetModules();
    vi.doMock("pg", () => {
      class Pool {
        query = vi.fn(async () => ({ rows: [] }));
        connect = vi.fn(async () => ({ query: vi.fn(async () => ({ rows: [] })), release: vi.fn() }));
        end = vi.fn(async () => undefined);
      }
      return { Pool };
    });
    vi.doMock("@knowhow/tenancy", () => {
      class PgTenantLister {
        async listCreatedBefore() {
          return [];
        }
      }
      return { PgTenantLister };
    });

    stubEntryPointArgv();
    stubRequiredEnv();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await import("./detect-cross-tenant-links.js");
      const events = logSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      expect(events.map((e) => e.event)).toEqual(
        expect.arrayContaining(["cross_tenant_leak_check_started", "cross_tenant_leak_check_clean"]),
      );
      const startedIndex = events.findIndex((e) => e.event === "cross_tenant_leak_check_started");
      const cleanIndex = events.findIndex((e) => e.event === "cross_tenant_leak_check_clean");
      expect(startedIndex).toBeGreaterThanOrEqual(0);
      expect(cleanIndex).toBeGreaterThan(startedIndex);
      expect(events.find((e) => e.event === "cross_tenant_leak_check_clean")).toMatchObject({ tenantCount: 0 });
      expect(process.exitCode).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("per-tenant read failure: logs cross_tenant_leak_check_tenant_failed and sets exitCode 2 (untrustworthy run)", async () => {
    vi.resetModules();
    vi.doMock("pg", () => {
      class Pool {
        query = vi.fn(async () => ({ rows: [] }));
        connect = vi.fn(async () => {
          throw new Error("connection refused");
        });
        end = vi.fn(async () => undefined);
      }
      return { Pool };
    });
    vi.doMock("@knowhow/tenancy", () => {
      class PgTenantLister {
        async listCreatedBefore() {
          return [{ id: "tenant-a", createdAt: new Date("2026-01-01T00:00:00.000Z") }];
        }
      }
      return { PgTenantLister };
    });

    stubEntryPointArgv();
    stubRequiredEnv();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await import("./detect-cross-tenant-links.js");
      const startedEvents = logSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      expect(startedEvents.map((e) => e.event)).toContain("cross_tenant_leak_check_started");
      // The clean-run event must NOT fire on a failed run.
      expect(startedEvents.map((e) => e.event)).not.toContain("cross_tenant_leak_check_clean");

      const errEvents = errSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      const failed = errEvents.find((e) => e.event === "cross_tenant_leak_check_tenant_failed");
      expect(failed).toMatchObject({ tenantId: "tenant-a", error: "connection refused" });

      // outcome 2 -> never reported as merely "found leaks", and the healthcheck ping must NOT
      // fire (main() only pings on outcome 0 or 1 — see this file's own header comment).
      expect(process.exitCode).toBe(2);
      expect(errEvents.map((e) => e.event)).not.toContain("cross_tenant_audit_healthcheck_ping_failed");
      expect(logSpy.mock.calls.map(([line]) => JSON.parse(line as string).event)).not.toContain(
        "cross_tenant_audit_healthcheck_not_configured",
      );
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe("writeFindingsFile", () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the findings file and its .sha256 sibling with permission 0600", () => {
    dir = mkdtempSync(path.join(tmpdir(), "cross-tenant-findings-"));
    const findings: FlaggedLink[] = [
      {
        tenantId: "tenant-a",
        id: "11111111-1111-1111-1111-111111111111",
        fromType: "entity",
        fromId: "22222222-2222-2222-2222-222222222222",
        toType: "entity",
        toId: "33333333-3333-3333-3333-333333333333",
        rel: "calls",
        weight: 1,
        metadata: {},
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const result = writeFindingsFile(dir, findings, () => new Date("2026-01-01T00:00:00.000Z"));

    const findingsMode = statSync(result.filePath).mode & 0o777;
    const checksumMode = statSync(result.checksumFilePath).mode & 0o777;
    expect(findingsMode).toBe(0o600);
    expect(checksumMode).toBe(0o600);
  });
});

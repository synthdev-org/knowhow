// Unit tests for tools/delete-cross-tenant-links.ts (docs/plans/plan-workstream-d.md Phase 2,
// "Cross-tenant-leakage audit toolchain" — companion remediation script to
// tools/detect-cross-tenant-links.ts). Follows rule-testing.md rule 4 (fakes/mocks only at
// ports): the real-DB wrapper (`deleteFlaggedLinksForTenant`) is exercised here against a faked
// `Pool`/`PoolClient` (same `fakePool` shape `tools/rollback-orphan-tenant-check.test.ts` already
// established for `withRoleScopedTenantTransaction`'s own `pool.connect()`/`query()` seam), never
// a real Postgres connection. The CLI's own dry-run/--confirm gating (`main()`, not exported —
// the branch lives inline in the CLI entry point rather than a separately exported "run" function,
// unlike `migrate-oidc-to-tier1-sso.ts`'s `runMigration`) is proven with a REAL subprocess
// (`tsx` running the actual checked-in file), not a mock — this is still a unit-level test in
// rule-testing.md's own sense (rule 7: "If nothing real is involved, it's a unit test, not
// integration") because the dry-run path never touches Postgres/network at all, verified directly
// below (no POSTGRES_*/CROSS_TENANT_DELETE_PG_* env vars are set for any of these subprocess
// calls, and the assertions confirm no connection was ever attempted).
//
// NOT COVERED HERE, on purpose — "the deletion script's own backup-file permission test": this
// script's actual, checked-in implementation backs up exclusively via a Postgres `INSERT INTO
// cross_tenant_link_backup` (see `INSERT_BACKUP_SQL`/`backupAndDeleteTenantLinks` below in the
// source file) — there is no backup FILE anywhere in this script (confirmed by reading the whole
// file: no `writeFileSync`/`chmodSync`/`fs` import at all). The plan text's own "flat, owner-only
// 0600 JSON file... is the fallback only when the table path isn't taken" names the table path as
// the PREFERRED option, and the checked-in migration (`0018_create_cross_tenant_link_backup.sql`)
// confirms the table path was the one actually taken — so the file-fallback code this bullet
// describes was never built, and a literal "backup-file permission" test would have nothing real
// to assert against. The nearest faithful equivalent this file DOES cover: "--confirm deletes
// exactly the flagged rows" below proves the backup write goes to the real table (one INSERT per
// flagged row, before the DELETE), which is this script's actual backup mechanism.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { computeFindingsChecksum, type FlaggedLink } from "./detect-cross-tenant-links.js";
import {
  ChecksumMismatchError,
  CROSS_TENANT_DELETE_ROLE,
  deleteFlaggedLinksForTenant,
  groupFindingsByTenant,
  parseArgs,
  parseFindingsFileContent,
  runDeletion,
  verifyFindingsChecksum,
  type TenantDeletionResult,
} from "./delete-cross-tenant-links.js";

function flaggedLink(overrides: Partial<FlaggedLink> = {}): FlaggedLink {
  return {
    tenantId: "tenant-1",
    id: randomUUID(),
    fromType: "entity",
    fromId: randomUUID(),
    toType: "entity",
    toId: randomUUID(),
    rel: "calls",
    weight: 1,
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("parseArgs", () => {
  it("parses --input plus --confirm, in either order", () => {
    expect(parseArgs(["--input", "/tmp/findings.json"])).toEqual({ inputPath: "/tmp/findings.json", confirm: false });
    expect(parseArgs(["--input", "/tmp/findings.json", "--confirm"])).toEqual({
      inputPath: "/tmp/findings.json",
      confirm: true,
    });
    expect(parseArgs(["--confirm", "--input", "/tmp/findings.json"])).toEqual({
      inputPath: "/tmp/findings.json",
      confirm: true,
    });
  });

  it("throws when --input is missing", () => {
    expect(() => parseArgs([])).toThrow(/--input <path> is required/);
    expect(() => parseArgs(["--confirm"])).toThrow(/--input <path> is required/);
  });

  it("throws when --input has no path argument", () => {
    expect(() => parseArgs(["--input"])).toThrow(/--input requires a path argument/);
  });

  it("throws on an unrecognized argument", () => {
    expect(() => parseArgs(["--input", "/tmp/x.json", "--bogus"])).toThrow(/Unrecognized argument: --bogus/);
  });
});

describe("verifyFindingsChecksum — pure, no I/O (per this file's own doc comment: constructs both strings directly)", () => {
  it("does not throw when the content matches its checksum file", () => {
    const content = JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [] });
    const checksum = computeFindingsChecksum(content);
    expect(() => verifyFindingsChecksum(content, `${checksum}\n`)).not.toThrow();
  });

  it("REJECTS a tampered file — content changed after the checksum file was written, before any mutation", () => {
    const originalContent = JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [flaggedLink()] });
    const checksum = computeFindingsChecksum(originalContent);
    const tamperedContent = originalContent.replace("2026-01-01", "2026-01-02");

    expect(() => verifyFindingsChecksum(tamperedContent, `${checksum}\n`)).toThrow(ChecksumMismatchError);
    expect(() => verifyFindingsChecksum(tamperedContent, `${checksum}\n`)).toThrow(/checksum mismatch/);
  });

  it("REJECTS a stale checksum file — content is valid JSON but was generated by a different (older) run", () => {
    const content = JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [] });
    const staleChecksum = computeFindingsChecksum("some completely different, older findings file content");

    expect(() => verifyFindingsChecksum(content, `${staleChecksum}\n`)).toThrow(ChecksumMismatchError);
  });
});

describe("parseFindingsFileContent", () => {
  it("parses a valid { generatedAt, findings: [...] } shape", () => {
    const link = flaggedLink();
    const content = JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [link] });
    expect(parseFindingsFileContent(content)).toEqual({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [link] });
  });

  it("throws on invalid JSON", () => {
    expect(() => parseFindingsFileContent("{not json")).toThrow(/not valid JSON/);
  });

  it("throws when `findings` is missing or not an array", () => {
    expect(() => parseFindingsFileContent(JSON.stringify({ generatedAt: "x" }))).toThrow(/expected findings-file shape/);
    expect(() => parseFindingsFileContent(JSON.stringify({ generatedAt: "x", findings: "not-an-array" }))).toThrow(
      /expected findings-file shape/,
    );
    expect(() => parseFindingsFileContent(JSON.stringify(null))).toThrow(/expected findings-file shape/);
  });
});

describe("groupFindingsByTenant", () => {
  it("groups flagged links by tenantId, preserving each tenant's own order", () => {
    const a1 = flaggedLink({ tenantId: "tenant-a", id: "a1" });
    const a2 = flaggedLink({ tenantId: "tenant-a", id: "a2" });
    const b1 = flaggedLink({ tenantId: "tenant-b", id: "b1" });

    const grouped = groupFindingsByTenant([a1, b1, a2]);

    expect(grouped.size).toBe(2);
    expect(grouped.get("tenant-a")).toEqual([a1, a2]);
    expect(grouped.get("tenant-b")).toEqual([b1]);
  });

  it("returns an empty map for zero findings", () => {
    expect(groupFindingsByTenant([]).size).toBe(0);
  });
});

describe("runDeletion — orchestration loop (deleteOne injected, no real Postgres — rule-testing rule 4)", () => {
  it("--confirm shape: calls deleteOne exactly once per tenant, with exactly that tenant's flagged links, and returns every result", async () => {
    const linkA = flaggedLink({ tenantId: "tenant-a", id: "a1" });
    const linkB1 = flaggedLink({ tenantId: "tenant-b", id: "b1" });
    const linkB2 = flaggedLink({ tenantId: "tenant-b", id: "b2" });
    const findingsByTenant = groupFindingsByTenant([linkA, linkB1, linkB2]);

    const deleteOne = vi.fn(
      async (tenantId: string, flaggedLinks: readonly FlaggedLink[]): Promise<TenantDeletionResult> => ({
        tenantId,
        ok: true,
        deletedCount: flaggedLinks.length,
      }),
    );

    const results = await runDeletion(findingsByTenant, deleteOne);

    expect(deleteOne).toHaveBeenCalledTimes(2);
    expect(deleteOne).toHaveBeenNthCalledWith(1, "tenant-a", [linkA]);
    expect(deleteOne).toHaveBeenNthCalledWith(2, "tenant-b", [linkB1, linkB2]);
    expect(results).toEqual([
      { tenantId: "tenant-a", ok: true, deletedCount: 1 },
      { tenantId: "tenant-b", ok: true, deletedCount: 2 },
    ]);
  });

  it("one tenant's failure does not block another tenant's deletion (failure isolation, same posture as detect-cross-tenant-links.ts's own auditTenant/runAudit)", async () => {
    const linkA = flaggedLink({ tenantId: "tenant-a", id: "a1" });
    const linkB = flaggedLink({ tenantId: "tenant-b", id: "b1" });
    const findingsByTenant = groupFindingsByTenant([linkA, linkB]);

    const deleteOne = vi.fn(async (tenantId: string): Promise<TenantDeletionResult> => {
      if (tenantId === "tenant-a") return { tenantId, ok: false, error: "backup write failed" };
      return { tenantId, ok: true, deletedCount: 1 };
    });

    const results = await runDeletion(findingsByTenant, deleteOne);

    expect(deleteOne).toHaveBeenCalledTimes(2); // tenant-b's call still happened
    expect(results).toEqual([
      { tenantId: "tenant-a", ok: false, error: "backup write failed" },
      { tenantId: "tenant-b", ok: true, deletedCount: 1 },
    ]);
  });

  it("zero tenants -> zero calls, empty result array", async () => {
    const deleteOne = vi.fn();
    const results = await runDeletion(new Map(), deleteOne);
    expect(deleteOne).not.toHaveBeenCalled();
    expect(results).toEqual([]);
  });
});

describe("deleteFlaggedLinksForTenant — real-DB wrapper against a faked Pool/PoolClient (rule-testing rule 4: a port, not a real Postgres)", () => {
  interface RecordedQuery {
    sql: string;
    params: unknown[] | undefined;
  }

  /** Mirrors tools/rollback-orphan-tenant-check.test.ts's own `fakePool` shape exactly — a fake
   *  `connect()` returning a fake `PoolClient` whose `query()` is recorded and pattern-matched by
   *  SQL substring, same convention. `insertShouldFail` lets a test make the (single, batched —
   *  code-review fix 2026-09-28) backup INSERT fail, to prove the precondition-not-best-effort
   *  behavior this file's own header comment describes. */
  /** `deleteRowCount`, when provided, overrides what the fake `DELETE` reports via `rowCount` —
   *  lets a test simulate the DB actually deleting fewer rows than were requested (e.g. a row
   *  already removed by another process since the findings file was generated). Defaults to the
   *  requested id count, matching real Postgres behavior for an ordinary `DELETE ... WHERE id =
   *  ANY($1)` when every id still exists. */
  function fakePool(options: { insertShouldFail?: boolean; deleteRowCount?: number } = {}): {
    connect: () => Promise<{
      query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
      release: () => void;
    }>;
    queries: RecordedQuery[];
  } {
    const queries: RecordedQuery[] = [];

    const query = async (sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> => {
      queries.push({ sql, params });

      if (sql.includes("INSERT INTO cross_tenant_link_backup")) {
        if (options.insertShouldFail) {
          throw new Error("simulated backup write failure");
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("DELETE FROM links")) {
        const requestedIds = (params?.[0] as unknown[] | undefined) ?? [];
        return { rows: [], rowCount: options.deleteRowCount ?? requestedIds.length };
      }
      // BEGIN / SET LOCAL ROLE / SET LOCAL app.tenant_id / COMMIT / ROLLBACK.
      return { rows: [], rowCount: 0 };
    };

    return {
      connect: async () => ({ query, release: () => undefined }),
      queries,
    };
  }

  it("--confirm deletes exactly the flagged rows: one batched backup INSERT covering every flagged link (full row content, before the DELETE), then exactly one DELETE with exactly those ids", async () => {
    const link1 = flaggedLink({ id: "link-1", tenantId: "tenant-1" });
    const link2 = flaggedLink({ id: "link-2", tenantId: "tenant-1" });
    const pool = fakePool();

    const result = await deleteFlaggedLinksForTenant(pool as never, "tenant-1", [link1, link2]);

    expect(result).toEqual({ tenantId: "tenant-1", ok: true, deletedCount: 2 });

    // One combined INSERT statement covering both links (code-review fix 2026-09-28: batched,
    // not one round trip per link) — each row_data still its own individually-bound parameter.
    const insertCalls = pool.queries.filter((q) => q.sql.includes("INSERT INTO cross_tenant_link_backup"));
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]!.params).toEqual(["tenant-1", JSON.stringify(link1), JSON.stringify(link2)]);

    const deleteCalls = pool.queries.filter((q) => q.sql.includes("DELETE FROM links"));
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.params).toEqual([["link-1", "link-2"]]);

    // Ordering: every backup INSERT happens strictly before the DELETE (this file's own header
    // comment — "backup write is a precondition for the delete, not a best-effort side effect").
    const insertIndices = pool.queries.map((q, i) => (q.sql.includes("INSERT INTO cross_tenant_link_backup") ? i : -1)).filter((i) => i >= 0);
    const deleteIndex = pool.queries.findIndex((q) => q.sql.includes("DELETE FROM links"));
    expect(Math.max(...insertIndices)).toBeLessThan(deleteIndex);

    // The role/tenant scoping this script's own header comment names.
    expect(pool.queries.some((q) => q.sql.includes(`SET LOCAL ROLE ${CROSS_TENANT_DELETE_ROLE}`))).toBe(true);
  });

  it("CODE-REVIEW FIX (2026-09-28): deletedCount reflects the DB's own rowCount, not the requested id count — a row already removed since the findings file was generated must not be silently over-reported as deleted", async () => {
    const link1 = flaggedLink({ id: "link-1", tenantId: "tenant-1" });
    const link2 = flaggedLink({ id: "link-2", tenantId: "tenant-1" });
    // Simulate one of the two flagged ids no longer existing in `links` by the time DELETE runs.
    const pool = fakePool({ deleteRowCount: 1 });

    const result = await deleteFlaggedLinksForTenant(pool as never, "tenant-1", [link1, link2]);

    expect(result).toEqual({ tenantId: "tenant-1", ok: true, deletedCount: 1 });
  });

  it("a failed backup-write dependency blocks the delete entirely and logs cross_tenant_link_backup_write_failed", async () => {
    const link1 = flaggedLink({ id: "link-1", tenantId: "tenant-1" });
    const link2 = flaggedLink({ id: "link-2", tenantId: "tenant-1" });
    // The single, batched backup INSERT (code-review fix 2026-09-28) fails as a whole — proves
    // zero DELETE happens.
    const pool = fakePool({ insertShouldFail: true });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await deleteFlaggedLinksForTenant(pool as never, "tenant-1", [link1, link2]);

      expect(result).toEqual({ tenantId: "tenant-1", ok: false, error: "simulated backup write failure" });

      // Zero mutation calls against `links` once the backup write has failed for this tenant.
      const deleteCalls = pool.queries.filter((q) => q.sql.includes("DELETE FROM links"));
      expect(deleteCalls).toHaveLength(0);

      // Exactly one (batched) backup INSERT is attempted — this file's own header comment: "No
      // DELETE for this tenant is ever issued once the backup write has failed".
      const insertCalls = pool.queries.filter((q) => q.sql.includes("INSERT INTO cross_tenant_link_backup"));
      expect(insertCalls).toHaveLength(1);

      // The transaction rolled back, never committed.
      expect(pool.queries.some((q) => q.sql === "ROLLBACK")).toBe(true);
      expect(pool.queries.some((q) => q.sql === "COMMIT")).toBe(false);

      const events = errorSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      const failureEvent = events.find((e) => e.event === "cross_tenant_link_backup_write_failed");
      expect(failureEvent).toMatchObject({
        level: "error",
        tenantId: "tenant-1",
        linkIds: ["link-1", "link-2"],
        error: "simulated backup write failure",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("a connection failure (pool.connect() itself rejects) resolves ok: false rather than throwing", async () => {
    const pool = { connect: async () => { throw new Error("connection refused"); } };
    const result = await deleteFlaggedLinksForTenant(pool as never, "tenant-1", [flaggedLink()]);
    expect(result).toEqual({ tenantId: "tenant-1", ok: false, error: "connection refused" });
  });
});

describe("CLI dry-run/--confirm gating (real subprocess: tsx running the actual checked-in tools/delete-cross-tenant-links.ts — no Postgres/network involved on the dry-run path, proven directly below)", () => {
  // A real subprocess is used here (not a mock) specifically because the dry-run/--confirm
  // branch lives inline in this script's own `main()`, which is not exported (unlike e.g.
  // migrate-oidc-to-tier1-sso.ts's `runMigration`) — see this file's own header comment. Still a
  // unit-level test per rule-testing.md rule 7 ("if nothing real is involved, it's a unit test"):
  // no POSTGRES_*/CROSS_TENANT_DELETE_PG_* env var is set for ANY invocation below, and the
  // assertions themselves are what prove no real dependency was ever touched.
  const SCRIPT_PATH = new URL("./delete-cross-tenant-links.ts", import.meta.url).pathname;
  const TSX_BIN = new URL("../node_modules/.bin/tsx", import.meta.url).pathname;

  function writeFindingsFixture(dir: string, findings: FlaggedLink[]): string {
    const content = JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings }, null, 2);
    const filePath = join(dir, "findings.json");
    writeFileSync(filePath, content);
    writeFileSync(`${filePath}.sha256`, `${computeFindingsChecksum(content)}\n`);
    return filePath;
  }

  function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
    try {
      const stdout = execFileSync(TSX_BIN, [SCRIPT_PATH, ...args], {
        encoding: "utf-8",
        // Deliberately NOT inheriting any CROSS_TENANT_DELETE_PG_*/POSTGRES_* the host
        // environment might have set — this suite's whole point is proving the dry-run path
        // needs none of them.
        env: { PATH: process.env.PATH ?? "" },
        timeout: 15_000,
      });
      return { stdout, stderr: "", status: 0 };
    } catch (error) {
      const execError = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number | null };
      return {
        stdout: String(execError.stdout ?? ""),
        stderr: String(execError.stderr ?? ""),
        status: execError.status ?? 1,
      };
    }
  }

  it("dry run (no --confirm): exits 0, logs the plan, and NEVER logs the --confirm-only started/complete events — zero mutation calls, no Postgres connection ever opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "delete-cross-tenant-links-test-"));
    try {
      const link = flaggedLink({ tenantId: "tenant-dry-run", id: "dry-run-link" });
      const inputPath = writeFindingsFixture(dir, [link]);

      const { stdout, status } = runCli(["--input", inputPath]);

      expect(status).toBe(0);
      expect(stdout).toMatch(/cross_tenant_delete_dry_run_plan/);
      expect(stdout).toMatch(/cross_tenant_delete_dry_run_complete/);
      // These only ever appear on the real, --confirm-gated Postgres path (main()'s own
      // "cross_tenant_delete_started"/"..._complete" events after `new Pool(...)`) — their
      // absence here is direct evidence no mutation path was ever entered.
      expect(stdout).not.toMatch(/cross_tenant_delete_started/);
      expect(stdout).not.toMatch(/cross_tenant_delete_complete/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dry run with zero findings: exits 0 and logs cross_tenant_delete_no_findings, no plan/complete events", () => {
    const dir = mkdtempSync(join(tmpdir(), "delete-cross-tenant-links-test-"));
    try {
      const inputPath = writeFindingsFixture(dir, []);
      const { stdout, status } = runCli(["--input", inputPath]);

      expect(status).toBe(0);
      expect(stdout).toMatch(/cross_tenant_delete_no_findings/);
      expect(stdout).not.toMatch(/cross_tenant_delete_dry_run_plan/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--confirm with a checksum mismatch is rejected before ever attempting a Postgres connection (no CROSS_TENANT_DELETE_PG_* env vars set, yet the failure is the checksum error, never a connection error)", () => {
    const dir = mkdtempSync(join(tmpdir(), "delete-cross-tenant-links-test-"));
    try {
      const inputPath = writeFindingsFixture(dir, [flaggedLink()]);
      // Tamper with the content AFTER the checksum sidecar was written.
      writeFileSync(inputPath, `${JSON.stringify({ generatedAt: "2026-01-01T00:00:00.000Z", findings: [] })}\n`);

      const { stderr, status } = runCli(["--input", inputPath, "--confirm"]);

      expect(status).toBe(1);
      expect(stderr).toMatch(/checksum mismatch/);
      // No env-var/connection error — proves loadFindingsFile's checksum check runs, and blocks
      // execution, BEFORE loadConnectionConfigFromEnv()/`new Pool()` are ever reached.
      expect(stderr).not.toMatch(/CROSS_TENANT_DELETE_PG_DATABASE/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("missing --input prints usage and exits 1 without reading any file", () => {
    const { stderr, status } = runCli([]);
    expect(status).toBe(1);
    expect(stderr).toMatch(/--input <path> is required/);
    expect(stderr).toMatch(/Usage: tsx tools\/delete-cross-tenant-links\.ts/);
  });
});

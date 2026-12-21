// Unit test for PgTenantProvisioner (rule-testing rule 4 — faked PgClient at
// the port boundary, never a real Postgres connection; mirrors
// pg-tenant-resolver.test.ts's own fake-client convention). A fake client
// can't exercise Postgres's real ON CONFLICT resolution — that behavior
// (existing row's name/status untouched, exactly-one-creator under
// concurrency) is covered by pg-tenant-provisioner.integration.test.ts. This
// suite pins the SQL shapes and the adapter's created-flag mapping.

import { describe, expect, it } from "vitest";

import { PgTenantProvisioner } from "./pg-tenant-provisioner.js";
import type { PgClient } from "./pg-client.js";

/** Returns each result set in sequence, one per query() call. */
function fakeClient(
  resultSets: unknown[][],
): PgClient & { calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: (resultSets[calls.length - 1] ?? []) as never[] };
    },
  };
}

const ROW = { id: "t-1", key: "acme", name: "Acme Corp", status: "active" };

describe("PgTenantProvisioner.provision", () => {
  it("reports created: true with the RETURNING row when the insert lands", async () => {
    const client = fakeClient([[ROW]]);
    const provisioner = new PgTenantProvisioner(client);

    await expect(provisioner.provision({ key: "acme", name: "Acme Corp" })).resolves.toEqual({
      tenant: { id: "t-1", key: "acme", name: "Acme Corp", status: "active" },
      created: true,
    });

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.params).toEqual(["acme", "Acme Corp"]);
    // The security-load-bearing shape: DO NOTHING (a returned row proves THIS
    // call inserted it), never the DO UPDATE self-assign trick that returns a
    // row on conflict too and makes creation unobservable.
    expect(client.calls[0]?.sql).toContain("ON CONFLICT (key) DO NOTHING");
    expect(client.calls[0]?.sql).not.toContain("DO UPDATE");
  });

  it("reports created: false with the established row fetched by key when the insert conflicts", async () => {
    const client = fakeClient([[], [{ ...ROW, name: "Original Name" }]]);
    const provisioner = new PgTenantProvisioner(client);

    await expect(provisioner.provision({ key: "acme", name: "Acme Corp (retry)" })).resolves.toEqual({
      tenant: { id: "t-1", key: "acme", name: "Original Name", status: "active" },
      created: false,
    });

    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]?.sql).toContain("SELECT");
    expect(client.calls[1]?.sql).toContain("FROM tenancy.tenant");
    expect(client.calls[1]?.params).toEqual(["acme"]);
  });

  it("retries the full insert-then-select sequence when the first attempt hits the aborted-concurrent-insert race, then succeeds", async () => {
    // Attempt 1: INSERT misses (conflict), SELECT misses (concurrent winner
    // aborted). Attempt 2: INSERT misses again, but SELECT now finds the
    // established row from a fresh concurrent insert.
    const client = fakeClient([[], [], [], [{ ...ROW, name: "Original Name" }]]);
    const provisioner = new PgTenantProvisioner(client);

    await expect(provisioner.provision({ key: "acme", name: "Acme Corp (retry)" })).resolves.toEqual({
      tenant: { id: "t-1", key: "acme", name: "Original Name", status: "active" },
      created: false,
    });

    expect(client.calls).toHaveLength(4);
  });

  it("throws only after exhausting retries when every attempt finds neither an inserted nor an existing row", async () => {
    const client = fakeClient([[], [], [], [], [], []]);
    const provisioner = new PgTenantProvisioner(client);

    await expect(provisioner.provision({ key: "acme", name: "Acme Corp" })).rejects.toThrow(
      /neither an inserted nor an existing row/,
    );
    // 3 attempts × (INSERT + SELECT) = 6 queries — proves it actually
    // retried rather than throwing on the first miss.
    expect(client.calls).toHaveLength(6);
  });
});

/** A pool whose one connection records every statement and answers from `resultSets` in order. */
function fakePool(resultSets: unknown[][]) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let released = 0;
  const conn = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: (resultSets[calls.length - 1] ?? []) as never[] };
    },
    release: () => {
      released += 1;
    },
  };
  return { calls, released: () => released, connect: async () => conn };
}

describe("PgTenantProvisioner.provisionSoleTenant", () => {
  // Results are positional: BEGIN, LOCK, SELECT, [INSERT], COMMIT.
  it("creates the tenant from the input when none exists, under the lock, in one transaction", async () => {
    const pool = fakePool([[], [], [], [ROW], []]);
    const provisioner = new PgTenantProvisioner(fakeClient([]), pool);

    await expect(provisioner.provisionSoleTenant({ key: "acme", name: "Acme Corp" })).resolves.toEqual({
      id: "t-1",
      key: "acme",
      name: "Acme Corp",
      status: "active",
    });

    expect(pool.calls.map((c) => c.sql.split(" ")[0])).toEqual(["BEGIN", "SELECT", "SELECT", "INSERT", "COMMIT"]);
    expect(pool.calls[1]?.sql).toContain("pg_advisory_xact_lock");
    expect(pool.calls[3]?.params).toEqual(["acme", "Acme Corp"]);
    expect(pool.released()).toBe(1);
  });

  it("returns the one existing tenant and ignores the submitted key and name", async () => {
    const pool = fakePool([[], [], [{ ...ROW, key: "old", name: "Old Name" }], []]);
    const provisioner = new PgTenantProvisioner(fakeClient([]), pool);

    await expect(provisioner.provisionSoleTenant({ key: "new", name: "New Name" })).resolves.toMatchObject({
      key: "old",
      name: "Old Name",
    });
    expect(pool.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
  });

  it("returns null when several tenants exist", async () => {
    const pool = fakePool([[], [], [ROW, { ...ROW, id: "t-2", key: "b" }], []]);
    const provisioner = new PgTenantProvisioner(fakeClient([]), pool);

    await expect(provisioner.provisionSoleTenant({ key: "x", name: "X" })).resolves.toBeNull();
    expect(pool.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
  });

  it("rolls back and releases the connection when a statement fails", async () => {
    const calls: string[] = [];
    let released = 0;
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          calls.push(sql);
          if (sql.startsWith("SELECT id")) throw new Error("boom");
          return { rows: [] as never[] };
        },
        release: () => {
          released += 1;
        },
      }),
    };
    const provisioner = new PgTenantProvisioner(fakeClient([]), pool);

    await expect(provisioner.provisionSoleTenant({ key: "x", name: "X" })).rejects.toThrow("boom");
    expect(calls.at(-1)).toBe("ROLLBACK");
    expect(released).toBe(1);
  });

  it("refuses to run without a connectable pool", async () => {
    const provisioner = new PgTenantProvisioner(fakeClient([]));
    await expect(provisioner.provisionSoleTenant({ key: "x", name: "X" })).rejects.toThrow(/connectable pool/);
  });
});

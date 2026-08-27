// Unit tests for resolveWithRole (rule-testing rule 1 — new logic requires
// a unit test in the same change). Exercises the SAVEPOINT-guarded fallback
// directly (code-review finding: a failed SET LOCAL ROLE with no savepoint
// aborts the whole transaction, so the following SELECT would throw 25P02
// instead of falling back) against a faked PgPool/PgPoolClient — the port
// boundary (rule-testing rule 4). Also exercises the round-trip count itself
// (code-review finding: BEGIN/SAVEPOINT/SET LOCAL ROLE are combined into one
// query() call/round trip, not three) via `client.calls.length`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveWithRole } from "./resolve-with-role.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

function fakeClient(rows: unknown[]): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    calls,
    released: false,
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as never[] };
    },
    release: () => {
      client.released = true;
    },
  };
  return client;
}

function fakePool(client: PgPoolClient): PgPool {
  return { connect: async () => client };
}

describe("resolveWithRole", () => {
  it("combines BEGIN/SAVEPOINT/SET LOCAL ROLE into a single round trip, then SELECT, then COMMIT — 3 round trips total, not 5 (code-review finding)", async () => {
    const client = fakeClient([{ value: 1 }]);

    const rows = await resolveWithRole(fakePool(client), "SELECT * FROM identity.resolve_x($1)", ["a"]);

    expect(rows).toEqual([{ value: 1 }]);
    expect(client.calls).toHaveLength(3);
    const [roleSwitchCall, selectCall, commitCall] = client.calls;
    expect(roleSwitchCall?.sql).toContain("BEGIN");
    expect(roleSwitchCall?.sql).toContain("SAVEPOINT resolve_with_role_switch");
    expect(roleSwitchCall?.sql).toContain("SET LOCAL ROLE identity_resolution");
    expect(selectCall?.sql.trim().startsWith("SELECT")).toBe(true);
    expect(commitCall?.sql.trim()).toBe("COMMIT");
    expect(client.released).toBe(true);
  });

  it("falls back to the connection's ordinary role via ROLLBACK TO SAVEPOINT — not an aborted transaction — when identity_resolution hasn't been provisioned (SQLSTATE 22023, verified against real Postgres — NOT 42704, code-review finding)", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("SET LOCAL ROLE")) {
        const err = new Error('role "identity_resolution" does not exist') as Error & { code: string };
        err.code = "22023";
        throw err;
      }
      if (sql.trim().startsWith("SELECT")) {
        return { rows: [{ value: 1 }] as never[] };
      }
      return { rows: [] as never[] };
    };

    const rows = await resolveWithRole(fakePool(client), "SELECT * FROM identity.resolve_x($1)", ["a"]);

    expect(rows).toEqual([{ value: 1 }]);
    // Crucially: ROLLBACK TO SAVEPOINT runs (undoing only the failed SET
    // LOCAL ROLE), and the transaction stays open for the SELECT/COMMIT that
    // follow — never a 25P02 "current transaction is aborted" failure. 4
    // round trips total (combined BEGIN+SAVEPOINT+SET LOCAL ROLE, then
    // ROLLBACK TO SAVEPOINT, SELECT, COMMIT), not 6.
    expect(client.calls).toHaveLength(4);
    expect(client.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN;", "ROLLBACK", "SELECT", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("rethrows (never falls back) when SET LOCAL ROLE fails for a reason other than the role being unprovisioned", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string, params?: unknown[]) => {
      client.calls.push({ sql, params });
      if (sql.includes("SET LOCAL ROLE")) {
        const err = new Error("permission denied to set role") as Error & { code: string };
        err.code = "42501";
        throw err;
      }
      return { rows: [] as never[] };
    };

    await expect(resolveWithRole(fakePool(client), "SELECT * FROM identity.resolve_x($1)", ["a"])).rejects.toThrow(
      "permission denied to set role",
    );
    expect(client.released).toBe(true);
  });

  it("releases the connection even when the query throws", async () => {
    const client = fakeClient([]);
    client.query = async (sql: string) => {
      if (sql.trim().startsWith("SELECT")) {
        throw new Error("connection lost");
      }
      return { rows: [] as never[] };
    };

    await expect(resolveWithRole(fakePool(client), "SELECT * FROM identity.resolve_x($1)", ["a"])).rejects.toThrow(
      "connection lost",
    );
    expect(client.released).toBe(true);
  });

  describe("memoized-false fast path (code-review finding: never re-checked, then TTL-bounded)", () => {
    // fakePool returns a NEW client per resolveWithRole call in these tests
    // (mirroring a real pg Pool's own connect()-per-call contract) so each
    // call's own `calls` array only ever reflects that one call's queries.
    function fakePoolCyclingClients(clients: PgPoolClient[]): PgPool {
      let index = 0;
      return {
        connect: async () => {
          const client = clients[index];
          index += 1;
          if (!client) {
            throw new Error("fakePoolCyclingClients: ran out of clients");
          }
          return client;
        },
      };
    }

    function unprovisionedClient(): PgPoolClient & { calls: Array<{ sql: string; params?: unknown[] }>; released: boolean } {
      const calls: Array<{ sql: string; params?: unknown[] }> = [];
      const client = {
        calls,
        released: false,
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          if (sql.includes("SET LOCAL ROLE")) {
            const err = new Error('role "identity_resolution" does not exist') as Error & { code: string };
            err.code = "22023";
            throw err;
          }
          return { rows: [{ value: 1 }] as never[] };
        },
        release: () => {
          client.released = true;
        },
      };
      return client;
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("skips the transaction on the SECOND call once the role has been memoized as not provisioned, within the TTL", async () => {
      const first = unprovisionedClient();
      const second = fakeClient([{ value: 2 }]);
      const pool = fakePoolCyclingClients([first, second]);

      const firstRows = await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);
      expect(firstRows).toEqual([{ value: 1 }]);
      expect(first.calls.map((call) => call.sql.trim().split(/\s+/)[0])).toEqual(["BEGIN;", "ROLLBACK", "SELECT", "COMMIT"]);

      const secondRows = await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);
      expect(secondRows).toEqual([{ value: 2 }]);
      // Fast path: exactly one query (the SELECT itself), no BEGIN/SAVEPOINT/
      // SET LOCAL ROLE/COMMIT — the memoized `false` was reused, not
      // re-checked.
      expect(second.calls).toHaveLength(1);
      expect(second.calls[0]?.sql.trim().split(/\s+/)[0]).toBe("SELECT");
    });

    it("re-attempts the real role switch once ROLE_RECHECK_INTERVAL_MS has elapsed since the memoized false — provisioning drift self-heals without a restart", async () => {
      const first = unprovisionedClient();
      const second = fakeClient([{ value: 2 }]); // now provisioned — SET LOCAL ROLE succeeds
      const pool = fakePoolCyclingClients([first, second]);

      await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);

      // Just past the 5-minute recheck interval.
      vi.advanceTimersByTime(5 * 60_000 + 1);

      const rows = await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);
      expect(rows).toEqual([{ value: 2 }]);
      // NOT the fast path — the full BEGIN+SAVEPOINT+SET LOCAL ROLE/SELECT/
      // COMMIT dance ran again, proving the stale memoized `false` was
      // discarded once the TTL elapsed.
      expect(second.calls).toHaveLength(3);
      expect(second.calls[0]?.sql).toContain("SET LOCAL ROLE identity_resolution");
      expect(second.calls[1]?.sql.trim().startsWith("SELECT")).toBe(true);
      expect(second.calls[2]?.sql.trim()).toBe("COMMIT");
    });

    it("stays on the fast path just BEFORE the recheck interval elapses", async () => {
      const first = unprovisionedClient();
      const second = fakeClient([{ value: 2 }]);
      const pool = fakePoolCyclingClients([first, second]);

      await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);
      vi.advanceTimersByTime(5 * 60_000 - 1);

      await resolveWithRole(pool, "SELECT * FROM identity.resolve_x($1)", ["a"]);
      expect(second.calls).toHaveLength(1);
      expect(second.calls[0]?.sql.trim().split(/\s+/)[0]).toBe("SELECT");
    });
  });
});

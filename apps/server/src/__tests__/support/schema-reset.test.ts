import { describe, expect, it, vi } from "vitest";

import type { PgClient } from "../../bootstrap/platform-bootstrap.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./schema-reset.js";

// Unit tests for `teardownStep` and the acquire/release advisory-lock pair.
// `dropModuleSchemas` needs a real Postgres client and is exercised
// indirectly by every E2E/integration suite that calls it (no dedicated
// unit test exists for it either, same standing as this file's other
// exports prior to this change).

// acquireSchemaResetLock/releaseSchemaResetLock's entire contract is "issue
// pg_advisory_lock/pg_advisory_unlock with the SAME key both times" — a real
// Postgres connection isn't needed to prove that contract, only that the SQL
// and the parameter are what they claim to be (rule-testing rule 1: new
// logic needs a unit test in the same change; rule 4: fakes/mocks only at
// ports — `PgClient` is exactly that boundary, the same one `dropModuleSchemas`
// and `runMigrations` are already written against).
describe("acquireSchemaResetLock / releaseSchemaResetLock", () => {
  function fakeClient(): PgClient & { query: ReturnType<typeof vi.fn> } {
    return { query: vi.fn().mockResolvedValue({ rows: [] }) };
  }

  it("acquires with pg_advisory_lock", async () => {
    const client = fakeClient();

    await acquireSchemaResetLock(client);

    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("pg_advisory_lock(");
    expect(params).toHaveLength(1);
  });

  it("releases with pg_advisory_unlock", async () => {
    const client = fakeClient();

    await releaseSchemaResetLock(client);

    expect(client.query).toHaveBeenCalledTimes(1);
    const [sql, params] = client.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("pg_advisory_unlock(");
    expect(params).toHaveLength(1);
  });

  it("acquires and releases using the exact same lock key, so every caller shares one mutex", async () => {
    const acquireClient = fakeClient();
    const releaseClient = fakeClient();

    await acquireSchemaResetLock(acquireClient);
    await releaseSchemaResetLock(releaseClient);

    const acquireKey = (acquireClient.query.mock.calls[0] as [string, unknown[]])[1][0];
    const releaseKey = (releaseClient.query.mock.calls[0] as [string, unknown[]])[1][0];
    expect(acquireKey).toBe(releaseKey);
  });
});

describe("teardownStep", () => {
  it("runs the step and resolves when the step succeeds", async () => {
    const step = vi.fn().mockResolvedValue(undefined);

    await expect(teardownStep("ok-step", step)).resolves.toBeUndefined();
    expect(step).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejected step instead of propagating it", async () => {
    const step = vi.fn().mockRejectedValue(new Error("role does not exist"));

    await expect(teardownStep("failing-step", step)).resolves.toBeUndefined();
  });

  it("swallows a thrown (non-async) error from the step", async () => {
    const step = vi.fn(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'close')");
    });

    await expect(teardownStep("throwing-step", step)).resolves.toBeUndefined();
  });

  it("does not run a later step's failure through an earlier step's outcome", async () => {
    // The whole point: one failing step must not prevent the NEXT step
    // (called separately by the afterAll, exactly as the real E2E suites
    // do) from running at all.
    const failing = vi.fn().mockRejectedValue(new Error("boom"));
    const succeeding = vi.fn().mockResolvedValue(undefined);

    await teardownStep("first", failing);
    await teardownStep("second", succeeding);

    expect(succeeding).toHaveBeenCalledTimes(1);
  });
});

describe("dropModuleSchemas", () => {
  it("drops projects/'s public tables and the bookkeeping table, so a later suite can re-run the migrations", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await dropModuleSchemas({ query } as unknown as PgClient);
    const sql = query.mock.calls.map(([q]) => String(q));
    expect(sql).toContain("DROP TABLE IF EXISTS project_source_secret, github_connect_state, github_connection, project_source, project CASCADE;");
    expect(sql).toContain("DROP TABLE IF EXISTS convention_run, convention_rule CASCADE;");
    expect(sql.at(-1)).toContain("schema_migrations");
  });
});

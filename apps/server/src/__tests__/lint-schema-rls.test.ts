// D7 RLS schema-lint script (docs/plans/plan-phase-0.md §D7) — unit coverage
// for ../tooling/lint-schema-rls.ts.
//
// This file auto-invokes its `main()` at import time and pipes the result
// into `process.exit` (see the file's own header comment for why: it's a
// standalone CI script run via `tsx`, not an importable module — architecture
// rule 14 governs module public surfaces, not one-off CI tooling, so gutting
// the auto-invoke to make it "more testable" would break its real CI
// contract). To exercise it safely:
//   - `pg`'s `Client` is mocked — per docs/rules/rule-testing.md rule 4 this
//     is exactly a port boundary (a third-party SDK), not a type this module
//     owns, so faking it here is correct rather than a red flag.
//   - `process.exit` is spied and never allowed to actually terminate the
//     test process; the spy resolves a promise so tests can deterministically
//     await the async `main()` chain finishing, with no sleep-based waits
//     (rule 6).
//   - `console.log`/`console.error` are spied so the printed messages —
//     several of the un-killed mutants are string literals in them — can be
//     asserted directly.
//   - Module-level consts (POSTGRES_HOST etc.) are computed once at import
//     time from `process.env`, so every scenario stubs env vars and then
//     `vi.resetModules()` + a fresh dynamic import to pick them up.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => {
  const connectMock = vi.fn();
  const queryMock = vi.fn();
  const endMock = vi.fn();
  const constructMock = vi.fn();
  let constructorError: Error | null = null;

  return {
    connectMock,
    queryMock,
    endMock,
    constructMock,
    getConstructorError: () => constructorError,
    setConstructorError: (err: Error | null) => {
      constructorError = err;
    },
  };
});

vi.mock("pg", () => {
  class FakeClient {
    constructor(config: unknown) {
      pg.constructMock(config);
      const err = pg.getConstructorError();
      if (err) {
        throw err;
      }
    }
    connect(...args: unknown[]) {
      return pg.connectMock(...args);
    }
    query(...args: unknown[]) {
      return pg.queryMock(...args);
    }
    end(...args: unknown[]) {
      return pg.endMock(...args);
    }
  }

  return { Client: FakeClient };
});

let exitSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let exited: Promise<number>;

beforeEach(() => {
  vi.resetModules();

  pg.connectMock.mockReset().mockResolvedValue(undefined);
  pg.queryMock.mockReset().mockResolvedValue({ rows: [] });
  pg.endMock.mockReset().mockResolvedValue(undefined);
  pg.constructMock.mockReset();
  pg.setConstructorError(null);

  let resolveExited!: (code: number) => void;
  exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });
  // Critical: this must be active *before* the module is imported below,
  // since `main()` auto-invokes and calls `process.exit` as part of module
  // load — without this spy in place first, the real test process would exit.
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    resolveExited(code ?? 0);
    return undefined as never;
  }) as typeof process.exit);

  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  exitSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

/**
 * Dynamically (re-)imports the script under test and waits for its
 * auto-invoked `main()` chain to finish (signalled by the `process.exit`
 * spy), returning the exit code it decided on. Deterministic — no sleeps.
 */
async function runLintSchemaRls(): Promise<number> {
  await import("../tooling/lint-schema-rls.js");
  return exited;
}

describe("required env var validation", () => {
  it("prints the missing-env-var message and exits 1 when POSTGRES_DB is unset", async () => {
    vi.stubEnv("POSTGRES_DB", undefined);
    vi.stubEnv("POSTGRES_USER", "svc_user");

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "lint:schema: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER",
      ),
    );
    expect(pg.constructMock).not.toHaveBeenCalled();
  });

  it("prints the missing-env-var message and exits 1 when POSTGRES_USER is unset", async () => {
    // POSTGRES_DB *is* set here, POSTGRES_USER is not — this distinguishes
    // the real `||` condition from a mutated `&&` (which would require both
    // missing before tripping).
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", undefined);

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "lint:schema: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER",
      ),
    );
    expect(pg.constructMock).not.toHaveBeenCalled();
  });

  it("mentions the default host/port and optional-password caveats in the missing-env-var message", async () => {
    vi.stubEnv("POSTGRES_DB", undefined);
    vi.stubEnv("POSTGRES_USER", undefined);

    await runLintSchemaRls();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "POSTGRES_HOST defaults to 'localhost', POSTGRES_PORT defaults to 5432, " +
          "POSTGRES_PASSWORD may be empty depending on server auth config",
      ),
    );
  });
});

describe("Client construction", () => {
  it("uses default host 'localhost' and port 5432 when POSTGRES_HOST/PORT are unset", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_PASSWORD", "hunter2");
    vi.stubEnv("POSTGRES_HOST", undefined);
    vi.stubEnv("POSTGRES_PORT", undefined);

    const code = await runLintSchemaRls();

    expect(code).toBe(0);
    expect(pg.constructMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "localhost",
        port: 5432,
        database: "knowhow",
        user: "svc_user",
        password: "hunter2",
        connectionTimeoutMillis: 5000,
      }),
    );
  });

  it("uses the provided POSTGRES_HOST/PORT when set", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_HOST", "db.internal");
    vi.stubEnv("POSTGRES_PORT", "6543");

    const code = await runLintSchemaRls();

    expect(code).toBe(0);
    expect(pg.constructMock).toHaveBeenCalledWith(
      expect.objectContaining({ host: "db.internal", port: 6543 }),
    );
  });
});

describe("connect() failure", () => {
  it("prints the exact host:port/db connection error and exits 1, without querying or closing the client", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_HOST", "db.internal");
    vi.stubEnv("POSTGRES_PORT", "6543");
    pg.connectMock.mockRejectedValueOnce(new Error("ECONNREFUSED 127.0.0.1:6543"));

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "lint:schema: could not connect to Postgres at db.internal:6543/knowhow — ECONNREFUSED 127.0.0.1:6543",
    );
    expect(pg.queryMock).not.toHaveBeenCalled();
    // The `client.end()` finally block only wraps the query try — a client
    // that never finished connect() is never closed. This is the script's
    // actual (reasonable) behavior, not a bug: an unconnected client has
    // nothing to close.
    expect(pg.endMock).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error connect() rejection instead of crashing", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.connectMock.mockRejectedValueOnce("connection refused");

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("connection refused"));
  });
});

describe("catalog query — no offending tables", () => {
  it("prints the check-passed message and exits 0 when the query returns zero rows", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockResolvedValueOnce({ rows: [] });

    const code = await runLintSchemaRls();

    expect(code).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      "lint:schema: 0 tenant_id table(s) checked, every one has row level security enabled and forced.",
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });
});

describe("catalog query — offending tables found", () => {
  it("prints the count, each schema.table, and the fix hint, then exits 1", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockResolvedValueOnce({
      rows: [
        { schema_name: "public", table_name: "orders", enabled: true, forced: false },
        { schema_name: "tenanted", table_name: "invoices", enabled: false, forced: true },
        { schema_name: "tenanted", table_name: "protected", enabled: true, forced: true },
      ],
    });

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "lint:schema: 2 of 3 table(s) with a tenant_id column lack ENABLE or FORCE ROW LEVEL SECURITY:",
    );
    expect(errorSpy).toHaveBeenCalledWith("  - public.orders");
    expect(errorSpy).toHaveBeenCalledWith("  - tenanted.invoices");
    expect(errorSpy).not.toHaveBeenCalledWith("  - tenanted.protected");
    expect(errorSpy).toHaveBeenCalledWith(
      "Fix: ALTER TABLE <schema>.<table> ENABLE ROW LEVEL SECURITY; ALTER TABLE <schema>.<table> FORCE ROW LEVEL SECURITY;",
    );
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });

  it("handles a single offending table (count and singular listing)", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockResolvedValueOnce({
      rows: [{ schema_name: "public", table_name: "sessions", enabled: false, forced: false }],
    });

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "lint:schema: 1 of 1 table(s) with a tenant_id column lack ENABLE or FORCE ROW LEVEL SECURITY:",
    );
    expect(errorSpy).toHaveBeenCalledWith("  - public.sessions");
  });
});

describe("catalog query failure", () => {
  it("prints the exact query-failure message and exits 1", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockRejectedValueOnce(new Error("relation pg_attribute does not exist"));

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "lint:schema: query against the catalog failed — relation pg_attribute does not exist",
    );
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });
});

describe("client.end() in the finally block", () => {
  it("swallows a rejection from end() without changing the already-decided success exit code", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockResolvedValueOnce({ rows: [] });
    pg.endMock.mockRejectedValueOnce(new Error("connection already closed"));

    const code = await runLintSchemaRls();

    expect(code).toBe(0);
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejection from end() without changing the already-decided failure exit code", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.queryMock.mockRejectedValueOnce(new Error("boom"));
    pg.endMock.mockRejectedValueOnce(new Error("already closed"));

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
  });
});

describe("unexpected failure outside the handled try/catches", () => {
  it("falls through to the outer catch, prints the unexpected-failure message, and exits 1", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.setConstructorError(new Error("out of memory"));

    const code = await runLintSchemaRls();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith("lint:schema: unexpected failure", expect.any(Error));
  });
});

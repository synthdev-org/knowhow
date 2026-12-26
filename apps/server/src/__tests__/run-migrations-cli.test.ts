// CI gap-fix — unit coverage for ../tooling/run-migrations-cli.ts.
//
// Same testing shape as ./lint-schema-rls.test.ts (that file's header comment
// explains the pattern in full): this is a standalone CI script that
// auto-invokes `main()` and pipes the result into `process.exit` at import
// time, so `pg`'s `Client` and `../bootstrap/migrate.js`'s `runMigrations`
// (a port/SDK boundary per rule-testing rule 4 — `runMigrations` itself is
// already unit-tested in ./migrate.test.ts) are faked here, `process.exit` is
// spied (never allowed to actually terminate the test process), and
// `console.log`/`console.error` are spied so the printed messages can be
// asserted directly. Module-level consts are computed once at import time
// from `process.env`, so every scenario stubs env vars and then
// `vi.resetModules()` + a fresh dynamic import to pick them up.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pg = vi.hoisted(() => {
  const connectMock = vi.fn();
  const endMock = vi.fn();
  const constructMock = vi.fn();

  return { connectMock, endMock, constructMock };
});

vi.mock("pg", () => {
  class FakeClient {
    constructor(config: unknown) {
      pg.constructMock(config);
    }
    connect(...args: unknown[]) {
      return pg.connectMock(...args);
    }
    end(...args: unknown[]) {
      return pg.endMock(...args);
    }
  }

  return { Client: FakeClient };
});

const runMigrationsMock = vi.fn();
vi.mock("../bootstrap/migrate.js", () => ({ runMigrations: runMigrationsMock }));

let exitSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let exited: Promise<number>;

beforeEach(() => {
  vi.resetModules();

  pg.connectMock.mockReset().mockResolvedValue(undefined);
  pg.endMock.mockReset().mockResolvedValue(undefined);
  pg.constructMock.mockReset();
  runMigrationsMock.mockReset().mockResolvedValue(undefined);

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
async function runMigrateApply(): Promise<number> {
  await import("../tooling/run-migrations-cli.js");
  return exited;
}

describe("required env var validation", () => {
  it("prints the missing-env-var message and exits 1 when POSTGRES_DB is unset", async () => {
    vi.stubEnv("POSTGRES_DB", undefined);
    vi.stubEnv("POSTGRES_USER", "svc_user");

    const code = await runMigrateApply();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "migrate:apply: missing required env var(s) — need POSTGRES_DB and POSTGRES_USER",
      ),
    );
    expect(pg.constructMock).not.toHaveBeenCalled();
    expect(runMigrationsMock).not.toHaveBeenCalled();
  });

  it("prints the missing-env-var message and exits 1 when POSTGRES_USER is unset", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", undefined);

    const code = await runMigrateApply();

    expect(code).toBe(1);
    expect(pg.constructMock).not.toHaveBeenCalled();
    expect(runMigrationsMock).not.toHaveBeenCalled();
  });
});

describe("Client construction", () => {
  it("uses default host 'localhost' and port 5432 when POSTGRES_HOST/PORT are unset", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_PASSWORD", "hunter2");
    vi.stubEnv("POSTGRES_HOST", undefined);
    vi.stubEnv("POSTGRES_PORT", undefined);

    const code = await runMigrateApply();

    expect(code).toBe(0);
    expect(pg.constructMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "localhost",
        port: 5432,
        database: "knowhow_ci",
        user: "svc_user",
        password: "hunter2",
        connectionTimeoutMillis: 5000,
      }),
    );
  });

  it("uses the provided POSTGRES_HOST/PORT when set", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_HOST", "db.internal");
    vi.stubEnv("POSTGRES_PORT", "6543");

    const code = await runMigrateApply();

    expect(code).toBe(0);
    expect(pg.constructMock).toHaveBeenCalledWith(
      expect.objectContaining({ host: "db.internal", port: 6543 }),
    );
  });
});

describe("connect() failure", () => {
  it("prints the exact host:port/db connection error and exits 1, never calling runMigrations or closing the client", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("POSTGRES_HOST", "db.internal");
    vi.stubEnv("POSTGRES_PORT", "6543");
    pg.connectMock.mockRejectedValueOnce(new Error("ECONNREFUSED 127.0.0.1:6543"));

    const code = await runMigrateApply();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "migrate:apply: could not connect to Postgres at db.internal:6543/knowhow_ci — ECONNREFUSED 127.0.0.1:6543",
    );
    expect(runMigrationsMock).not.toHaveBeenCalled();
    expect(pg.endMock).not.toHaveBeenCalled();
  });

  it("stringifies a non-Error connect() rejection instead of crashing", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.connectMock.mockRejectedValueOnce("connection refused");

    const code = await runMigrateApply();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("connection refused"));
  });
});

describe("runMigrations() success", () => {
  it("calls runMigrations with the connected client, prints success, closes the client, and exits 0", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");

    const code = await runMigrateApply();

    expect(code).toBe(0);
    expect(runMigrationsMock).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      "migrate:apply: all module migrations applied successfully.",
    );
    expect(errorSpy).not.toHaveBeenCalled();
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });
});

describe("SSO plugin note", () => {
  it("prints a one-line note when KNOWHOW_SSO_PLUGIN is set", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("KNOWHOW_SSO_PLUGIN", "@acme/sso");

    expect(await runMigrateApply()).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("SSO plugin migrations are applied at server boot"));
  });

  it("prints no note when KNOWHOW_SSO_PLUGIN is unset", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    vi.stubEnv("KNOWHOW_SSO_PLUGIN", undefined);

    await runMigrateApply();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("SSO plugin"));
  });
});

describe("runMigrations() failure", () => {
  it("prints the exact migration-failure message, closes the client, and exits 1", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    runMigrationsMock.mockRejectedValueOnce(new Error("relation tenancy.tenant already exists"));

    const code = await runMigrateApply();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "migrate:apply: migration run failed — relation tenancy.tenant already exists",
    );
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });
});

describe("client.end() in the finally block", () => {
  it("swallows a rejection from end() without changing the already-decided success exit code", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    pg.endMock.mockRejectedValueOnce(new Error("connection already closed"));

    const code = await runMigrateApply();

    expect(code).toBe(0);
    expect(pg.endMock).toHaveBeenCalledTimes(1);
  });

  it("swallows a rejection from end() without changing the already-decided failure exit code", async () => {
    vi.stubEnv("POSTGRES_DB", "knowhow_ci");
    vi.stubEnv("POSTGRES_USER", "svc_user");
    runMigrationsMock.mockRejectedValueOnce(new Error("boom"));
    pg.endMock.mockRejectedValueOnce(new Error("already closed"));

    const code = await runMigrateApply();

    expect(code).toBe(1);
  });
});

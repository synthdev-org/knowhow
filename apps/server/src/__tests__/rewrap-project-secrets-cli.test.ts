// Unit coverage for ../tooling/rewrap-project-secrets-cli.ts. Same shape as ./run-migrations-cli.test.ts: the script
// auto-invokes main() and pipes the result into process.exit at import time, so `pg`, `@knowhow/projects` and
// `@knowhow/tenancy` (all port/SDK boundaries; RewrapSecrets itself is unit-tested in its own package) are faked,
// process.exit is spied, and each scenario re-imports the module with fresh env. The exit code is the contract:
// 0 complete, 1 setup failure, 2 some secret could not be opened, 3 some tenant was skipped.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  end: vi.fn(),
  execute: vi.fn(),
  listCreatedBefore: vi.fn(),
  resolve: vi.fn(),
}));

vi.mock("pg", () => ({ Pool: class { end = fakes.end; } }));
vi.mock("@knowhow/projects", () => ({
  AesGcmSecretProtector: class {},
  PgGithubConnectionStore: class {},
  PgSealedSecretStore: class {},
  RewrapSecrets: class { execute = fakes.execute; },
}));
vi.mock("@knowhow/tenancy", () => ({
  PgTenantLister: class { listCreatedBefore = fakes.listCreatedBefore; },
  PgTenantResolver: class { resolve = fakes.resolve; },
}));

const KEY = Buffer.alloc(32, 7).toString("base64");
let exited: Promise<number>;
let exitSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  fakes.end.mockReset().mockResolvedValue(undefined);
  fakes.execute.mockReset().mockResolvedValue({ rewrapped: 3, failed: 0 });
  fakes.listCreatedBefore.mockReset().mockResolvedValue([{ id: "t1" }, { id: "t2" }]);
  fakes.resolve.mockReset().mockResolvedValue({ ok: true, dbTarget: null });
  vi.stubEnv("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", KEY);
  vi.stubEnv("PROJECTS_CREDENTIAL_PREVIOUS_KEYS", "");
  vi.stubEnv("DATABASE_URL", "postgres://x/knowhow_test");
  let done!: (code: number) => void;
  exited = new Promise<number>((r) => (done = r));
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    done(code ?? 0);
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

async function run(): Promise<number> {
  await import("../tooling/rewrap-project-secrets-cli.js");
  return exited;
}

describe("rewrap-project-secrets CLI", () => {
  it("exits 1 with a message and never touches the database when the encryption key is missing", async () => {
    vi.stubEnv("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", "");
    expect(await run()).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith("rewrap-project-secrets failed:", expect.stringContaining("PROJECTS_CREDENTIAL_ENCRYPTION_KEY"));
    expect(fakes.listCreatedBefore).not.toHaveBeenCalled();
  });

  it("exits 0 and rewraps every tenant when all are reachable", async () => {
    expect(await run()).toBe(0);
    expect(fakes.execute).toHaveBeenCalledWith(["t1", "t2"]);
    expect(logSpy).toHaveBeenCalledWith("rewrap-project-secrets:", JSON.stringify({ tenants: 2, skippedTenants: 0, rewrapped: 3, failed: 0 }));
    expect(fakes.end).toHaveBeenCalled();
  });

  it("exits 3 and skips a tenant on a dedicated db_target, so the old key is not mistaken for retired", async () => {
    fakes.resolve.mockImplementation(async (id: string) => (id === "t2" ? { ok: true, dbTarget: "dedicated" } : { ok: true, dbTarget: null }));
    expect(await run()).toBe(3);
    expect(fakes.execute).toHaveBeenCalledWith(["t1"]);
  });

  it("skips a suspended tenant (unresolvable) rather than rewrapping it", async () => {
    fakes.resolve.mockResolvedValue({ ok: false });
    expect(await run()).toBe(3);
    expect(fakes.execute).toHaveBeenCalledWith([]);
  });

  it("exits 2 when a secret could not be opened, taking precedence over skipped tenants", async () => {
    fakes.execute.mockResolvedValue({ rewrapped: 1, failed: 1 });
    fakes.resolve.mockResolvedValue({ ok: false });
    expect(await run()).toBe(2);
  });

  it("closes the pool and exits 1 when the run throws", async () => {
    fakes.listCreatedBefore.mockRejectedValue(new Error("db down"));
    expect(await run()).toBe(1);
    expect(fakes.end).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith("rewrap-project-secrets failed:", "db down");
  });

  it("builds the pool from POSTGRES_* when no connection url is set", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("TENANCY_DEFAULT_DB_URL", "");
    expect(await run()).toBe(0);
  });
});

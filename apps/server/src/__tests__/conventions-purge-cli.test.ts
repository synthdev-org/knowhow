// Unit coverage for ../tooling/conventions-purge-cli.ts, same shape as ./rewrap-project-secrets-cli.test.ts: the script
// auto-invokes main() at import, so the SDK boundaries are faked, process.exit is spied, and each scenario re-imports it.
// The exit code is the contract: 0 done, 1 usage/setup, 2 something could not be deleted. No CONVENTIONS_* flag is read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({ end: vi.fn(), execute: vi.fn() }));

vi.mock("pg", () => ({ Pool: class { end = fakes.end; } }));
vi.mock("@knowhow/conventions", () => ({
  ConsoleStructuredLog: class {},
  PgConventionRunStore: class {},
  PurgeProfiles: class { execute = fakes.execute; },
}));
vi.mock("@knowhow/indexing", () => ({ DeleteDocument: class {}, ListDocumentRefs: class {}, PgDocumentStore: class {} }));
vi.mock("@knowhow/tenancy", () => ({ PgTenantLister: class {}, PgTenantResolver: class {} }));

let exited: Promise<number>;
let logSpy: ReturnType<typeof vi.spyOn>;
const argvBefore = process.argv;

async function run(args: string[]): Promise<number> {
  process.argv = ["node", "conventions-purge-cli", ...args];
  await import("../tooling/conventions-purge-cli.js");
  return exited;
}

beforeEach(() => {
  vi.resetModules();
  fakes.end.mockReset().mockResolvedValue(undefined);
  fakes.execute.mockReset().mockResolvedValue([{ tenantId: "t1", deleted: 2, failed: 0 }]);
  vi.stubEnv("DATABASE_URL", "postgres://x/knowhow_test");
  let done!: (code: number) => void;
  exited = new Promise<number>((r) => (done = r));
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    done(code ?? 0);
    return undefined as never;
  }) as typeof process.exit);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = argvBefore;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("conventions-purge-cli", () => {
  it("purges with the parsed scope, prints counts only, and exits 0", async () => {
    expect(await run(["--tenant", "t1", "--dry-run"])).toBe(0);
    expect(fakes.execute).toHaveBeenCalledWith({ tenantIds: ["t1"], dryRun: true });
    expect(logSpy).toHaveBeenCalledWith("conventions-purge:", JSON.stringify({ tenants: 1, deleted: 2, failed: 0, dryRun: true }));
    expect(fakes.end).toHaveBeenCalled();
  });

  it("works with every CONVENTIONS_* flag off", async () => {
    vi.stubEnv("CONVENTIONS_ENABLED", "false");
    vi.stubEnv("CONVENTIONS_TENANT_IDS", "");
    expect(await run([])).toBe(0);
    expect(fakes.execute).toHaveBeenCalledWith({ dryRun: false });
  });

  it("exits 2 when any profile could not be deleted", async () => {
    fakes.execute.mockResolvedValue([{ tenantId: "t1", deleted: 1, failed: 1 }]);
    expect(await run([])).toBe(2);
  });

  it("exits 1 on a usage error without touching the database", async () => {
    expect(await run(["--bogus"])).toBe(1);
    expect(fakes.execute).not.toHaveBeenCalled();
  });
});

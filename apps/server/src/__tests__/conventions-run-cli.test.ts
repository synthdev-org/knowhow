// Unit coverage for ../tooling/conventions-run-cli.ts, same shape as ./conventions-purge-cli.test.ts: the script auto-invokes main()
// at import, so the SDK boundaries are faked, process.exit is spied, and each scenario re-imports it. The exit code is the contract:
// 0 done, 1 usage/setup, 2 a container failed or was unpublished fail-closed, 3 everything skipped by the flag/allowlist.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({ end: vi.fn(), execute: vi.fn(), runManual: vi.fn(), generateDeps: vi.fn(), runDeps: vi.fn(), enricher: vi.fn() }));

vi.mock("pg", () => ({ Pool: class { end = fakes.end; } }));
vi.mock("@knowhow/conventions", () => ({
  BuildDeterministicEvidence: class {},
  ConsoleStructuredLog: class { event() {} },
  GenerateProfile: class { constructor(deps: unknown) { fakes.generateDeps(deps); } execute = fakes.execute; },
  PgConventionRunStore: class {},
  PublishProfile: class {},
  RunConventions: class { constructor(deps: unknown) { fakes.runDeps(deps); } runManual = fakes.runManual; },
}));
vi.mock("@knowhow/indexing", () => ({
  AgeGraphStore: class {},
  CodeAnalysisWorkerThreadRunner: class {},
  DefaultChunker: class {},
  DocumentIngestService: class { constructor(deps: { enricher: unknown }) { fakes.enricher(deps.enricher); } },
  EmbeddingTokenizer: class {},
  ParseCodeFilesOffLoop: class {},
  PgCodeContainerReader: class {},
  PgContainerIndexingPolicyStore: class {},
  PgDocumentStore: class {},
}));
vi.mock("@knowhow/code-analysis", async (importOriginal) => {
  const resolver = class { preload = async () => undefined; };
  return {
    ...(await importOriginal<object>()),
    GoCrossFileResolver: resolver, JavaCrossFileResolver: resolver, KotlinCrossFileResolver: resolver, PhpCrossFileResolver: resolver, PythonCrossFileResolver: resolver, TypeScriptCrossFileResolver: resolver,
    SUPPORTED_LANGUAGE_FAMILIES: ["typescript"],
    TreeSitterCodeParser: class { preloadLanguage = async () => undefined; },
  };
});
vi.mock("@knowhow/embedding", () => ({ XenovaEmbedder: class {}, XenovaTokenCounter: { create: async () => ({}) } }));
vi.mock("@knowhow/tenancy", () => ({ PgTenantResolver: class {} }));

let exited: Promise<number>;
let logSpy: ReturnType<typeof vi.spyOn>;
const argvBefore = process.argv;

async function run(args: string[]): Promise<number> {
  process.argv = ["node", "conventions-run-cli", ...args];
  await import("../tooling/conventions-run-cli.js");
  return exited;
}
const result = (outcome: string, extra: object = {}) => ({ repo: "acme/a", branch: "main", outcome, ...extra });
const ran = (outcome: string, detail: string, repo = "acme/a") => ({ repo, branch: "main", outcome, detail });

beforeEach(() => {
  vi.resetModules();
  for (const f of Object.values(fakes)) f.mockReset();
  fakes.end.mockResolvedValue(undefined);
  fakes.execute.mockResolvedValue([result("dry_run")]);
  fakes.runManual.mockResolvedValue([ran("published", "manual")]);
  vi.stubEnv("DATABASE_URL", "postgres://x/knowhow_test");
  vi.stubEnv("CONVENTIONS_ENABLED", "true");
  vi.stubEnv("CONVENTIONS_TENANT_IDS", "t1,t2");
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

describe("conventions-run-cli", () => {
  it("runs one tenant through RunConventions' manual path, prints outcome per container and a total, and exits 0", async () => {
    expect(await run(["--tenant", "t1", "--repo", "acme/a", "--branch", "main", "--exclude", "^vendor/"])).toBe(0);
    expect(fakes.runManual).toHaveBeenCalledWith("t1", { container: { repo: "acme/a", branch: "main" }, excludePathRegexes: ["^vendor/"] });
    expect(fakes.execute).not.toHaveBeenCalled(); // the preview use case is for --dry-run only
    expect(logSpy).toHaveBeenCalledWith("conventions-run:", JSON.stringify({ tenantId: "t1", repo: "acme/a", branch: "main", outcome: "published", detail: "manual" }));
    expect(logSpy).toHaveBeenCalledWith("conventions-run:", JSON.stringify({ tenants: 1, containers: 1, published: 1, dryRun: false, skipped: 0, unsafeOrFailed: 0 }));
    expect(fakes.end).toHaveBeenCalled();
  });

  it("--all runs every tenant on the allowlist and no other", async () => {
    expect(await run(["--all"])).toBe(0);
    expect(fakes.runManual.mock.calls.map((c) => c[0])).toEqual(["t1", "t2"]);
  });

  it("gives both use cases the flag and allowlist, which is where they are enforced (a manual run never bypasses them)", async () => {
    vi.stubEnv("CONVENTIONS_ENABLED", "false");
    await run(["--tenant", "t1"]);
    expect(fakes.generateDeps).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, tenantIds: ["t1", "t2"] }));
    expect(fakes.runDeps).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, tenantIds: ["t1", "t2"], store: expect.anything() }));
  });

  it("dry run uses the side-effect-free preview (no RunConventions call, so no lease and no write) and prints the profile, not the JSON content field", async () => {
    fakes.execute.mockResolvedValue([result("dry_run", { claims: 2, profile: { title: "T", content: "# profile body", redactions: {} } })]);
    expect(await run(["--tenant", "t1", "--dry-run"])).toBe(0);
    expect(fakes.runManual).not.toHaveBeenCalled();
    expect(fakes.execute).toHaveBeenCalledWith({ tenantId: "t1", excludePathRegexes: [] });
    expect(logSpy).toHaveBeenCalledWith("# profile body");
    expect(logSpy).toHaveBeenCalledWith("conventions-run:", JSON.stringify({ tenantId: "t1", repo: "acme/a", branch: "main", outcome: "dry_run", claims: 2 }));
  });

  it.each([[ran("failed", "publish_unavailable", "acme/b")], [ran("failed", "error", "acme/b")], [ran("timed_out", "manual", "acme/b")]])("exits 2 when a container is %j", async (bad) => {
    fakes.runManual.mockResolvedValue([ran("published", "manual"), bad]);
    expect(await run(["--tenant", "t1"])).toBe(2);
  });

  it.each([[ran("skipped", "disabled")], [ran("skipped", "not_allowlisted")], [ran("skipped", "lease_held")]])("exits 3 when every container was skipped (%j), so a forgotten flag or a held lease is not a silent success", async (skipped) => {
    fakes.runManual.mockResolvedValue([skipped]);
    expect(await run(["--tenant", "t9"])).toBe(3);
  });

  it("a dry run skipped by the flag exits 3 too", async () => {
    fakes.execute.mockResolvedValue([result("skipped_disabled")]);
    expect(await run(["--tenant", "t9", "--dry-run"])).toBe(3);
  });

  it("one held lease among published containers is not an error (exit 0)", async () => {
    fakes.runManual.mockResolvedValue([ran("published", "manual"), ran("skipped", "lease_held", "acme/b")]);
    expect(await run(["--tenant", "t1"])).toBe(0);
  });

  it("exits 1 with the usage on a bad argument and never touches the database", async () => {
    expect(await run([])).toBe(1);
    expect(fakes.runManual).not.toHaveBeenCalled();
  });

  it("gives the ingest an enricher that rejects, so no LLM can be reached", async () => {
    await run(["--tenant", "t1"]);
    const enricher = fakes.enricher.mock.calls[0]![0] as { enrichChunk: () => unknown };
    expect(enricher.enrichChunk).toThrow("no LLM");
  });
});

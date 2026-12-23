import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { dispatch, type CliDeps } from "./cli.js";
import type { CallToolResult, McpClientPort } from "./adapters/mcp-client.js";
import type { ResolvedConfig } from "./domain/config.js";
import { FETCH_HELP, RELATED_HELP, SEARCH_HELP, SETUP_HELP, TOP_LEVEL_HELP } from "./domain/help-text.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_TS_PATH = path.join(__dirname, "cli.ts");
const TSX_BIN = path.join(__dirname, "..", "node_modules", ".bin", "tsx");

function neverCalledClient(): (config: ResolvedConfig) => McpClientPort {
  return () => ({
    callTool: () => Promise.reject(new Error("should not be called")),
  });
}

function baseDeps(overrides: Partial<CliDeps> = {}): CliDeps {
  return {
    commands: {
      search: () => Promise.reject(new Error("search should not be called")),
      fetch: () => Promise.reject(new Error("fetch should not be called")),
      related: () => Promise.reject(new Error("related should not be called")),
      setup: () => Promise.reject(new Error("setup should not be called")),
    },
    mcpClient: neverCalledClient(),
    notes: {
      remember: () => Promise.reject(new Error("remember should not be called")),
      forget: () => Promise.reject(new Error("forget should not be called")),
      notes: () => Promise.reject(new Error("notes should not be called")),
      runtime: {
        notesClient: () => ({ request: () => Promise.reject(new Error("should not be called")) }),
        readStdin: async () => "",
        readFile: () => "",
        gitHead: async () => undefined,
      },
    },
    env: { KNOWHOW_MCP_URL: "https://mcp.example.com", KNOWHOW_API_KEY: "test-key" },
    ...overrides,
  };
}

describe("dispatch — subcommand routing", () => {
  it("routes 'search <query>' to commands.search with the parsed positional and threaded deps", async () => {
    let received: unknown;
    const result: CallToolResult = { content: [] };
    const deps = baseDeps({
      commands: {
        search: async (args, cmdDeps) => {
          received = { args, config: cmdDeps.config };
          return { exitCode: 0, stdout: JSON.stringify(result) };
        },
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(["search", "how does tenant isolation work"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: JSON.stringify(result) });
    expect(received).toEqual({
      args: { query: "how does tenant isolation work" },
      config: { flags: { mcpUrl: undefined, timeoutMs: undefined }, env: deps.env },
    });
  });

  it("routes 'fetch <ref>' to commands.fetch, threading --mcp-url/--timeout-ms flags", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: async (args, cmdDeps) => {
          received = { args, config: cmdDeps.config };
          return { exitCode: 0, stdout: "ok" };
        },
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(
      ["fetch", "doc:abc123", "--mcp-url", "https://override.example.com", "--timeout-ms", "5000"],
      deps,
    );

    expect(outcome).toEqual({ exitCode: 0, stdout: "ok" });
    expect(received).toEqual({
      args: { ref: "doc:abc123" },
      config: {
        flags: { mcpUrl: "https://override.example.com", timeoutMs: "5000" },
        env: deps.env,
      },
    });
  });

  it("routes 'related <entityRef>' with entity-type/depth/rel-filter flags parsed correctly", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: () => Promise.reject(new Error("not called")),
        related: async (args, cmdDeps) => {
          received = { args, config: cmdDeps.config };
          return { exitCode: 0, stdout: "ok" };
        },
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(
      [
        "related",
        "entity:acme-corp",
        "--entity-type",
        "organization",
        "--depth",
        "2",
        "--rel-filter",
        "mentions",
        "--rel-filter",
        "owns",
      ],
      deps,
    );

    expect(outcome).toEqual({ exitCode: 0, stdout: "ok" });
    expect(received).toEqual({
      args: {
        entityRef: "entity:acme-corp",
        entityType: "organization",
        depth: 2,
        relFilter: ["mentions", "owns"],
      },
      config: { flags: { mcpUrl: undefined, timeoutMs: undefined }, env: deps.env },
    });
  });

  it("threads --json/--full/--full-context as a renderOptions third argument to the command function", async () => {
    let receivedOptions: unknown;
    const deps = baseDeps({
      commands: {
        search: async (_args, _cmdDeps, options) => {
          receivedOptions = options;
          return { exitCode: 0 };
        },
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    await dispatch(["search", "hello", "--json", "--full", "--full-context"], deps);

    expect(receivedOptions).toEqual({ json: true, full: true, fullContext: true });
  });

  it("defaults renderOptions to all-undefined when no rendering flags are passed", async () => {
    let receivedOptions: unknown;
    const deps = baseDeps({
      commands: {
        search: async (_args, _cmdDeps, options) => {
          receivedOptions = options;
          return { exitCode: 0 };
        },
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    await dispatch(["search", "hello"], deps);

    expect(receivedOptions).toEqual({ json: undefined, full: undefined, fullContext: undefined });
  });

  it("'related' without --depth leaves depth undefined (not NaN or 0)", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: () => Promise.reject(new Error("not called")),
        related: async (args) => {
          received = args;
          return { exitCode: 0 };
        },
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    await dispatch(["related", "entity:acme-corp"], deps);

    expect(received).toEqual({ entityRef: "entity:acme-corp", entityType: undefined, depth: undefined, relFilter: undefined });
  });

  it("routes 'setup' to commands.setup with the parsed --write flag, and no config/mcpClient dependency", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: async (args, cmdDeps) => {
          received = { args, cmdDeps };
          return { exitCode: 0, stdout: "snippet" };
        },
      },
    });

    const outcome = await dispatch(["setup", "--write", "CLAUDE.md"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: "snippet" });
    expect(received).toEqual({ args: { write: "CLAUDE.md" }, cmdDeps: {} });
  });

  it("routes 'setup' with no flags to commands.setup with write undefined", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: async (args) => {
          received = args;
          return { exitCode: 0, stdout: "snippet" };
        },
      },
    });

    await dispatch(["setup"], deps);

    expect(received).toEqual({ write: undefined });
  });
});

describe("dispatch — --help / -h (Phase 3, R10.1/R10.2), never calling a command function", () => {
  it("'--help' with no subcommand prints the top-level help text at exit 0", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["--help"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: TOP_LEVEL_HELP });
  });

  it("'-h' with no subcommand also prints the top-level help text at exit 0", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["-h"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: TOP_LEVEL_HELP });
  });

  it("'search --help' prints search's own help text without calling commands.search", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["search", "--help"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: SEARCH_HELP });
  });

  it("'fetch --help' prints fetch's own help text, even with no ref positional supplied", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["fetch", "--help"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: FETCH_HELP });
  });

  it("'setup --help' prints setup's own help text without calling commands.setup", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["setup", "--help"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: SETUP_HELP });
  });

  it("'related -h' prints related's own help text via the short flag", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["related", "-h"], deps);

    expect(outcome).toEqual({ exitCode: 0, stdout: RELATED_HELP });
  });
});

describe("dispatch — usage errors (exit 64), real util.parseArgs path", () => {
  it("an unrecognized flag produces exit 64 without ever calling the command function", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["search", "hello", "--not-a-real-flag", "x"], deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/knowhow-axi:/);
  });

  it("an unrecognized subcommand name produces exit 64 without ever calling any command function", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["bogus-command", "arg"], deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/unrecognized command "bogus-command"/);
  });

  it("no subcommand at all produces exit 64", async () => {
    const deps = baseDeps();

    const outcome = await dispatch([], deps);

    expect(outcome.exitCode).toBe(64);
  });

  it("a recognized subcommand missing its required positional argument produces exit 64", async () => {
    const deps = baseDeps();

    const outcome = await dispatch(["search"], deps);

    expect(outcome.exitCode).toBe(64);
  });

  it("'related' with a non-numeric --depth produces exit 64 without ever calling commands.related, instead of silently sending NaN", async () => {
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("not called")),
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("related should not be called for an invalid --depth")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(["related", "entity:acme-corp", "--depth", "not-a-number"], deps);

    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toMatch(/--depth/);
  });
});

describe("dispatch — top-level try/catch around command execution (exit 70)", () => {
  it("an error thrown by a faked command function is caught and mapped to exit 70 with a generic message", async () => {
    const deps = baseDeps({
      commands: {
        search: () => {
          throw new Error("boom — some untyped bug deep inside the command");
        },
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(["search", "hello"], deps);

    expect(outcome.exitCode).toBe(70);
    expect(outcome.stderr).toBe("knowhow-axi: an unexpected internal error occurred");
    expect(outcome.stderr).not.toMatch(/boom/);
  });

  it("a rejected promise from a faked command function is caught and mapped to exit 70", async () => {
    const deps = baseDeps({
      commands: {
        search: () => Promise.reject(new Error("async boom")),
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });

    const outcome = await dispatch(["search", "hello"], deps);

    expect(outcome.exitCode).toBe(70);
    expect(outcome.stderr).toBe("knowhow-axi: an unexpected internal error occurred");
  });
});

// The process-level `process.on("uncaughtException"/"unhandledRejection")`
// handlers (`installFatalErrorHandlers`, exported by cli.ts) cannot be
// proven from inside this test's own process: triggering a real unhandled
// rejection/exception here would either crash the vitest worker running
// this suite or fight vitest's own unhandled-rejection reporting. Instead,
// each case below spawns a REAL child process that imports cli.ts, calls
// `installFatalErrorHandlers()`, and schedules a genuinely asynchronous,
// unawaited failure via `setImmediate` — entirely outside `dispatch`'s own
// awaited call chain — and asserts the process-level handler (not Node's
// own default behavior: a raw stack trace and exit 1) is what actually
// terminates the child.
describe("installFatalErrorHandlers — process-level safety net", () => {
  function runFixture(triggerSnippet: string): { status: number | null; stderr: string } {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "knowhow-axi-fatal-handler-fixture-"));
    try {
      const fixtureFile = path.join(tmpDir, "fixture.ts");
      writeFileSync(
        fixtureFile,
        [
          `import { installFatalErrorHandlers } from ${JSON.stringify(CLI_TS_PATH)};`,
          "installFatalErrorHandlers();",
          triggerSnippet,
        ].join("\n"),
      );

      const result = spawnSync(TSX_BIN, [fixtureFile], { encoding: "utf8", timeout: 10_000 });
      return { status: result.status, stderr: result.stderr };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("a genuinely unhandled, unawaited rejection is caught by the handler and exits 70", () => {
    const { status, stderr } = runFixture(
      [
        "setImmediate(() => {",
        '  Promise.reject(new Error("fixture unhandled rejection"));',
        "});",
      ].join("\n"),
    );

    expect(status).toBe(70);
    expect(stderr.trim()).toBe("knowhow-axi: an unexpected internal error occurred");
    expect(stderr).not.toMatch(/fixture unhandled rejection/);
  });

  it("a genuinely uncaught, asynchronously-thrown exception is caught by the handler and exits 70", () => {
    const { status, stderr } = runFixture(
      ["setImmediate(() => {", '  throw new Error("fixture uncaught exception");', "});"].join("\n"),
    );

    expect(status).toBe(70);
    expect(stderr.trim()).toBe("knowhow-axi: an unexpected internal error occurred");
    expect(stderr).not.toMatch(/fixture uncaught exception/);
  });
});

describe("dispatch - search --repo and the notes subcommands", () => {
  it("passes --repo through to search, and rejects it on fetch and with an invalid slug", async () => {
    let received: unknown;
    const deps = baseDeps({
      commands: {
        search: async (args) => {
          received = args;
          return { exitCode: 0 };
        },
        fetch: () => Promise.reject(new Error("not called")),
        related: () => Promise.reject(new Error("not called")),
        setup: () => Promise.reject(new Error("not called")),
      },
    });
    await dispatch(["search", "q", "--repo", "acme/pay"], deps);
    expect(received).toEqual({ query: "q", repo: "acme/pay" });
    expect((await dispatch(["fetch", "doc:1", "--repo", "acme/pay"], deps)).exitCode).toBe(64);
    expect((await dispatch(["search", "q", "--repo", "Bad Slug"], deps)).exitCode).toBe(64);
  });

  it("routes remember/forget/notes with parsed args, flags and the notes env", async () => {
    const seen: Record<string, unknown> = {};
    const deps = baseDeps({
      env: { KNOWHOW_NOTES_URL: "https://n.example", KNOWHOW_NOTES_KEY: "knk_x" },
      notes: {
        ...baseDeps().notes,
        remember: async (args, d, o) => ((seen.remember = { args, flags: d.config.flags, env: d.config.env, o }), { exitCode: 0 }),
        forget: async (args) => ((seen.forget = args), { exitCode: 0 }),
        notes: async (args) => ((seen.notes = args), { exitCode: 0 }),
      },
    });
    await dispatch(["remember", "k", "--title", "T", "--body", "B", "--notes-url", "https://o.example", "--json"], deps);
    await dispatch(["forget", "k"], deps);
    await dispatch(["notes", "--team"], deps);
    expect(seen.remember).toMatchObject({
      args: { key: "k", title: "T", body: { kind: "inline", text: "B" } },
      flags: { notesUrl: "https://o.example" },
      env: { KNOWHOW_NOTES_KEY: "knk_x" },
      o: { json: true },
    });
    expect(seen.forget).toEqual({ key: "k" });
    expect(seen.notes).toMatchObject({ team: true });
  });

  it("an unknown flag or missing argument on a notes command is exit 64 before any command runs", async () => {
    const deps = baseDeps();
    for (const argv of [["remember", "k", "--title", "T", "--body", "B", "--nope"], ["remember", "k", "--body", "B"], ["forget"], ["notes", "--nope"]]) {
      const r = await dispatch(argv, deps);
      expect(r.exitCode).toBe(64);
      expect(r.stderr).toMatch(/^knowhow-axi: /);
    }
  });

  it("--help on each notes command prints its own help", async () => {
    for (const sub of ["remember", "forget", "notes"]) {
      const r = await dispatch([sub, "--help"], baseDeps());
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain(`knowhow-axi ${sub}`);
    }
  });

  it("a thrown error from a notes command is the generic exit 70", async () => {
    const deps = baseDeps({ notes: { ...baseDeps().notes, forget: () => Promise.reject(new Error("secret knk_x")) } });
    const r = await dispatch(["forget", "k"], deps);
    expect(r).toEqual({ exitCode: 70, stderr: "knowhow-axi: an unexpected internal error occurred" });
  });
});

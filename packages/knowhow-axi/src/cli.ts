/* eslint-disable no-unused-vars, security/detect-non-literal-fs-filename -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The composition root (docs/plans/plan-deliver-axi-cli.md Phase 1 step 14,
// architecture rule 5) — the ONE file in this package allowed to call
// `process.exit`/write to the real `process.stdout`/`stderr`. Uses Node's
// built-in `util.parseArgs` (no third-party CLI framework) to dispatch onto
// the three `app/*-command.ts` `execute()` functions, then emits the
// returned `stdout`/`stderr` and exits with the returned code.
//
// Split the same way `apps/server/src/tooling/wiki-admin-cli.ts` splits
// itself: `dispatch(argv, deps)` is the actual NEW LOGIC (flag/subcommand
// parsing, routing, the top-level try/catch around each command's
// execution) and is fully unit-testable with faked `deps` — no real
// `process.exit`, no real env/argv reads. `main()` below is pure
// composition + I/O wiring, guarded by the same `isEntryPoint` check
// `wiki-admin-cli.ts` uses, so importing this module (as `cli.test.ts` does)
// never itself triggers a real process exit or registers the process-level
// fatal-error handlers.
//
// `installFatalErrorHandlers` is exported separately so it can be exercised
// in genuine isolation: a real, unhandled asynchronous rejection/exception
// reaching `process.on("uncaughtException"/"unhandledRejection")` can only
// be proven by actually triggering one, and doing that inside this same
// process (e.g. the vitest worker running `cli.test.ts`) would either crash
// the test run or require dodging vitest's own unhandled-rejection
// reporting — so `cli.test.ts` proves this handler by spawning a real child
// process that imports this file, calls `installFatalErrorHandlers()`, and
// deliberately schedules an unhandled rejection/exception outside any
// awaited call chain (`setImmediate`).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";

// Every command module below is imported type-only at the top level —
// `main()`'s own `buildCliDeps` dynamically `import()`s the actual
// `execute`/`createMcpClient` values it needs, per subcommand, so a `setup`
// invocation (which "never talks to mcp-server/ at all" — see
// `setup-command.ts`'s own header comment) never pays the cost of loading
// `@modelcontextprotocol/sdk`/`@toon-format/toon` transitively through
// search/fetch/related-command.ts and adapters/mcp-client.ts, working
// against this package's own sub-200ms cold-start NFR (code-review finding).
// `import type` is erased at compile time, so these carry no runtime module
// load at all.
import type { RenderOptions, SearchArgs, SearchCommandDeps } from "./app/search-command.js";
import type { FetchArgs, FetchCommandDeps } from "./app/fetch-command.js";
import type { RelatedArgs, RelatedCommandDeps } from "./app/related-command.js";
import type { SetupArgs, SetupCommandDeps } from "./app/setup-command.js";
import type { InstallAction } from "./app/install-command.js";
import type { McpClientPort } from "./adapters/mcp-client.js";
import type { NotesClientPort } from "./adapters/notes-client.js";
import { parseNotesCommand, type NotesFlags, type ParsedNotesCommand } from "./app/notes-args.js";
import { parseProposalsCommand, type ParsedProposalsCommand } from "./app/proposals-args.js";
import type { ProposalsArgs, ProposeArgs } from "./app/proposals-commands.js";
import type { ForgetArgs, NotesArgs, NotesCommandDeps, NotesRenderOptions, RememberArgs } from "./app/notes-commands.js";
import { noteScopeFor } from "./domain/note-scope.js";
import type { NotesConfigEnv, ResolvedNotesConfig } from "./domain/notes-config.js";
import { exitCodeFor } from "./domain/exit-codes.js";
import { TOP_LEVEL_HELP, helpTextFor } from "./domain/help-text.js";
import type { ConfigEnv, ConfigFlags, ResolvedConfig } from "./domain/config.js";

const KNOWN_SUBCOMMANDS = ["search", "fetch", "related", "setup", "remember", "forget", "notes", "propose", "proposals", "install", "uninstall", "status", "hook"] as const;
type Subcommand = (typeof KNOWN_SUBCOMMANDS)[number];

function isKnownSubcommand(value: string): value is Subcommand {
  return (KNOWN_SUBCOMMANDS as readonly string[]).includes(value);
}

const GLOBAL_OPTIONS = {
  "mcp-url": { type: "string" },
  "timeout-ms": { type: "string" },
  json: { type: "boolean" },
  full: { type: "boolean" },
  "full-context": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const SEARCH_OPTIONS = {
  ...GLOBAL_OPTIONS,
  repo: { type: "string" },
} as const;

const RELATED_OPTIONS = {
  ...GLOBAL_OPTIONS,
  "entity-type": { type: "string" },
  depth: { type: "string" },
  "rel-filter": { type: "string", multiple: true },
} as const;

// `setup` never talks to `mcp-server/` — no `--mcp-url`/`--timeout-ms`/
// `--json`/`--full`/`--full-context`, just its own `--write`.
const SETUP_OPTIONS = {
  write: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const INSTALL_OPTIONS = {
  "mcp-url": { type: "string" },
  "skills-url": { type: "string" },
  "skill-file": { type: "string" },
  "save-nudge": { type: "boolean" },
  capture: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export interface InstallFlags {
  mcpUrl?: string;
  skillsUrl?: string;
  skillFile?: string;
  saveNudge?: boolean;
  capture?: boolean;
}

interface ParsedInstallCommand {
  subcommand: "install" | "uninstall" | "status";
  agent: string;
  flags: InstallFlags;
}

type HookEvent = "session-start" | "user-prompt" | "stop" | "capture-stop" | "cursor-session-start";
const HOOK_EVENTS: readonly string[] = ["session-start", "user-prompt", "stop", "capture-stop", "cursor-session-start"];

interface ParsedHookCommand {
  subcommand: "hook";
  event: HookEvent;
}

interface ParsedQueryCommand {
  subcommand: "search" | "fetch" | "related";
  positional: string;
  flags: ConfigFlags;
  renderOptions: RenderOptions;
  repo?: string;
  entityType?: string;
  depth?: number;
  relFilter?: string[];
}

interface ParsedSetupCommand {
  subcommand: "setup";
  write?: string;
}

type ParsedCommand = ParsedQueryCommand | ParsedSetupCommand | ParsedNotesCommand | ParsedProposalsCommand | ParsedInstallCommand | ParsedHookCommand;

function renderOptionsFrom(values: { json?: boolean; full?: boolean; "full-context"?: boolean }): RenderOptions {
  return { json: values.json, full: values.full, fullContext: values["full-context"] };
}

type ParseResult =
  | { kind: "command"; value: ParsedCommand }
  | { kind: "help"; text: string }
  | { kind: "error"; message: string };

function parseSetupCommand(rest: string[]): ParseResult {
  const parsed = parseArgs({ args: rest, options: SETUP_OPTIONS, allowPositionals: true, strict: true });
  if (parsed.values.help) {
    return { kind: "help", text: helpTextFor("setup") };
  }
  return { kind: "command", value: { subcommand: "setup", write: parsed.values.write } };
}

function parseInstallCommand(subcommand: InstallAction, rest: string[]): ParseResult {
  const parsed = parseArgs({ args: rest, options: INSTALL_OPTIONS, allowPositionals: true, strict: true });
  if (parsed.values.help) {
    return { kind: "help", text: helpTextFor(subcommand) };
  }
  const [agent] = parsed.positionals;
  if (agent === undefined) {
    return { kind: "error", message: `knowhow-axi: "${subcommand}" requires an agent (claude-code, cursor, codex, opencode, all)` };
  }
  const v = parsed.values;
  return { kind: "command", value: { subcommand, agent, flags: { mcpUrl: v["mcp-url"], skillsUrl: v["skills-url"], skillFile: v["skill-file"], saveNudge: v["save-nudge"], capture: v.capture } } };
}

function parseHookCommand(rest: string[]): ParseResult {
  if (rest[0] === "--help" || rest[0] === "-h") {
    return { kind: "help", text: helpTextFor("hook") };
  }
  if (rest[0] === undefined || !HOOK_EVENTS.includes(rest[0])) {
    return { kind: "error", message: 'knowhow-axi: "hook" requires an event (session-start, user-prompt, stop, capture-stop, cursor-session-start)' };
  }
  return { kind: "command", value: { subcommand: "hook", event: rest[0] as HookEvent } };
}

function parseRelatedDepth(depthRaw: string | undefined): { kind: "ok"; depth: number | undefined } | { kind: "error"; message: string } {
  if (depthRaw === undefined) {
    return { kind: "ok", depth: undefined };
  }
  const parsedDepth = Number(depthRaw);
  if (Number.isNaN(parsedDepth)) {
    return { kind: "error", message: `knowhow-axi: "--depth" must be a number, got "${depthRaw}"` };
  }
  return { kind: "ok", depth: parsedDepth };
}

function parseRelatedCommand(rest: string[]): ParseResult {
  const parsed = parseArgs({ args: rest, options: RELATED_OPTIONS, allowPositionals: true, strict: true });
  if (parsed.values.help) {
    return { kind: "help", text: helpTextFor("related") };
  }
  const [positional] = parsed.positionals;
  if (positional === undefined) {
    return { kind: "error", message: 'knowhow-axi: "related" requires an argument' };
  }

  const depthResult = parseRelatedDepth(parsed.values.depth);
  if (depthResult.kind === "error") {
    return { kind: "error", message: depthResult.message };
  }

  return {
    kind: "command",
    value: {
      subcommand: "related",
      positional,
      flags: { mcpUrl: parsed.values["mcp-url"], timeoutMs: parsed.values["timeout-ms"] },
      renderOptions: renderOptionsFrom(parsed.values),
      entityType: parsed.values["entity-type"],
      depth: depthResult.depth,
      relFilter: parsed.values["rel-filter"],
    },
  };
}

function parseSearchOrFetchCommand(subcommand: "search" | "fetch", rest: string[]): ParseResult {
  // `--repo` belongs to search only; `fetch` keeps strict rejection of it.
  const parsed = parseArgs({ args: rest, options: subcommand === "search" ? SEARCH_OPTIONS : GLOBAL_OPTIONS, allowPositionals: true, strict: true });
  const repo = (parsed.values as { repo?: string }).repo;
  if (repo !== undefined && noteScopeFor(repo) === undefined) {
    return { kind: "error", message: `knowhow-axi: "--repo" must be a lowercase slug such as org/repo, got "${repo}"` };
  }
  if (parsed.values.help) {
    return { kind: "help", text: helpTextFor(subcommand) };
  }
  const [positional] = parsed.positionals;
  if (positional === undefined) {
    return { kind: "error", message: `knowhow-axi: "${subcommand}" requires an argument` };
  }

  const flags: ConfigFlags = { mcpUrl: parsed.values["mcp-url"], timeoutMs: parsed.values["timeout-ms"] };
  return { kind: "command", value: { subcommand, positional, flags, renderOptions: renderOptionsFrom(parsed.values), repo } };
}

function parseKnownSubcommand(subcommand: Subcommand, rest: string[]): ParseResult {
  if (subcommand === "setup") {
    return parseSetupCommand(rest);
  }
  if (subcommand === "install" || subcommand === "uninstall" || subcommand === "status") {
    return parseInstallCommand(subcommand, rest);
  }
  if (subcommand === "hook") {
    return parseHookCommand(rest);
  }
  if (subcommand === "related") {
    return parseRelatedCommand(rest);
  }
  if (subcommand === "remember" || subcommand === "forget" || subcommand === "notes") {
    return parseNotesCommand(subcommand, rest);
  }
  if (subcommand === "propose" || subcommand === "proposals") {
    return parseProposalsCommand(subcommand, rest);
  }
  return parseSearchOrFetchCommand(subcommand, rest);
}

/**
 * `--help`/`-h` (R10.1/R10.2, Phase 3) short-circuits before any config/
 * mcp-client work — `knowhow-axi --help` (no known subcommand) prints
 * `TOP_LEVEL_HELP`; `knowhow-axi <subcommand> --help` prints that
 * subcommand's own help text. Checked ahead of the "unrecognized command"
 * branch (top-level) and after the subcommand's own `parseArgs` call, before
 * the required-positional check (subcommand-level) — so `knowhow-axi search
 * --help` (no query) still shows help instead of a usage error. Per-
 * subcommand parsing lives in the parse* helpers above so this function is a
 * thin dispatcher (SonarQube S3776).
 */
function parseCliArgs(argv: string[]): ParseResult {
  const [subcommandRaw, ...rest] = argv;

  if (subcommandRaw === "--help" || subcommandRaw === "-h") {
    return { kind: "help", text: TOP_LEVEL_HELP };
  }

  if (subcommandRaw === undefined || !isKnownSubcommand(subcommandRaw)) {
    return {
      kind: "error",
      message: `knowhow-axi: unrecognized command "${subcommandRaw ?? ""}" (expected one of: ${KNOWN_SUBCOMMANDS.join(", ")})`,
    };
  }

  try {
    return parseKnownSubcommand(subcommandRaw, rest);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { kind: "error", message: `knowhow-axi: ${message}` };
  }
}

export interface CliCommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface CliDeps {
  commands: {
    search: (args: SearchArgs, deps: SearchCommandDeps, options: RenderOptions) => Promise<CliCommandResult>;
    fetch: (args: FetchArgs, deps: FetchCommandDeps, options: RenderOptions) => Promise<CliCommandResult>;
    related: (args: RelatedArgs, deps: RelatedCommandDeps, options: RenderOptions) => Promise<CliCommandResult>;
    setup: (args: SetupArgs, deps: SetupCommandDeps) => Promise<CliCommandResult>;
  };
  mcpClient: (config: ResolvedConfig) => McpClientPort;
  /** install/uninstall/status and the SessionStart hook; real wiring in `buildAgentCliDeps`, faked in tests. */
  agent?: {
    install: (action: InstallAction, agent: string, flags: InstallFlags) => Promise<CliCommandResult>;
    hook: (event: HookEvent) => Promise<CliCommandResult>;
  };
  /** remember/forget/notes and the I/O they need; real wiring in `buildNotesCliDeps`, faked in tests. */
  notes: {
    remember: (args: RememberArgs, deps: NotesCommandDeps, options: NotesRenderOptions) => Promise<CliCommandResult>;
    forget: (args: ForgetArgs, deps: NotesCommandDeps, options: NotesRenderOptions) => Promise<CliCommandResult>;
    notes: (args: NotesArgs, deps: NotesCommandDeps, options: NotesRenderOptions) => Promise<CliCommandResult>;
    runtime: Pick<NotesCommandDeps, "notesClient" | "readStdin" | "readFile" | "gitHead">;
  };
  /** propose/proposals and the local queue they need; real wiring in `buildProposalsCliDeps`, faked in tests. */
  proposals?: {
    propose: (args: ProposeArgs, options: NotesRenderOptions) => Promise<CliCommandResult>;
    proposals: (args: ProposalsArgs, flags: NotesFlags, options: NotesRenderOptions) => Promise<CliCommandResult>;
  };
  env: ConfigEnv & NotesConfigEnv;
}

const GENERIC_FATAL_STDERR_MESSAGE = "knowhow-axi: an unexpected internal error occurred";

async function runCommand(parsed: ParsedCommand, deps: CliDeps): Promise<CliCommandResult> {
  if (parsed.subcommand === "install" || parsed.subcommand === "uninstall" || parsed.subcommand === "status") {
    if (deps.agent === undefined) throw new Error("agent deps missing");
    return deps.agent.install(parsed.subcommand, parsed.agent, parsed.flags);
  }
  if (parsed.subcommand === "hook") {
    if (deps.agent === undefined) throw new Error("agent deps missing");
    return deps.agent.hook(parsed.event);
  }
  if (parsed.subcommand === "propose" || parsed.subcommand === "proposals") {
    if (deps.proposals === undefined) throw new Error("proposals deps missing");
    return parsed.subcommand === "propose" ? deps.proposals.propose(parsed.args, parsed.options) : deps.proposals.proposals(parsed.args, parsed.flags, parsed.options);
  }
  if (parsed.subcommand === "setup") {
    return deps.commands.setup({ write: parsed.write }, {});
  }

  if (parsed.subcommand === "remember" || parsed.subcommand === "forget" || parsed.subcommand === "notes") {
    const notesDeps: NotesCommandDeps = { ...deps.notes.runtime, mcpClient: deps.mcpClient, config: { flags: parsed.flags, env: deps.env } };
    if (parsed.subcommand === "remember") return deps.notes.remember(parsed.args, notesDeps, parsed.options);
    if (parsed.subcommand === "forget") return deps.notes.forget(parsed.args, notesDeps, parsed.options);
    return deps.notes.notes(parsed.args, notesDeps, parsed.options);
  }

  const config = { flags: parsed.flags, env: deps.env };

  switch (parsed.subcommand) {
    case "search":
      return deps.commands.search({ query: parsed.positional, repo: parsed.repo }, { mcpClient: deps.mcpClient, config }, parsed.renderOptions);
    case "fetch":
      return deps.commands.fetch({ ref: parsed.positional }, { mcpClient: deps.mcpClient, config }, parsed.renderOptions);
    case "related":
      return deps.commands.related(
        {
          entityRef: parsed.positional,
          entityType: parsed.entityType,
          depth: parsed.depth,
          relFilter: parsed.relFilter,
        },
        { mcpClient: deps.mcpClient, config },
        parsed.renderOptions,
      );
  }
}

/**
 * Parses `argv` and dispatches onto the matching `app/*-command.ts`
 * `execute()` function. An unrecognized flag or an unrecognized subcommand
 * name each resolve to exit `64` before any command function is ever
 * called. Any error escaping a command function's own typed-error handling
 * is caught here and mapped to exit `70` with a generic, non-stack-trace
 * message — never calls `process.exit` or touches the real
 * `process.stdout`/`stderr` itself, so this stays unit-testable with faked
 * `deps`.
 */
export async function dispatch(argv: string[], deps: CliDeps): Promise<CliCommandResult> {
  const parsed = parseCliArgs(argv);
  // The SessionStart hook is fail-open: no usage error, help text or internal error may reach the session.
  if (argv[0] === "hook" && parsed.kind !== "help") {
    if (parsed.kind === "error") return { exitCode: 0 };
    try {
      return await runCommand(parsed.value, deps);
    } catch {
      return { exitCode: 0 };
    }
  }
  if (parsed.kind === "help") {
    return { exitCode: exitCodeFor("SUCCESS"), stdout: parsed.text };
  }
  if (parsed.kind === "error") {
    return { exitCode: exitCodeFor("USAGE_ERROR"), stderr: parsed.message };
  }

  try {
    return await runCommand(parsed.value, deps);
  } catch {
    return { exitCode: exitCodeFor("INTERNAL_ERROR"), stderr: GENERIC_FATAL_STDERR_MESSAGE };
  }
}

function handleFatalError(): void {
  if (process.argv[2] === "hook") process.exit(0);
  process.stderr.write(`${GENERIC_FATAL_STDERR_MESSAGE}\n`);
  process.exit(exitCodeFor("INTERNAL_ERROR"));
}

/**
 * Registers the process-level safety net for a genuinely asynchronous,
 * unawaited error that `dispatch`'s own try/catch cannot see — closes the
 * gap where Node's own default uncaught-exception behavior would print a
 * raw stack trace and exit `1` (colliding with this CLI's own `1 =
 * NOT_FOUND`). Exported (not auto-run at module-import time) so it's only
 * ever installed once, by `main()` below, on the real running CLI process —
 * never merely by importing this module, which would otherwise make every
 * test file that imports `dispatch` also register global process handlers
 * on the test runner's own process.
 */
export function installFatalErrorHandlers(): void {
  process.on("uncaughtException", handleFatalError);
  process.on("unhandledRejection", handleFatalError);
}

function readEnv(): ConfigEnv & NotesConfigEnv {
  return {
    KNOWHOW_MCP_URL: process.env.KNOWHOW_MCP_URL,
    KNOWHOW_AXI_TIMEOUT_MS: process.env.KNOWHOW_AXI_TIMEOUT_MS,
    KNOWHOW_API_KEY: process.env.KNOWHOW_API_KEY,
    KNOWHOW_SKILLS_URL: process.env.KNOWHOW_SKILLS_URL,
    KNOWHOW_NOTES_URL: process.env.KNOWHOW_NOTES_URL,
    KNOWHOW_NOTES_KEY: process.env.KNOWHOW_NOTES_KEY,
  };
}

function unreachableCommand(name: string): () => Promise<CliCommandResult> {
  return () => Promise.reject(new Error(`knowhow-axi: internal error — ${name} is unreachable from a "setup" invocation`));
}

const UNREACHABLE_NOTES: CliDeps["notes"] = {
  remember: unreachableCommand("remember"),
  forget: unreachableCommand("forget"),
  notes: unreachableCommand("notes"),
  runtime: {
    notesClient: () => {
      throw new Error("knowhow-axi: internal error — notesClient is unreachable from this invocation");
    },
    readStdin: () => Promise.reject(new Error("knowhow-axi: internal error — readStdin is unreachable")),
    readFile: () => {
      throw new Error("knowhow-axi: internal error — readFile is unreachable from this invocation");
    },
    gitHead: () => Promise.reject(new Error("knowhow-axi: internal error — gitHead is unreachable")),
  },
};

/**
 * `setup` never talks to `mcp-server/` at all (see `setup-command.ts`'s own
 * header comment) — dynamically importing only `setup-command.js` here, and
 * never search/fetch/related-command.ts or adapters/mcp-client.ts, avoids
 * pulling `@modelcontextprotocol/sdk`/`@toon-format/toon` into a `setup`
 * invocation's module graph at all. The other three `commands` slots are
 * genuinely unreachable — `runCommand` only ever calls the slot matching the
 * parsed subcommand, and `parseCliArgs` can only produce `subcommand:
 * "setup"` here — so they're thin throwing stubs, not real wiring.
 */
async function buildSetupOnlyCliDeps(): Promise<CliDeps> {
  const { execute: executeSetup } = await import("./app/setup-command.js");
  return {
    commands: { search: unreachableCommand("search"), fetch: unreachableCommand("fetch"), related: unreachableCommand("related"), setup: executeSetup },
    mcpClient: () => {
      throw new Error('knowhow-axi: internal error — mcpClient is unreachable from a "setup" invocation');
    },
    notes: UNREACHABLE_NOTES,
    env: readEnv(),
  };
}

async function buildQueryCliDeps(): Promise<CliDeps> {
  const [{ execute: executeSearch }, { execute: executeFetch }, { execute: executeRelated }, { execute: executeSetup }, { createMcpClient }] =
    await Promise.all([
      import("./app/search-command.js"),
      import("./app/fetch-command.js"),
      import("./app/related-command.js"),
      import("./app/setup-command.js"),
      import("./adapters/mcp-client.js"),
    ]);
  return {
    commands: { search: executeSearch, fetch: executeFetch, related: executeRelated, setup: executeSetup },
    mcpClient: createMcpClient,
    notes: UNREACHABLE_NOTES,
    env: readEnv(),
  };
}

async function readStdin(): Promise<string> {
  // No prompts (AXI): an interactive terminal is treated as empty input rather than waiting on the user.
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * remember/forget/notes load neither the MCP SDK nor the search/fetch/related commands. The MCP client is
 * only imported if `remember` actually runs its similar-note check (R27).
 */
async function buildNotesCliDeps(): Promise<CliDeps> {
  const [{ executeRemember, executeForget, executeNotes }, { createNotesClient }, { gitHead }] = await Promise.all([
    import("./app/notes-commands.js"),
    import("./adapters/notes-client.js"),
    import("./adapters/git-head.js"),
  ]);
  return {
    commands: { search: unreachableCommand("search"), fetch: unreachableCommand("fetch"), related: unreachableCommand("related"), setup: unreachableCommand("setup") },
    mcpClient: (config) => ({
      callTool: async (name, args) => (await import("./adapters/mcp-client.js")).createMcpClient(config).callTool(name, args),
    }),
    notes: {
      remember: executeRemember,
      forget: executeForget,
      notes: executeNotes,
      runtime: {
        notesClient: (config: ResolvedNotesConfig): NotesClientPort => createNotesClient(config),
        readStdin,
        readFile: (path) => readFileSync(path, "utf8"),
        gitHead: () => gitHead(),
      },
    },
    env: readEnv(),
  };
}

/** propose/proposals: the local queue only; the notes client and MCP client load lazily and only after a human confirms `accept`. */
async function buildProposalsCliDeps(): Promise<CliDeps> {
  const [{ executePropose, executeProposals }, { createProposalStore }, { createNotesClient }, { gitHead }, { randomBytes }] = await Promise.all([
    import("./app/proposals-commands.js"),
    import("./adapters/proposal-store.js"),
    import("./adapters/notes-client.js"),
    import("./adapters/git-head.js"),
    import("node:crypto"),
  ]);
  const env = readEnv();
  const human = {
    interactive: (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: async (prompt: string): Promise<string> => {
      const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
  };
  const base = { human, store: createProposalStore(), now: Date.now, newId: () => randomBytes(4).toString("hex"), readStdin };
  const notesFor = (flags: NotesFlags) => (): NotesCommandDeps => ({
    notesClient: (config: ResolvedNotesConfig): NotesClientPort => createNotesClient(config),
    readStdin,
    readFile: (path) => readFileSync(path, "utf8"),
    gitHead: () => gitHead(),
    mcpClient: (config) => ({ callTool: async (name, args) => (await import("./adapters/mcp-client.js")).createMcpClient(config).callTool(name, args) }),
    config: { flags, env },
  });
  return {
    commands: { search: unreachableCommand("search"), fetch: unreachableCommand("fetch"), related: unreachableCommand("related"), setup: unreachableCommand("setup") },
    mcpClient: () => {
      throw new Error("knowhow-axi: internal error — mcpClient is unreachable from this invocation");
    },
    notes: UNREACHABLE_NOTES,
    proposals: {
      propose: (args, options) => executePropose(args, { ...base, notes: notesFor({}) }, options),
      proposals: (args, flags, options) => executeProposals(args, { ...base, notes: notesFor(flags) }, options),
    },
    env,
  };
}

/**
 * install/uninstall/status/hook never need the MCP SDK except the hook's own search, which is imported only when
 * the hook actually reaches it (cold start: most SessionStart runs have no repo and exit before any network).
 */
async function buildAgentCliDeps(): Promise<CliDeps> {
  const env = readEnv();
  const [{ execute: executeInstall }, { execute: executeHook }, { createHookState }, { buildTargets }, { createAgentFs }, { createClaudeCli }, { createSkillSource }, { gitRemote }] = await Promise.all([
    import("./app/install-command.js"),
    import("./app/hook-command.js"),
    import("./adapters/hook-state.js"),
    import("./app/agents/index.js"),
    import("./adapters/agent-fs.js"),
    import("./adapters/claude-cli.js"),
    import("./adapters/skill-source.js"),
    import("./adapters/git-remote.js"),
  ]);
  return {
    commands: { search: unreachableCommand("search"), fetch: unreachableCommand("fetch"), related: unreachableCommand("related"), setup: unreachableCommand("setup") },
    mcpClient: () => {
      throw new Error("knowhow-axi: internal error — mcpClient is unreachable from this invocation");
    },
    agent: {
      install: (action, agent, flags) =>
        executeInstall(
          { action, agent, saveNudge: flags.saveNudge, capture: flags.capture },
          {
            home: homedir(),
            fs: createAgentFs(),
            claude: createClaudeCli(),
            targets: buildTargets({ home: homedir(), fs: createAgentFs(), codex: createClaudeCli("codex"), opencode: createClaudeCli("opencode"), codexHome: process.env.CODEX_HOME || undefined }),
            skill: createSkillSource({ file: flags.skillFile, url: flags.skillsUrl ?? env.KNOWHOW_SKILLS_URL }),
            config: { flags: { mcpUrl: flags.mcpUrl }, env },
          },
        ),
      hook: (event) =>
        executeHook(
          {
            readStdin,
            gitRemote,
            env,
            state: createHookState(),
            proposalCount: async () => (await import("./adapters/proposal-store.js")).pendingCount(),
            mcpClient: (config) => ({
              callTool: async (name, args) => (await import("./adapters/mcp-client.js")).createMcpClient(config).callTool(name, args),
            }),
          },
          event,
        ),
    },
    notes: UNREACHABLE_NOTES,
    env,
  };
}

/**
 * `subcommandHint` is `argv[0]` — not yet validated/parsed (that's
 * `parseCliArgs`'s job, run later by `dispatch`), just enough to decide
 * which modules `main()` needs to load before it can build `CliDeps`. Any
 * value other than exactly `"setup"` (including an unrecognized subcommand,
 * `--help`, or nothing at all) takes the eager path — `dispatch` itself
 * still does the real validation and never calls a command function for an
 * invalid invocation.
 */
function buildCliDeps(subcommandHint: string | undefined): Promise<CliDeps> {
  if (subcommandHint === "setup") return buildSetupOnlyCliDeps();
  if (subcommandHint === "install" || subcommandHint === "uninstall" || subcommandHint === "status" || subcommandHint === "hook") return buildAgentCliDeps();
  if (subcommandHint === "propose" || subcommandHint === "proposals") return buildProposalsCliDeps();
  if (subcommandHint === "remember" || subcommandHint === "forget" || subcommandHint === "notes") return buildNotesCliDeps();
  return buildQueryCliDeps();
}

/**
 * Exported (Phase 5, `scripts/build-binary.ts`) purely so the SEA build's
 * synthetic entry stub can invoke real startup without relying on
 * `isEntryPoint` below — esbuild's CJS output empties `import.meta` (`{}`),
 * so `import.meta.url === file://${process.argv[1]}` is always false once
 * this file is bundled as a CJS dependency rather than run directly via
 * `tsx`/`node`'s own ESM loader. Calling this directly from a small
 * generated entry file sidesteps that self-check entirely, instead of a
 * fragile post-bundle text patch or reimplementing this function's own
 * logic a second time. Not called by anything else — `main()`'s own
 * `isEntryPoint`-gated invocation below still covers the normal `tsx
 * src/cli.ts`/published `bin` entry path unchanged.
 */
export async function main(): Promise<void> {
  installFatalErrorHandlers();

  const argv = process.argv.slice(2);
  const result = await dispatch(argv, await buildCliDeps(argv[0]));
  if (result.stdout !== undefined) {
    process.stdout.write(`${result.stdout}\n`);
  }
  if (result.stderr !== undefined) {
    process.stderr.write(`${result.stderr}\n`);
  }
  process.exit(result.exitCode);
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  void main();
}

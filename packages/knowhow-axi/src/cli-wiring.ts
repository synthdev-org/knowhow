/* eslint-disable no-unused-vars, security/detect-non-literal-fs-filename -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Real per-subcommand `CliDeps` wiring, split out of cli.ts (file-size). Everything heavy is dynamically
// import()ed so each invocation loads only what it needs (cold-start NFR; see cold-start-imports.test.ts).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import type { CliCommandResult, CliDeps } from "./cli.js";
import type { NotesClientPort } from "./adapters/notes-client.js";
import type { NotesFlags } from "./app/notes-args.js";
import type { NotesCommandDeps } from "./app/notes-commands.js";
import type { ConfigEnv } from "./domain/config.js";
import type { NotesConfigEnv, ResolvedNotesConfig } from "./domain/notes-config.js";

export function readEnv(): ConfigEnv & NotesConfigEnv {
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
export async function buildSetupOnlyCliDeps(): Promise<CliDeps> {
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

export async function buildQueryCliDeps(): Promise<CliDeps> {
  const [{ execute: executeSearch }, { execute: executeFetch }, { execute: executeRelated }, { execute: executeSources }, { execute: executeSetup }, { createMcpClient }] =
    await Promise.all([
      import("./app/search-command.js"),
      import("./app/fetch-command.js"),
      import("./app/related-command.js"),
      import("./app/sources-command.js"),
      import("./app/setup-command.js"),
      import("./adapters/mcp-client.js"),
    ]);
  return {
    commands: { search: executeSearch, fetch: executeFetch, related: executeRelated, sources: executeSources, setup: executeSetup },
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
export async function buildNotesCliDeps(): Promise<CliDeps> {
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
export async function buildProposalsCliDeps(): Promise<CliDeps> {
  const [{ executePropose, executeProposals }, { createProposalStore }, { createNotesClient }, { gitHead }, { randomBytes }] = await Promise.all([
    import("./app/proposals-commands.js"),
    import("./adapters/proposal-store.js"),
    import("./adapters/notes-client.js"),
    import("./adapters/git-head.js"),
    import("node:crypto"),
  ]);
  const env = readEnv();
  const human = {
    interactive: (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY),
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
export async function buildAgentCliDeps(): Promise<CliDeps> {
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
            targets: buildTargets({ home: homedir(), fs: createAgentFs(), codex: createClaudeCli("codex"), opencode: createClaudeCli("opencode"), codexHome: process.env.CODEX_HOME === "" ? undefined : process.env.CODEX_HOME }),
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

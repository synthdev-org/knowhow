// Real startup wiring of `remember`/`forget`/`notes` (buildNotesCliDeps in cli.ts): which adapters back which
// NotesCommandDeps port. The command bodies and adapters are replaced; only the composition under test is real.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captured: { deps?: any; args?: any } = {};
const createNotesClient = vi.fn((config: unknown) => ({ client: config }));
const gitHead = vi.fn(async () => "abc1234");
const createMcpClient = vi.fn((config: unknown) => ({ callTool: async (name: string) => ({ name, config }) }));

vi.mock("./app/notes-commands.js", () => ({
  executeRemember: vi.fn(async () => ({ exitCode: 0, stdout: "remembered" })),
  executeForget: vi.fn(async () => ({ exitCode: 0, stdout: "forgot" })),
  executeNotes: vi.fn(async (args: unknown, deps: unknown) => {
    captured.args = args;
    captured.deps = deps;
    return { exitCode: 0, stdout: "listed" };
  }),
}));
vi.mock("./adapters/notes-client.js", () => ({ createNotesClient }));
vi.mock("./adapters/git-head.js", () => ({ gitHead }));
vi.mock("./adapters/mcp-client.js", () => ({ createMcpClient }));

describe("cli startup wiring for notes subcommands", () => {
  const argv = process.argv;
  let stdout: string[];

  beforeEach(() => {
    captured.deps = undefined;
    stdout = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (stdout.push(String(chunk)), true));
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });

  async function runNotes(): Promise<void> {
    process.argv = ["node", "knowhow-axi", "notes"];
    const { main } = await import("./cli.js");
    await main();
  }

  it("runs the notes command and exits with its result", async () => {
    await runNotes();
    expect(stdout.join("")).toContain("listed");
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("backs the notes client, git head and file reads with the real adapters", async () => {
    await runNotes();
    const { deps } = captured;
    const config = { url: "http://x", key: "knk_x" };
    expect(deps.notesClient(config)).toEqual({ client: config });
    expect(createNotesClient).toHaveBeenCalledWith(config);
    await expect(deps.gitHead()).resolves.toBe("abc1234");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "axi-wiring-")), "body.md");
    writeFileSync(file, "from file");
    expect(deps.readFile(file)).toBe("from file");
  });

  it("loads the MCP client lazily, only when the similar-note check asks for it", async () => {
    await runNotes();
    expect(createMcpClient).not.toHaveBeenCalled();
    const result = await captured.deps.mcpClient({ url: "u" }).callTool("knowhow_search", {});
    expect(createMcpClient).toHaveBeenCalledWith({ url: "u" });
    expect(result).toMatchObject({ name: "knowhow_search" });
  });

  it("reads stdin as empty on an interactive terminal instead of waiting", async () => {
    const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      await runNotes();
      await expect(captured.deps.readStdin()).resolves.toBe("");
    } finally {
      if (original) Object.defineProperty(process.stdin, "isTTY", original);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});

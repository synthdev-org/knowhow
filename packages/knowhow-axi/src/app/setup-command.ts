// `knowhow-axi setup` orchestration (docs/specs/spec-knowhow-axi.md R7.1;
// docs/plans/plan-deliver-axi-cli.md Phase 4). Matches the same
// `execute(args, deps): Promise<{ exitCode; stdout?; stderr? }>` shape the
// other `app/*-command.ts` files use, but — unlike `search`/`fetch`/
// `related` — never talks to `mcp-server/` at all: it is a pure local
// operation over `domain/setup-snippet.ts`'s stable snippet text and (with
// `--write`) the local filesystem.
//
// Direct `node:fs` usage here (no dedicated port/adapter pair) is a
// deliberate application of architecture.md's "Apply DDD/hexagonal — don't
// cargo-cult it": one implementation (the local filesystem), no plausible
// second backing technology, so the ceremony of a swappable
// port/adapter — and the mock-based tests that would come with it — buys
// nothing here. `setup-command.test.ts` accordingly exercises this against a
// real temp file rather than a faked filesystem, per rule-testing rule 7's
// own framing of what makes something "real I/O" rather than a unit fake.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { AGENT_INSTRUCTIONS, CURSOR_RULE_FRONTMATTER } from "../domain/agent-instructions.js";
import { InvalidBlockError, upsertBlock } from "../domain/managed-block.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import { SETUP_SNIPPET } from "../domain/setup-snippet.js";

export interface SetupArgs {
  write?: string;
}

// No dependencies today (setup never talks to `mcp-server/`) — kept as an
// explicit, empty deps parameter so this file's `execute` shares the same
// two-argument shape as `search-command.ts`/`fetch-command.ts`/
// `related-command.ts`, rather than being a visible one-off exception.
export type SetupCommandDeps = Record<string, never>;

export interface CommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

function separatorFor(existingContent: string): string {
  if (existingContent.length === 0) {
    return "";
  }
  return existingContent.endsWith("\n") ? "\n" : "\n\n";
}

// AGENTS.md files and Cursor `.mdc` rules get a delimited managed block (replaced in place on re-run, everything
// else left alone); any other file keeps the plain append below. A new `.mdc` gets the alwaysApply frontmatter.
const isManagedTarget = (file: string): boolean => /^AGENTS(\.override)?\.md$/i.test(path.basename(file)) || file.endsWith(".mdc");

function writeManaged(file: string): CommandResult {
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const base = existing === "" && file.endsWith(".mdc") ? CURSOR_RULE_FRONTMATTER : existing;
  let next: string;
  try {
    next = upsertBlock(base, AGENT_INSTRUCTIONS);
  } catch (cause) {
    if (!(cause instanceof InvalidBlockError)) throw cause;
    return { exitCode: exitCodeFor("USAGE_ERROR"), stderr: `knowhow-axi: ${file}: ${cause.message}` };
  }
  if (next === existing) return { exitCode: exitCodeFor("SUCCESS"), stdout: `${file} already has the current knowhow-axi block - nothing to do` };
  mkdirSync(path.dirname(file), { recursive: true });
  if (existing !== "" && !existsSync(`${file}.knowhow-backup`)) copyFileSync(file, `${file}.knowhow-backup`);
  writeFileSync(file, next);
  return { exitCode: exitCodeFor("SUCCESS"), stdout: `Wrote the knowhow-axi block to ${file}` };
}

/**
 * With no `--write`, prints the snippet to stdout. With `--write <path>`,
 * appends the snippet to that file — idempotently: if the exact snippet text
 * already appears in the file's current content, this is a no-op (R7.1).
 * Unrelated existing content in the target file is left untouched.
 */
export async function execute(args: SetupArgs, _deps: SetupCommandDeps = {}): Promise<CommandResult> {
  if (args.write === undefined) {
    return { exitCode: exitCodeFor("SUCCESS"), stdout: SETUP_SNIPPET };
  }

  if (isManagedTarget(args.write)) return writeManaged(args.write);

  const existingContent = existsSync(args.write) ? readFileSync(args.write, "utf8") : "";
  if (existingContent.includes(SETUP_SNIPPET)) {
    return {
      exitCode: exitCodeFor("SUCCESS"),
      stdout: `${args.write} already contains the knowhow-axi setup snippet — nothing to do`,
    };
  }

  appendFileSync(args.write, `${separatorFor(existingContent)}${SETUP_SNIPPET}\n`);
  return { exitCode: exitCodeFor("SUCCESS"), stdout: `Appended the knowhow-axi setup snippet to ${args.write}` };
}

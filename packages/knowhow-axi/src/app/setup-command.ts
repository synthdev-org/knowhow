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
import { appendFileSync, existsSync, readFileSync } from "node:fs";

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

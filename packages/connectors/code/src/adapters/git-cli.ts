// The real `git` CLI wrapper. This is the module's only piece of literal
// infrastructure (architecture rule 2 — infra depends on domain, domain
// never on infra): `../domain/*` holds every pure parsing/classification
// rule; this file's only job is spawning the process and handing the
// domain functions whatever they need.
//
// JUDGMENT CALL (documented in this stage's final report):
// spec-connectors.md's "Open decisions" names `isomorphic-git` or a
// `simple-git` wrapper as candidate SDKs for this connector ("`code/`
// against `isomorphic-git` or a `simple-git` wrapper over the system git
// binary"). This module takes the latter's spirit but writes the wrapper
// itself against Node's built-in `child_process.execFile` rather than
// adding either package as a dependency — mirroring confluence/'s own
// precedent of using the platform's built-in `fetch` over adding an HTTP
// client library, and because this build stage does not run `pnpm install`
// itself (a new dependency's lockfile entry would need a separate,
// sequential install stage). `execFile` (never a shell) passes args as a
// plain argv array, so no path/ref/branch name ever needs shell-escaping.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { ConnectorError } from "@knowhow/connectors-runtime";

import { classifyGitError } from "../domain/classify-error.js";
import {
  parseDiffNameStatus,
  parseLsTreeOutput,
  parseSingleLsTreeMode,
  type DiffEntry,
  type TreeEntry,
} from "../domain/parse-git-output.js";

const execFileAsync = promisify(execFile);

/** Injectable seam for tests — see `code-test-support.ts`'s `scriptedGitExec`.
 *  The real implementation below is the only production caller. */
export type GitExec = (args: readonly string[], cwd: string) => Promise<string>;

/**
 * S2: git runs on repositories the app did not create (DB-created sources can name any repo under an allowed root),
 * and a repo's own `.git/config` can make git execute programs (`core.fsmonitor`, `core.hooksPath`, a pager, a proxy
 * command). Command-line `-c` outranks repo config, so these pin every one of those off for every invocation; the
 * env keeps git from prompting or taking optional locks. Operator-level (global/system) config is left alone:
 * it may legitimately carry `safe.directory`.
 */
export const GIT_HARDENING_ARGS: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.gitProxy=",
  "-c", "protocol.allow=never",
];
export const GIT_HARDENING_ENV: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };

export const REAL_GIT_EXEC: GitExec = async (args, cwd) => {
  const { stdout } = await execFileAsync("git", [...GIT_HARDENING_ARGS, ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...GIT_HARDENING_ENV },
  });
  return stdout;
};

export class GitCli {
  constructor(private readonly exec: GitExec = REAL_GIT_EXEC) {}

  /** Resolves `ref` (a branch name or a commit SHA) to its full commit SHA.
   *  `--verify` makes an unknown ref a hard, classifiable failure rather
   *  than relying on git's own more lenient default behavior. */
  async resolveRef(repoPath: string, ref: string): Promise<string> {
    // S10: a ref that starts with `-` would be read by git as an option (`--output=...`). Reject it before it reaches argv.
    if (ref.startsWith("-")) throw new ConnectorError("permanent", "code connector: refusing a ref that starts with '-'");
    const out = await this.run(repoPath, ["rev-parse", "--verify", ref]);
    return out.trim();
  }

  /** Full current enumeration of tracked blob paths at `ref` — the live set
   *  for a first sync / the `fetchAll` deletion-sweep backstop. */
  async listTree(repoPath: string, ref: string): Promise<TreeEntry[]> {
    const out = await this.run(repoPath, ["ls-tree", "-r", ref]);
    return parseLsTreeOutput(out);
  }

  /** `--no-renames` guarantees only A/M/D/T statuses — see
   *  parse-git-output.ts's module doc. */
  async diffNameStatus(repoPath: string, fromRef: string, toRef: string): Promise<DiffEntry[]> {
    const out = await this.run(repoPath, ["diff", "--no-renames", "--name-status", fromRef, toRef]);
    return parseDiffNameStatus(out);
  }

  /** Resolves a `T` (typechange) diff entry's *new* mode at `ref` —
   *  `--name-status` reports only the status letter, never old/new modes,
   *  so the caller needs this separate lookup to tell a real-file<-symlink
   *  typechange apart from a real-file<-submodule (gitlink) one before
   *  deciding upsert vs. delete. */
  async statMode(repoPath: string, ref: string, path: string): Promise<string | null> {
    const out = await this.run(repoPath, ["ls-tree", ref, "--", path]);
    return parseSingleLsTreeMode(out);
  }

  async readFile(repoPath: string, ref: string, path: string): Promise<string> {
    return this.run(repoPath, ["show", `${ref}:${path}`]);
  }

  /** The last commit to touch `path` as of `ref`, author date, ISO-8601 —
   *  spec-connectors.md's fixed `code/` `asserted_at` derivation, never the
   *  sync/ingestion time. */
  async lastAuthorDate(repoPath: string, ref: string, path: string): Promise<string> {
    const out = await this.run(repoPath, ["log", "-1", "--format=%aI", ref, "--", path]);
    return out.trim();
  }

  private async run(repoPath: string, args: string[]): Promise<string> {
    try {
      return await this.exec(args, repoPath);
    } catch (error) {
      throw classifyGitError(error);
    }
  }
}

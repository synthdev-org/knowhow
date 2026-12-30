// argv parsing for propose / proposals. Strict `parseArgs`: an unknown flag throws (cli.ts maps it to exit 64).
import { parseArgs } from "node:util";

import { PROPOSAL_ID } from "../domain/proposal.js";
import { helpTextFor } from "../domain/help-text.js";
import { noteScopeFor } from "../domain/note-scope.js";
import type { NotesFlags } from "./notes-args.js";
import type { NotesRenderOptions } from "./notes-commands.js";
import type { ProposalsArgs, ProposeArgs } from "./proposals-commands.js";

export type ParsedProposalsCommand =
  | { subcommand: "propose"; args: ProposeArgs; options: NotesRenderOptions }
  | { subcommand: "proposals"; args: ProposalsArgs; flags: NotesFlags; options: NotesRenderOptions };

export type ProposalsParseResult = { kind: "command"; value: ParsedProposalsCommand } | { kind: "help"; text: string } | { kind: "error"; message: string };

const err = (message: string): ProposalsParseResult => ({ kind: "error", message: `knowhow-axi: ${message}` });
const COMMON = { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const;
const PROPOSE_OPTIONS = { ...COMMON, title: { type: "string" }, body: { type: "string" }, repo: { type: "string" }, session: { type: "string" } } as const;
const PROPOSALS_OPTIONS = {
  ...COMMON,
  title: { type: "string" },
  body: { type: "string" },
  "ttl-days": { type: "string" },
  "no-similar": { type: "boolean" },
  "notes-url": { type: "string" },
  "mcp-url": { type: "string" },
  "timeout-ms": { type: "string" },
} as const;

function parsePropose(rest: string[]): ProposalsParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: PROPOSE_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("propose") };
  if (v.title === undefined) return err('"propose" requires --title');
  const stdin = positionals.length === 1 && positionals[0] === "-";
  if (positionals.length > (stdin ? 1 : 0) || (v.body !== undefined) === stdin) return err('"propose" needs exactly one of --body or "-" (stdin)');
  if (v.repo !== undefined && noteScopeFor(v.repo) === undefined) return err(`"--repo" must be a lowercase slug such as org/repo, got "${v.repo}"`);
  return {
    kind: "command",
    value: { subcommand: "propose", options: { json: v.json }, args: { title: v.title, body: v.body !== undefined ? { kind: "inline", text: v.body } : { kind: "stdin" }, repo: v.repo, session: v.session } },
  };
}

type ProposalsValues = ReturnType<typeof parseArgs<{ options: typeof PROPOSALS_OPTIONS; allowPositionals: true; strict: true }>>["values"];

function parseAcceptArgs(id: string, v: ProposalsValues): ProposalsArgs | string {
  const raw = v["ttl-days"];
  const ttlDays = raw === undefined ? undefined : Number(raw);
  if (ttlDays !== undefined && !(Number.isInteger(ttlDays) && ttlDays >= 1)) return `"--ttl-days" must be a whole number of days, at least 1, got "${String(raw)}"`;
  return { action: "accept", id, noSimilar: v["no-similar"] ?? false, ...(ttlDays !== undefined && { ttlDays }) };
}

const isIdAction = (a: string): a is "show" | "edit" | "reject" | "accept" => ["show", "edit", "reject", "accept"].includes(a);

/** The action + id (+ flags) as `ProposalsArgs`, or an error message. */
function proposalsArgsFrom(action: string, id: string | undefined, v: ProposalsValues): ProposalsArgs | string {
  if (action === "list") return id === undefined ? { action: "list" } : '"proposals list" takes no id';
  if (!isIdAction(action)) return `unknown proposals action "${action}" (list, show, edit, reject, accept)`;
  if (id === undefined || !PROPOSAL_ID.test(id)) return `"proposals ${action}" requires exactly one proposal id (8 hex characters); there is no bulk form`;
  if (action === "edit") return { action, id, title: v.title, body: v.body };
  if (action === "accept") return parseAcceptArgs(id, v);
  return { action, id };
}

function parseProposals(rest: string[]): ProposalsParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: PROPOSALS_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("proposals") };
  const [action = "list", id, ...extra] = positionals;
  if (extra.length > 0) return err('"proposals" takes at most an action and one id');
  const args = proposalsArgsFrom(action, id, v);
  if (typeof args === "string") return err(args);
  return {
    kind: "command",
    value: { subcommand: "proposals", args, options: { json: v.json }, flags: { notesUrl: v["notes-url"], timeoutMs: v["timeout-ms"], mcpUrl: v["mcp-url"] } },
  };
}

export function parseProposalsCommand(subcommand: "propose" | "proposals", rest: string[]): ProposalsParseResult {
  return subcommand === "propose" ? parsePropose(rest) : parseProposals(rest);
}

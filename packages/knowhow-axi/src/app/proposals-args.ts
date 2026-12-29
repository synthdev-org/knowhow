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
  yes: { type: "boolean" },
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

// #lizard forgives
function parseProposals(rest: string[]): ProposalsParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: PROPOSALS_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("proposals") };
  const [action = "list", id, ...extra] = positionals;
  const command = (args: ProposalsArgs): ProposalsParseResult => ({
    kind: "command",
    value: { subcommand: "proposals", args, options: { json: v.json }, flags: { notesUrl: v["notes-url"], timeoutMs: v["timeout-ms"], mcpUrl: v["mcp-url"] } },
  });
  if (extra.length > 0) return err('"proposals" takes at most an action and one id');
  if (action === "list") return id === undefined ? command({ action: "list" }) : err('"proposals list" takes no id');
  if (action !== "show" && action !== "edit" && action !== "reject" && action !== "accept") return err(`unknown proposals action "${action}" (list, show, edit, reject, accept)`);
  if (id === undefined || !PROPOSAL_ID.test(id)) return err(`"proposals ${action}" requires exactly one proposal id (8 hex characters); there is no bulk form`);
  if (action === "edit") return command({ action, id, title: v.title, body: v.body });
  if (action === "accept") {
    const ttlDays = v["ttl-days"] === undefined ? undefined : Number(v["ttl-days"]);
    if (ttlDays !== undefined && !(Number.isInteger(ttlDays) && ttlDays >= 1)) return err(`"--ttl-days" must be a whole number of days, at least 1, got "${v["ttl-days"]}"`);
    return command({ action, id, yes: v.yes ?? false, noSimilar: v["no-similar"] ?? false, ...(ttlDays !== undefined && { ttlDays }) });
  }
  return command({ action, id });
}

export function parseProposalsCommand(subcommand: "propose" | "proposals", rest: string[]): ProposalsParseResult {
  return subcommand === "propose" ? parsePropose(rest) : parseProposals(rest);
}

/* eslint-disable @typescript-eslint/consistent-type-definitions, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/prefer-nullish-coalescing, xss/no-mixed-html -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// argv parsing for remember/forget/notes. Strict `parseArgs`: an unknown flag throws, which `cli.ts` maps to
// exit 64. Kept apart from `cli.ts` so the file stays readable; imports nothing heavy (cold start).
import { parseArgs } from "node:util";

import { helpTextFor } from "../domain/help-text.js";
import { noteScopeFor } from "../domain/note-scope.js";
import type { ForgetArgs, NotesArgs, NotesRenderOptions, RememberArgs } from "./notes-commands.js";

export interface NotesFlags {
  notesUrl?: string;
  timeoutMs?: string;
  mcpUrl?: string;
}

export type ParsedNotesCommand =
  | { subcommand: "remember"; args: RememberArgs; flags: NotesFlags; options: NotesRenderOptions }
  | { subcommand: "forget"; args: ForgetArgs; flags: NotesFlags; options: NotesRenderOptions }
  | { subcommand: "notes"; args: NotesArgs; flags: NotesFlags; options: NotesRenderOptions };

export type NotesParseResult =
  | { kind: "command"; value: ParsedNotesCommand }
  | { kind: "help"; text: string }
  | { kind: "error"; message: string };

const COMMON = {
  "notes-url": { type: "string" },
  "timeout-ms": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const REMEMBER_OPTIONS = {
  ...COMMON,
  "mcp-url": { type: "string" },
  title: { type: "string" },
  body: { type: "string" },
  "body-file": { type: "string" },
  repo: { type: "string" },
  tag: { type: "string", multiple: true },
  path: { type: "string", multiple: true },
  commit: { type: "string" },
  "no-commit": { type: "boolean" },
  disputes: { type: "string", multiple: true },
  "no-similar": { type: "boolean" },
  "ttl-days": { type: "string" },
} as const;

const NOTES_OPTIONS = {
  ...COMMON,
  team: { type: "boolean" },
  limit: { type: "string" },
  cursor: { type: "string" },
} as const;

const err = (message: string): NotesParseResult => ({ kind: "error", message: `knowhow-axi: ${message}` });

type CommonValues = { "notes-url"?: string; "timeout-ms"?: string; "mcp-url"?: string; json?: boolean };
const flagsOf = (v: CommonValues): NotesFlags => ({ notesUrl: v["notes-url"], timeoutMs: v["timeout-ms"], mcpUrl: v["mcp-url"] });

// #lizard forgives
function parseRemember(rest: string[]): NotesParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: REMEMBER_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("remember") };
  const [key, dash, ...extra] = positionals;
  if (key === undefined) return err('"remember" requires a key');
  if (extra.length > 0 || (dash !== undefined && dash !== "-")) return err('"remember" takes one key; pass the body with --body, --body-file or "-"');
  if (v.title === undefined) return err('"remember" requires --title');
  const sources = [v.body !== undefined, v["body-file"] !== undefined, dash === "-"].filter(Boolean).length;
  if (sources !== 1) return err('"remember" needs exactly one of --body, --body-file or "-" (stdin)');
  if (v.commit !== undefined && v["no-commit"]) return err('"--commit" and "--no-commit" cannot be combined');
  if (v.repo !== undefined && noteScopeFor(v.repo) === undefined) return err(`"--repo" must be a lowercase slug such as org/repo, got "${v.repo}"`);
  const ttlDays = v["ttl-days"] === undefined ? undefined : Number(v["ttl-days"]);
  if (ttlDays !== undefined && !(Number.isInteger(ttlDays) && ttlDays >= 1)) return err(`"--ttl-days" must be a whole number of days, at least 1, got "${v["ttl-days"]}"`);
  const body: RememberArgs["body"] =
    v.body !== undefined ? { kind: "inline", text: v.body } : v["body-file"] !== undefined ? { kind: "file", path: v["body-file"] } : { kind: "stdin" };
  return {
    kind: "command",
    value: {
      subcommand: "remember",
      flags: flagsOf(v),
      options: { json: v.json },
      args: {
        key,
        title: v.title,
        body,
        repo: v.repo,
        tags: v.tag ?? [],
        paths: v.path ?? [],
        commit: v.commit,
        noCommit: v["no-commit"] ?? false,
        disputes: v.disputes ?? [],
        noSimilar: v["no-similar"] ?? false,
        ...(ttlDays !== undefined && { ttlDays }),
      },
    },
  };
}

const FORGET_OPTIONS = { ...COMMON, all: { type: "boolean" }, confirm: { type: "boolean" } } as const;

function parseForget(rest: string[]): NotesParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: FORGET_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("forget") };
  const command = (args: ForgetArgs): NotesParseResult => ({ kind: "command", value: { subcommand: "forget", flags: flagsOf(v), options: { json: v.json }, args } });
  if (v.all) {
    if (positionals.length > 0) return err('"forget --all" takes no key: pass either a key or --all --confirm');
    if (!v.confirm) return err('"forget --all" deletes every note you own and needs --confirm');
    return command({ all: true });
  }
  if (v.confirm) return err('"--confirm" only goes with --all');
  if (positionals.length !== 1) return err('"forget" requires exactly one key, or --all --confirm');
  return command({ key: positionals[0] });
}

// #lizard forgives
function parseNotes(rest: string[]): NotesParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: NOTES_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("notes") };
  if (positionals.length > 1) return err('"notes" takes at most one key');
  if (positionals.length === 1 && (v.team || v.limit !== undefined || v.cursor !== undefined)) return err('"notes <key>" cannot be combined with --team, --limit or --cursor');
  let limit: number | undefined;
  if (v.limit !== undefined) {
    limit = /^\d{1,3}$/.test(v.limit) ? Number(v.limit) : Number.NaN;
    if (!(limit >= 1 && limit <= 100)) return err('"--limit" must be a whole number from 1 to 100');
  }
  return {
    kind: "command",
    value: { subcommand: "notes", flags: flagsOf(v), options: { json: v.json }, args: { key: positionals[0], team: v.team ?? false, limit, cursor: v.cursor } },
  };
}

export function parseNotesCommand(subcommand: "remember" | "forget" | "notes", rest: string[]): NotesParseResult {
  if (subcommand === "remember") return parseRemember(rest);
  return subcommand === "forget" ? parseForget(rest) : parseNotes(rest);
}

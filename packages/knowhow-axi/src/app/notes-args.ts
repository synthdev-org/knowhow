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

type RememberValues = ReturnType<typeof parseArgs<{ options: typeof REMEMBER_OPTIONS; allowPositionals: true; strict: true }>>["values"];

function rememberKeyError(key: string | undefined, dash: string | undefined, extra: string[]): string | undefined {
  if (key === undefined) return '"remember" requires a key';
  if (extra.length > 0 || (dash !== undefined && dash !== "-")) return '"remember" takes one key; pass the body with --body, --body-file or "-"';
  return undefined;
}

function rememberFlagError(v: RememberValues, dash: string | undefined): string | undefined {
  if (v.title === undefined) return '"remember" requires --title';
  const sources = [v.body !== undefined, v["body-file"] !== undefined, dash === "-"].filter(Boolean).length;
  if (sources !== 1) return '"remember" needs exactly one of --body, --body-file or "-" (stdin)';
  if (v.commit !== undefined && v["no-commit"]) return '"--commit" and "--no-commit" cannot be combined';
  if (v.repo !== undefined && noteScopeFor(v.repo) === undefined) return `"--repo" must be a lowercase slug such as org/repo, got "${v.repo}"`;
  return undefined;
}

function ttlDaysError(v: RememberValues): string | undefined {
  if (v["ttl-days"] === undefined) return undefined;
  const ttlDays = Number(v["ttl-days"]);
  return Number.isInteger(ttlDays) && ttlDays >= 1 ? undefined : `"--ttl-days" must be a whole number of days, at least 1, got "${v["ttl-days"]}"`;
}

function rememberBody(v: RememberValues): RememberArgs["body"] {
  if (v.body !== undefined) return { kind: "inline", text: v.body };
  return v["body-file"] !== undefined ? { kind: "file", path: v["body-file"] } : { kind: "stdin" };
}

function parseRemember(rest: string[]): NotesParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: REMEMBER_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("remember") };
  const [key, dash, ...extra] = positionals;
  const problem = rememberKeyError(key, dash, extra) ?? rememberFlagError(v, dash) ?? ttlDaysError(v);
  if (problem !== undefined) return err(problem);
  return {
    kind: "command",
    value: { subcommand: "remember", flags: flagsOf(v), options: { json: v.json }, args: rememberArgs(v, key as string, v.title as string) },
  };
}

function rememberLists(v: RememberValues) {
  return { tags: v.tag ?? [], paths: v.path ?? [], disputes: v.disputes ?? [], ...rememberFlags(v) };
}

function rememberFlags(v: RememberValues) {
  return { noCommit: v["no-commit"] ?? false, noSimilar: v["no-similar"] ?? false };
}

function rememberArgs(v: RememberValues, key: string, title: string): RememberArgs {
  return {
    key,
    title,
    body: rememberBody(v),
    repo: v.repo,
    commit: v.commit,
    ...rememberLists(v),
    ...(v["ttl-days"] !== undefined && { ttlDays: Number(v["ttl-days"]) }),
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

// undefined when absent, NaN when invalid
function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
  return n >= 1 && n <= 100 ? n : Number.NaN;
}

function parseNotes(rest: string[]): NotesParseResult {
  const { values: v, positionals } = parseArgs({ args: rest, options: NOTES_OPTIONS, allowPositionals: true, strict: true });
  if (v.help) return { kind: "help", text: helpTextFor("notes") };
  if (positionals.length > 1) return err('"notes" takes at most one key');
  if (positionals.length === 1 && (v.team || v.limit !== undefined || v.cursor !== undefined)) return err('"notes <key>" cannot be combined with --team, --limit or --cursor');
  const limit = parseLimit(v.limit);
  if (Number.isNaN(limit)) return err('"--limit" must be a whole number from 1 to 100');
  return {
    kind: "command",
    value: { subcommand: "notes", flags: flagsOf(v), options: { json: v.json }, args: { key: positionals[0], team: v.team ?? false, limit, cursor: v.cursor } },
  };
}

export function parseNotesCommand(subcommand: "remember" | "forget" | "notes", rest: string[]): NotesParseResult {
  if (subcommand === "remember") return parseRemember(rest);
  return subcommand === "forget" ? parseForget(rest) : parseNotes(rest);
}

/* eslint-disable @typescript-eslint/no-unused-vars, @typescript-eslint/prefer-nullish-coalescing, no-unused-vars, security-node/non-literal-reg-expr, security/detect-non-literal-regexp, xss/no-mixed-html -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// `remember` / `forget` / `notes` (docs/specs/spec-agent-notes.md "HTTP and CLI surface", D10, R25, R27).
// Same `execute(args, deps) -> {exitCode, stdout?, stderr?}` shape as the read commands, but errors are
// structured on stdout (AXI) plus one stderr line, and every printed string passes through `redact` so the
// notes key can never reach stdout or stderr, even if a server echoes it. Text written by other members (the
// `similar` list and the team listing) is fenced and labelled untrusted.
import { encodeToon } from "../adapters/toon-encoding.js";
import type { McpClientPort } from "../adapters/mcp-client.js";
import { NotesTransportError, type NotesClientPort, type NotesRequest } from "../adapters/notes-client.js";
import { resolveConfig, InsecureTransportError, type ConfigEnv, type ConfigFlags, type ResolvedConfig } from "../domain/config.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import { isRecord } from "../domain/is-record.js";
import { noteScopeFor } from "../domain/note-scope.js";
import {
  InvalidNotesUrlError,
  MissingNotesKeyError,
  MissingNotesUrlError,
  resolveNotesConfig,
  type NotesConfigEnv,
  type NotesConfigFlags,
  type ResolvedNotesConfig,
} from "../domain/notes-config.js";
import {
  badResponseError,
  errorBody,
  errorFromResponse,
  errorStderrLine,
  transportError,
  usageError,
  validationError,
  type NoteCliError,
} from "../domain/notes-errors.js";
import { fenceUntrusted } from "../domain/untrusted-fence.js";

export interface CommandResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface NotesCommandDeps {
  notesClient: (config: ResolvedNotesConfig) => NotesClientPort;
  config: { flags: NotesConfigFlags & ConfigFlags; env: NotesConfigEnv & ConfigEnv };
  readStdin: () => Promise<string>;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  readFile: (path: string) => string;
  gitHead: () => Promise<string | undefined>;
  /** Used only by the similar-note check (R27); never touched when `--no-similar` is given. */
  mcpClient: (config: ResolvedConfig) => McpClientPort;
}

export interface NotesRenderOptions {
  json?: boolean;
}

export type BodySource = { kind: "inline"; text: string } | { kind: "file"; path: string } | { kind: "stdin" };

export interface RememberArgs {
  key: string;
  title: string;
  body: BodySource;
  repo?: string;
  tags: string[];
  paths: string[];
  commit?: string;
  noCommit: boolean;
  disputes: string[];
  noSimilar: boolean;
  /** Per-note lifetime; unset follows the server default. */
  ttlDays?: number;
}

/** One key, or `all` (the parser guarantees `--confirm` came with it). */
export type ForgetArgs = { key: string; all?: undefined } | { key?: undefined; all: true };

export interface NotesArgs {
  key?: string;
  team: boolean;
  limit?: number;
  cursor?: string;
}

const VISIBILITY_NOTE =
  "an org note is searchable by teammates whose search key is at the internal level or above; a private note is visible only to you (new notes are private when the server has private-by-default on)";
const visibilityOf = (v: unknown): { visibility?: string } => (v === "private" || v === "org" || v === "group" ? { visibility: v } : {});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A group note's group (plan-memory-groups.md): the id, and the name only when the server sent it (it does so only to a member of that group); bounded, never trusted as an instruction. */
const groupOf = (src: Record<string, unknown>): { group_id?: string; group_name?: string } => ({
  ...(src.visibility === "group" && typeof src.group_id === "string" && UUID.test(src.group_id) && { group_id: src.group_id }),
  // eslint-disable-next-line no-control-regex -- stripping control characters from a server-supplied label is the point
  ...(src.visibility === "group" && typeof src.group_name === "string" && { group_name: src.group_name.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80) }),
});
const MAX_TITLE_CHARS = 120;
const MAX_SIMILAR = 3;
const SAFE_CURSOR = /^[A-Za-z0-9_\-=.]{1,500}$/;
const SEARCH_REF = /^[a-z]+:[0-9a-f-]{36}$/;
const AUTHOR_UUID = /\(user:([0-9a-f-]{36})\)$/;
const NOTE_KEY = /^[a-z0-9][a-z0-9._/-]{0,199}$/;
const NOTE_HEADER_PREFIX = "Agent note (unverified";

const redact = (text: string, key: string | undefined): string => (key ? text.split(key).join("[redacted]") : text);

function ok(body: Record<string, unknown>, json: boolean | undefined, key: string | undefined): CommandResult {
  const text = json ? JSON.stringify(body, null, 2) : encodeToon(body);
  return { exitCode: exitCodeFor("SUCCESS"), stdout: redact(text, key) };
}

function fail(error: NoteCliError, json: boolean | undefined, key: string | undefined): CommandResult {
  const body = errorBody(error);
  return {
    exitCode: error.exitCode,
    stdout: redact(json ? JSON.stringify(body, null, 2) : encodeToon(body), key),
    stderr: redact(errorStderrLine(error), key),
  };
}

function configError(cause: unknown): NoteCliError | undefined {
  if (cause instanceof MissingNotesUrlError || cause instanceof InvalidNotesUrlError || cause instanceof InsecureTransportError) {
    return usageError(cause.message, ["set KNOWHOW_NOTES_URL to the https:// (or loopback) address of the notes service"]);
  }
  if (cause instanceof MissingNotesKeyError) {
    return { errorCode: "unauthenticated", message: cause.message, retryable: false, suggestedNext: [], exitCode: exitCodeFor("AUTH_FAILURE") };
  }
  return undefined;
}

type CallResult = { ok: true; body: Record<string, unknown> } | { ok: false; error: NoteCliError };
type Call = (req: NotesRequest) => Promise<CallResult>;

function makeCall(client: NotesClientPort): Call {
  return async (req) => {
    let res;
    try {
      res = await client.request(req);
    } catch (cause) {
      if (cause instanceof NotesTransportError) return { ok: false, error: transportError(`could not reach the notes service (${cause.detail})`, cause.retryable) };
      throw cause;
    }
    if (res.status >= 200 && res.status < 300) {
      return isRecord(res.body) ? { ok: true, body: res.body } : { ok: false, error: badResponseError() };
    }
    return { ok: false, error: errorFromResponse(res.status, res.body, res.retryAfter) };
  };
}

/** `.`/`..` keys would be normalised out of the path by URL parsing; encode the dots so the server sees (and rejects) them. */
const notePath = (key: string): string => `/v1/notes/${encodeURIComponent(key).replace(/^\.+$/, (dots) => dots.replace(/\./g, "%2E"))}`;

async function withNotes(
  deps: NotesCommandDeps,
  options: NotesRenderOptions,
  op: (call: Call) => Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: NoteCliError }>,
): Promise<CommandResult> {
  const key = deps.config.env.KNOWHOW_NOTES_KEY;
  let config: ResolvedNotesConfig;
  try {
    config = resolveNotesConfig(deps.config.flags, deps.config.env);
  } catch (cause) {
    const mapped = configError(cause);
    if (mapped) return fail(mapped, options.json, key);
    throw cause;
  }
  const outcome = await op(makeCall(deps.notesClient(config)));
  return outcome.ok ? ok(outcome.body, options.json, key) : fail(outcome.error, options.json, key);
}

function truncateTitle(title: string): { title: string; truncated: boolean } {
  const chars = [...title];
  return chars.length > MAX_TITLE_CHARS ? { title: `${chars.slice(0, MAX_TITLE_CHARS).join("")}...`, truncated: true } : { title, truncated: false };
}

// ---- remember ----------------------------------------------------------------------------------------------

async function readBody(args: RememberArgs, deps: NotesCommandDeps): Promise<{ ok: true; text: string } | { ok: false; error: NoteCliError }> {
  let text: string;
  if (args.body.kind === "inline") {
    text = args.body.text;
  } else if (args.body.kind === "file") {
    try {
      text = deps.readFile(args.body.path);
    } catch {
      return { ok: false, error: usageError(`cannot read --body-file ${args.body.path}`) };
    }
  } else {
    text = await deps.readStdin();
  }
  if (text.trim().length === 0) {
    return { ok: false, error: validationError("body", "the note body is empty", ["pass the note text with --body, --body-file or on stdin"]) };
  }
  return { ok: true, text };
}

interface SimilarHit {
  ref: string;
  title: string;
  author: string;
  noteKey?: string;
  authorUuid?: string;
}

function headerValue(content: string, label: string): string | undefined {
  const m = new RegExp(`^${label}: (.+)$`, "m").exec(content);
  return m?.[1];
}

type NoteItem = Record<string, unknown> & { ref: string; content: string };

function isNoteItem(item: unknown): item is NoteItem {
  if (!isRecord(item) || typeof item.ref !== "string" || typeof item.content !== "string") return false;
  return item.origin === "agent_note" || item.content.startsWith(NOTE_HEADER_PREFIX);
}

function similarHitFrom(item: unknown): SimilarHit | undefined {
  if (!isNoteItem(item)) return undefined;
  const noteKey = headerValue(item.content, "Key");
  const author = headerValue(item.content, "Author") ?? "unknown";
  const title = typeof item.title === "string" ? item.title : (noteKey ?? item.ref);
  return { ref: item.ref, title, author, noteKey, authorUuid: AUTHOR_UUID.exec(author)?.[1] };
}

async function ownAuthorUuid(call: Call): Promise<string | undefined> {
  const res = await call({ method: "GET", path: "/v1/notes", query: { scope: "mine", limit: "1" } });
  const first = res.ok && Array.isArray(res.body.items) ? res.body.items[0] : undefined;
  return isRecord(first) && typeof first.author === "string" ? first.author : undefined;
}

/** R27: one ordinary search with the title; never blocks, never fails the write. */
async function findSimilar(args: RememberArgs, deps: NotesCommandDeps, call: Call): Promise<{ hits: SimilarHit[]; notice?: string }> {
  let search: ResolvedConfig;
  try {
    search = resolveConfig(deps.config.flags, deps.config.env);
  } catch {
    return { hits: [], notice: "similar-note check skipped: no search key configured (KNOWHOW_MCP_URL, KNOWHOW_API_KEY)" };
  }
  // eslint-disable-next-line security-node/detect-unhandled-async-errors -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  try {
    const scope = noteScopeFor(args.repo);
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- `scope` is a string-or-undefined spread guard, not a default
    const result = await deps.mcpClient(search).callTool("knowhow_search", { query: args.title, ...(scope && { query_context: { scopes: [scope] } }) });
    if (result.isError || !isRecord(result.structuredContent) || !Array.isArray(result.structuredContent.results)) {
      return { hits: [], notice: "similar-note check skipped: the search failed" };
    }
    let hits = result.structuredContent.results.map(similarHitFrom).filter((h): h is SimilarHit => h !== undefined);
    if (hits.some((h) => h.noteKey === args.key)) {
      const own = await ownAuthorUuid(call);
      hits = hits.filter((h) => !(h.noteKey === args.key && own !== undefined && h.authorUuid === own));
    }
    return { hits: hits.slice(0, MAX_SIMILAR) };
  } catch {
    return { hits: [], notice: "similar-note check skipped: the search failed" };
  }
}

/** Only strictly validated tokens ever reach an agent-readable command line. */
function similarSuggestions(args: RememberArgs, hits: SimilarHit[]): string[] {
  const lines: string[] = [];
  for (const h of hits) {
    if (!SEARCH_REF.test(h.ref)) continue;
    lines.push(`knowhow-axi fetch ${h.ref}  (read it; if your note duplicates it, run: knowhow-axi forget ${args.key})`);
    if (h.authorUuid !== undefined && h.noteKey !== undefined && NOTE_KEY.test(h.noteKey)) {
      lines.push(`if your note contradicts ${h.ref}, repeat the remember with --disputes ${h.authorUuid}/${h.noteKey}`);
    }
  }
  return lines;
}

export async function executeRemember(args: RememberArgs, deps: NotesCommandDeps, options: NotesRenderOptions = {}): Promise<CommandResult> {
  const key = deps.config.env.KNOWHOW_NOTES_KEY;
  const body = await readBody(args, deps);
  if (!body.ok) return fail(body.error, options.json, key);

  // #lizard forgives
  return withNotes(deps, options, async (call) => {
    const commit = args.commit ?? (args.repo !== undefined && !args.noCommit ? await deps.gitHead() : undefined);
    const similar = args.noSimilar ? { hits: [] as SimilarHit[], notice: undefined } : await findSimilar(args, deps, call);

    const res = await call({
      method: "PUT",
      path: notePath(args.key),
      json: {
        title: args.title,
        body: body.text,
        ...(args.repo !== undefined && { repo: args.repo }),
        ...(args.tags.length > 0 && { tags: args.tags }),
        ...(args.paths.length > 0 && { paths: args.paths }),
        ...(commit !== undefined && { commit }),
        ...(args.disputes.length > 0 && { disputes: args.disputes }),
        ...(args.ttlDays !== undefined && { ttl_days: args.ttlDays }),
      },
    });
    if (!res.ok) return res;
    if (res.body.status !== "accepted" || typeof res.body.key !== "string") return { ok: false, error: badResponseError() };

    const searchHint = noteScopeFor(args.repo) !== undefined ? ` --repo ${args.repo}` : "";
    return {
      ok: true,
      body: {
        status: "accepted",
        key: res.body.key,
        ...visibilityOf(res.body.visibility),
        ...groupOf(res.body),
        ...(typeof res.body.expected_searchable_within_s === "number" && { expected_searchable_within_s: res.body.expected_searchable_within_s }),
        visibility_floor: "internal",
        visibility_note: VISIBILITY_NOTE,
        ...(similar.hits.length > 0 && {
          similar_untrusted: fenceUntrusted(similar.hits.map((h) => JSON.stringify({ ref: h.ref, title: h.title, author: h.author }))),
        }),
        ...(similar.notice !== undefined && { similar_check: similar.notice }),
        suggested_next: [
          `knowhow-axi notes ${args.key}`,
          `knowhow-axi search "<query>"${searchHint}`,
          `knowhow-axi forget ${args.key}`,
          ...similarSuggestions(args, similar.hits),
        ],
      },
    };
  });
}

// ---- forget ------------------------------------------------------------------------------------------------

export function executeForget(args: ForgetArgs, deps: NotesCommandDeps, options: NotesRenderOptions = {}): Promise<CommandResult> {
  return withNotes(deps, options, async (call) => {
    if (args.all) {
      const res = await call({ method: "DELETE", path: "/v1/notes", query: { confirm: "true" } });
      if (!res.ok) return res;
      const { requested, pending_dropped: dropped } = res.body;
      if (res.body.status !== "accepted" || typeof requested !== "number" || typeof dropped !== "number") return { ok: false, error: badResponseError() };
      const more = res.body.remaining === true;
      return {
        ok: true,
        body: {
          status: "accepted",
          requested,
          pending_dropped: dropped,
          ...(more && { remaining: true }),
          // Accepted means queued, not gone: deletion happens as the inbox drains.
          suggested_next: [more ? "knowhow-axi forget --all --confirm  (repeat to finish)" : "knowhow-axi notes  (the list empties as deletion completes)"],
        },
      };
    }
    const res = await call({ method: "DELETE", path: notePath(args.key) });
    if (!res.ok) return res;
    if (res.body.status !== "accepted") return { ok: false, error: badResponseError() };
    return { ok: true, body: { status: "accepted", key: args.key, suggested_next: ["knowhow-axi notes"] } };
  });
}

// ---- notes -------------------------------------------------------------------------------------------------

const NOTE_STATES = new Set(["indexed", "pending", "parked", "absent"]);

function noteState(body: Record<string, unknown>, key: string): { ok: true; body: Record<string, unknown> } | { ok: false; error: NoteCliError } {
  if (typeof body.state !== "string" || !NOTE_STATES.has(body.state)) return { ok: false, error: badResponseError() };
  const next: Record<string, string[]> = {
    indexed: [`knowhow-axi forget ${key}`],
    pending: [`knowhow-axi notes ${key}  (check again in about a minute)`],
    parked: [`repeat the remember command for ${key}`],
    absent: [`knowhow-axi remember ${key} --title <title> --body <text>`],
  };
  return {
    ok: true,
    body: {
      key,
      state: body.state,
      ...visibilityOf(body.visibility),
      ...groupOf(body),
      ...(typeof body.title === "string" && { title: truncateTitle(body.title).title }),
      ...(typeof body.updated_at === "string" && { updated_at: body.updated_at.slice(0, 40) }),
      ...(typeof body.reason === "string" && { reason: body.reason.slice(0, 100) }),
      suggested_next: next[body.state],
    },
  };
}

// #lizard forgives
function noteListing(body: Record<string, unknown>, args: NotesArgs): { ok: true; body: Record<string, unknown> } | { ok: false; error: NoteCliError } {
  if (!Array.isArray(body.items) || typeof body.count_total !== "number" || typeof body.count_mine !== "number") return { ok: false, error: badResponseError() };
  const items = body.items.filter(isRecord).map((i) => {
    const t = truncateTitle(typeof i.title === "string" ? i.title : "");
    return {
      key: typeof i.key === "string" ? i.key : "",
      title: t.title,
      ...(t.truncated && { title_truncated: true }),
      author: typeof i.author === "string" ? i.author : "",
      updated_at: typeof i.updated_at === "string" ? i.updated_at : "",
      ...visibilityOf(i.visibility),
      ...groupOf(i),
    };
  });
  const hasMore = body.has_more === true;
  const cursor = typeof body.cursor === "string" && SAFE_CURSOR.test(body.cursor) ? body.cursor : undefined;
  const suggested: string[] = [];
  if (items.length === 0) suggested.push("knowhow-axi remember <key> --title <title> --body <text>");
  if (hasMore && cursor !== undefined) suggested.push(`knowhow-axi notes${args.team ? " --team" : ""} --cursor ${cursor}`);
  if (!args.team) suggested.push("knowhow-axi notes --team");
  return {
    ok: true,
    body: {
      count_total: body.count_total,
      count_mine: body.count_mine,
      ...(typeof body.cap_tenant === "number" && { cap_tenant: body.cap_tenant }),
      ...(typeof body.cap_author === "number" && { cap_author: body.cap_author }),
      // Other members' titles and names: fenced and labelled. Own listing stays plain.
      ...(args.team
        ? { items_untrusted: fenceUntrusted(items.map((i) => JSON.stringify(i))) }
        : { items: items.map(({ author: _author, ...rest }) => rest) }),
      has_more: hasMore,
      visibility_floor: "internal",
      visibility_note: VISIBILITY_NOTE,
      suggested_next: suggested,
    },
  };
}

export function executeNotes(args: NotesArgs, deps: NotesCommandDeps, options: NotesRenderOptions = {}): Promise<CommandResult> {
  return withNotes(deps, options, async (call) => {
    if (args.key !== undefined) {
      const res = await call({ method: "GET", path: notePath(args.key) });
      return res.ok ? noteState(res.body, args.key) : res;
    }
    const res = await call({
      method: "GET",
      path: "/v1/notes",
      query: { scope: args.team ? "team" : "mine", ...(args.limit !== undefined && { limit: String(args.limit) }), ...(args.cursor !== undefined && { cursor: args.cursor }) },
    });
    return res.ok ? noteListing(res.body, args) : res;
  });
}


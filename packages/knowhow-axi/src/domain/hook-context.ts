// Pure helpers for `hook session-start`: parse the hook's stdin JSON, derive an `org/repo` slug from a git remote
// URL, and render a compact, untrusted-fenced context block from a knowhow_search result.
import { fenceUntrusted } from "./untrusted-fence.js";
import { noteScopeFor } from "./note-scope.js";
import { SAVE_GUIDANCE } from "./save-guidance.js";

export const MAX_HOOK_RESULTS = 5;
const MAX_LINE_CHARS = 200;

export const MAX_QUERY_CHARS = 500; // the search tool's query limit
export const MIN_PROMPT_CHARS = 20;
// ~4 chars per token: a 600-token ceiling on what a hook may add to the agent's context.
export const MAX_BLOCK_CHARS = 2400;

/** UserPromptSubmit/Stop stdin: `session_id`, `cwd`, `prompt`, `stop_hook_active` (Claude Code hooks docs). */
export function parseEventInput(stdin: string): { cwd?: string; sessionId?: string; prompt?: string; stopHookActive?: boolean } {
  try {
    const v: unknown = JSON.parse(stdin);
    if (typeof v !== "object" || v === null) return {};
    const o = v as Record<string, unknown>;
    const str = (x: unknown): string | undefined => (typeof x === "string" && x.length > 0 ? x : undefined);
    return { cwd: str(o.cwd), sessionId: str(o.session_id), prompt: str(o.prompt), stopHookActive: o.stop_hook_active === true };
  } catch {
    return {};
  }
}

/** The text to search for, or undefined to skip: slash commands, short prompts and anything secret-shaped never leave the machine. */
export function promptQuery(prompt: string | undefined, isSecret: (text: string) => boolean): string | undefined {
  const p = prompt?.trim();
  if (p === undefined || p.startsWith("/") || p.length < MIN_PROMPT_CHARS || isSecret(p)) return undefined;
  const q = p.replace(/\s+/g, " ").slice(0, MAX_QUERY_CHARS);
  return isSecret(q) ? undefined : q;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Hook stdin is JSON with `cwd` (Claude Code, Codex) or Cursor's `workspace_roots[0]`; anything else yields no cwd. */
export function parseHookInput(stdin: string): { cwd?: string; sessionId?: string } {
  try {
    const v: unknown = JSON.parse(stdin);
    const o = typeof v === "object" && v !== null ? (v as { cwd?: unknown; workspace_roots?: unknown; session_id?: unknown }) : {};
    const root = Array.isArray(o.workspace_roots) ? o.workspace_roots[0] : undefined;
    const cwd = nonEmptyString(o.cwd) ?? nonEmptyString(root);
    return cwd === undefined ? {} : { cwd, sessionId: nonEmptyString(o.session_id) };
  } catch {
    return {};
  }
}

/** git@host:org/repo.git, https://host/org/repo(.git), ssh://git@host/org/repo.git -> `org/repo` (lowercased); else undefined. */
export function repoSlugFromRemote(url: string): string | undefined {
  const u = url.trim();
  const path = (/^[^/@\s]+@[^:/\s]+:(.+)$/.exec(u) ?? /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(u))?.[1]?.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = path?.split("/").filter(Boolean);
  if (parts === undefined || parts.length < 2) return undefined;
  const slug = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
  return noteScopeFor(slug) === undefined ? undefined : slug;
}

export interface RenderOptions {
  /** Keep only hits whose `scope_match` names a match (session-start); false keeps every non-flagged hit. */
  scopedOnly?: boolean;
  /** Appended after the fence when notes are configured. */
  withSaveGuidance?: boolean;
}

/** Hits (flagged-injection ones dropped) as a fenced untrusted block within MAX_BLOCK_CHARS; "" when nothing is left. */
export function renderContextBlock(raw: unknown, label: string, opts: RenderOptions = { scopedOnly: true }): string {
  const results = (raw as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return "";
  const lines = results
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .filter((r) => r.injection_suspected !== true)
    .filter((r) => !opts.scopedOnly || (typeof r.scope_match === "string" && r.scope_match !== "other"))
    .slice(0, MAX_HOOK_RESULTS)
    .map((r) => {
      const ref = typeof r.ref === "string" ? r.ref : "";
      const text = String(r.content ?? "").replace(/\s+/g, " ").trim();
      return `${ref} ${text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}...` : text}`.trim();
    });
  const tail = opts.withSaveGuidance ? `\n${SAVE_GUIDANCE}` : "";
  const render = (ls: string[]): string => `knowhow context for ${label} (run 'knowhow-axi fetch <ref>' for detail):\n${fenceUntrusted(ls)}${tail}`;
  while (lines.length > 0 && render(lines).length > MAX_BLOCK_CHARS) lines.pop();
  return lines.length === 0 ? "" : render(lines);
}

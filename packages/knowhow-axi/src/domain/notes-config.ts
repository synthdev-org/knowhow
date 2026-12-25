// Config for remember/forget/notes (spec-agent-notes.md "HTTP and CLI surface"). `KNOWHOW_NOTES_KEY` is a
// write credential, deliberately separate from the search key `KNOWHOW_API_KEY`. The same two protections the
// MCP URL has guard it: plaintext http:// only to loopback, and (in the adapter) redirects are never followed.
import { DEFAULT_REQUEST_TIMEOUT_MS, InsecureTransportError, isLoopbackHostname } from "./config.js";

export class MissingNotesUrlError extends Error {
  constructor() {
    super("No notes URL given: pass --notes-url or set KNOWHOW_NOTES_URL");
    this.name = "MissingNotesUrlError";
  }
}

export class MissingNotesKeyError extends Error {
  constructor() {
    super("No notes key given: set KNOWHOW_NOTES_KEY (issue one on the Agent keys page)");
    this.name = "MissingNotesKeyError";
  }
}

export class InvalidNotesUrlError extends Error {
  constructor() {
    super("The notes URL is not a valid http(s) URL");
    this.name = "InvalidNotesUrlError";
  }
}

export interface NotesConfigFlags {
  notesUrl?: string;
  timeoutMs?: string;
}

export interface NotesConfigEnv {
  KNOWHOW_NOTES_URL?: string;
  KNOWHOW_NOTES_KEY?: string;
  KNOWHOW_AXI_TIMEOUT_MS?: string;
}

export interface ResolvedNotesConfig {
  baseUrl: URL;
  key: string;
  timeoutMs: number;
}

// #lizard forgives
export function resolveNotesConfig(flags: NotesConfigFlags, env: NotesConfigEnv): ResolvedNotesConfig {
  const rawUrl = flags.notesUrl ?? env.KNOWHOW_NOTES_URL;
  if (!rawUrl) throw new MissingNotesUrlError();
  const key = env.KNOWHOW_NOTES_KEY;
  if (!key) throw new MissingNotesKeyError();

  let baseUrl: URL;
  try {
    baseUrl = new URL(rawUrl);
  } catch {
    throw new InvalidNotesUrlError();
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") throw new InvalidNotesUrlError();
  if (baseUrl.protocol === "http:" && !isLoopbackHostname(baseUrl.hostname)) throw new InsecureTransportError(baseUrl);

  const raw = flags.timeoutMs ?? env.KNOWHOW_AXI_TIMEOUT_MS;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  const timeoutMs = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REQUEST_TIMEOUT_MS;
  return { baseUrl, key, timeoutMs };
}

/** True when `remember` could work from this environment (URL and key present and valid). Never exposes either. */
export function notesConfigured(env: NotesConfigEnv): boolean {
  try {
    resolveNotesConfig({}, env);
    return true;
  } catch {
    return false;
  }
}

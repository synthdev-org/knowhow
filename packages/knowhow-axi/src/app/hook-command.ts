// `knowhow-axi hook session-start|user-prompt|stop`: Claude Code hooks. `user-prompt` runs one prompt-text recall
// per session, `stop` is the opt-in once-per-session save nudge (see their functions below).
// session-start: Claude Code SessionStart hook. Reads the hook JSON from stdin, infers
// `org/repo` from the git remote, runs a repo-scoped search and prints a compact context block. FAIL-OPEN: it
// never throws, always exits 0, never writes stderr, and prints nothing on any error, timeout, missing config,
// unreachable server or empty result. It never retains anything (no transcript capture; notes stay deliberate).
import type { McpClientPort } from "../adapters/mcp-client.js";
import { detectSecretKinds } from "@knowhow/secret-shapes";

import type { HookStatePort } from "../adapters/hook-state.js";
import { resolveConfig, type ConfigEnv, type ResolvedConfig } from "../domain/config.js";
import { cursorContextJson } from "../domain/cursor-hooks.js";
import { parseEventInput, parseHookInput, promptQuery, renderContextBlock, repoSlugFromRemote } from "../domain/hook-context.js";
import { notesConfigured, type NotesConfigEnv } from "../domain/notes-config.js";
import { CAPTURE_REASON, SAVE_NUDGE_REASON } from "../domain/save-guidance.js";

export const HOOK_DEADLINE_MS = 3000;
// Leaves headroom under the hard deadline so a slow server loses to the client's own timeout first.
const SEARCH_TIMEOUT_MS = "2500";

export interface HookCommandDeps {
  readStdin: () => Promise<string>;
  gitRemote: (cwd: string) => Promise<string | undefined>;
  mcpClient: (config: ResolvedConfig) => McpClientPort;
  env: ConfigEnv & NotesConfigEnv & { KNOWHOW_CAPTURE?: string };
  /** Pending local proposals (count only, never text); session-start prints one line when non-zero. */
  proposalCount?: () => Promise<number>;
  /** Required by user-prompt and stop; session-start never touches it. */
  state?: HookStatePort;
  deadlineMs?: number;
  now?: () => number;
}

/** Cursor can also load Claude Code's settings hooks, so one start may fire both our hooks: only the first within this window recalls. */
export const START_DEDUP_MS = 10_000;
// Best-effort (load then save is not atomic): two hooks started in the same millisecond can both pass.
// Keyed on the session id when the hook input has one (two real sessions in one repo both recall), else the repo slug.
function claimStart(deps: HookCommandDeps, slug: string, sessionId?: string): boolean {
  const key = `session-start:${sessionId ?? slug}`;
  const at = (deps.now ?? Date.now)();
  const state = deps.state;
  if (state === undefined) return true;
  const prev = state.load(key).at;
  if (prev !== undefined && at - prev >= 0 && at - prev < START_DEDUP_MS) return false;
  state.save(key, { prompts: 0, recalled: false, nudged: false, at });
  return true;
}

async function build(deps: HookCommandDeps): Promise<string> {
  const { cwd, sessionId } = parseHookInput(await deps.readStdin());
  if (cwd === undefined) return "";
  const remote = await deps.gitRemote(cwd);
  const slug = remote === undefined ? undefined : repoSlugFromRemote(remote);
  if (slug === undefined) return "";
  // Resolve first (throws on missing/invalid config): a fire that cannot recall must not consume the dedup claim.
  const config = resolveConfig({ timeoutMs: SEARCH_TIMEOUT_MS }, deps.env);
  if (deps.state !== undefined && !claimStart(deps, slug, sessionId)) return "";
  const result = await deps.mcpClient(config).callTool("knowhow_search", {
    query: slug.split("/").pop(),
    limit: 5,
    query_context: { scopes: [`note:${slug}`] },
  });
  return result.isError ? "" : renderContextBlock(result.structuredContent, slug, { scopedOnly: true, withSaveGuidance: notesConfigured(deps.env) });
}

/** Minimum UserPromptSubmit hooks seen before the save nudge may fire (skips trivial sessions). */
export const MIN_NUDGE_PROMPTS = 3;

async function slugForCwd(deps: HookCommandDeps, cwd: string | undefined): Promise<string | undefined> {
  const remote = cwd === undefined ? undefined : await deps.gitRemote(cwd);
  return remote === undefined ? undefined : repoSlugFromRemote(remote);
}

// Counts the prompt, then does at most one recall search per session (the attempt is recorded BEFORE the
// search so a failure or timeout is never retried). The query is the prompt text, secret-checked and capped.
async function buildPrompt(deps: HookCommandDeps): Promise<string> {
  const { sessionId, prompt, cwd } = parseEventInput(await deps.readStdin());
  if (sessionId === undefined || deps.state === undefined) return "";
  const state = deps.state.load(sessionId);
  deps.state.save(sessionId, { ...state, prompts: state.prompts + 1 });
  const query = state.recalled ? undefined : promptQuery(prompt, (t) => detectSecretKinds(t).length > 0);
  // Fail closed: if the flag cannot be persisted, every later prompt would search again, so skip.
  if (query === undefined || !deps.state.save(sessionId, { ...state, prompts: state.prompts + 1, recalled: true })) return "";
  const slug = await slugForCwd(deps, cwd);
  const config = resolveConfig({ timeoutMs: SEARCH_TIMEOUT_MS }, deps.env);
  const result = await deps.mcpClient(config).callTool("knowhow_search", {
    query,
    limit: 5,
    ...(slug === undefined ? {} : { query_context: { scopes: [`note:${slug}`] } }),
  });
  return result.isError ? "" : renderContextBlock(result.structuredContent, slug ?? "this prompt", { withSaveGuidance: notesConfigured(deps.env) });
}

// Opt-in Stop hook. Claude Code docs: stdin carries `stop_hook_active` (true when already continuing because of a
// stop hook) and `{"decision":"block","reason":...}` on stdout continues the turn. Never blocks when
// stop_hook_active, when notes are not configured, in a session under MIN_NUDGE_PROMPTS prompts, or twice.
async function buildStop(deps: HookCommandDeps, reason: string = SAVE_NUDGE_REASON): Promise<string> {
  const { sessionId, stopHookActive } = parseEventInput(await deps.readStdin());
  if (stopHookActive || sessionId === undefined || deps.state === undefined || !notesConfigured(deps.env)) return "";
  const state = deps.state.load(sessionId);
  if (state.nudged || state.prompts < MIN_NUDGE_PROMPTS) return "";
  // Fail closed: an unpersisted flag would nudge again at every later turn end.
  if (!deps.state.save(sessionId, { ...state, nudged: true })) return "";
  return JSON.stringify({ decision: "block", reason });
}

/** `KNOWHOW_CAPTURE=0` is the member-side kill switch. Shares the session `nudged` flag, so a nudge and a capture hook never both fire. */
const buildCaptureStop = (deps: HookCommandDeps): Promise<string> => (deps.env.KNOWHOW_CAPTURE === "0" ? Promise.resolve("") : buildStop(deps, CAPTURE_REASON));

// CAP-2.2: one counts-only line, so queued (untrusted) text can never ride session context.
async function buildSession(deps: HookCommandDeps): Promise<string> {
  const text = await build(deps);
  if (deps.proposalCount === undefined || deps.env.KNOWHOW_CAPTURE === "0") return text;
  const n = await deps.proposalCount().catch(() => 0);
  const line = n > 0 ? `${n} capture proposal${n === 1 ? "" : "s"} waiting; the member can review them with: knowhow-axi proposals` : "";
  return [text, line].filter(Boolean).join("\n");
}

// Cursor's sessionStart hook: same repo recall, but stdout must be JSON `{ additional_context }`.
async function buildCursorSession(deps: HookCommandDeps): Promise<string> {
  const text = await build(deps);
  return text === "" ? "" : cursorContextJson(text);
}

export type HookEventName = "session-start" | "user-prompt" | "stop" | "capture-stop" | "cursor-session-start";

export async function execute(deps: HookCommandDeps, event: HookEventName = "session-start"): Promise<{ exitCode: 0; stdout?: string }> {
  const run = event === "user-prompt" ? buildPrompt : event === "stop" ? buildStop : event === "capture-stop" ? buildCaptureStop : event === "cursor-session-start" ? buildCursorSession : buildSession;
  let timer: NodeJS.Timeout | undefined;
  try {
    const text = await Promise.race([
      run(deps),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => {
          resolve("");
        }, deps.deadlineMs ?? HOOK_DEADLINE_MS);
      }),
    ]);
    return text === "" ? { exitCode: 0 } : { exitCode: 0, stdout: text };
  } catch {
    return { exitCode: 0 };
  } finally {
    clearTimeout(timer);
  }
}

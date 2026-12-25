// Pure merge/remove of knowhow's entry in Cursor's hooks.json: { version: 1, hooks: { sessionStart: [{ command,
// timeout, ... }] } } (flat entries, unlike Claude Code's groups). Matched by exact command only, so foreign hooks
// are never touched. Seconds for `timeout`. Format: Cursor hooks docs plus the installed app's own validator.
import { InvalidSettingsError } from "./agent-settings.js";

export const CURSOR_HOOK_COMMAND = "knowhow-axi hook cursor-session-start";
export const CURSOR_HOOK_EVENT = "sessionStart";
const TIMEOUT_SECONDS = 5;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function entriesOf(file: unknown): { root: Json; hooks: Json | undefined; list: unknown[] } {
  if (!isObj(file)) throw new InvalidSettingsError("top level is not an object");
  const hooks = file.hooks;
  if (hooks === undefined) return { root: file, hooks: undefined, list: [] };
  if (!isObj(hooks)) throw new InvalidSettingsError("hooks is not an object");
  const list = hooks[CURSOR_HOOK_EVENT];
  if (list === undefined) return { root: file, hooks, list: [] };
  if (!Array.isArray(list)) throw new InvalidSettingsError(`hooks.${CURSOR_HOOK_EVENT} is not a list`);
  return { root: file, hooks, list };
}

const isOurs = (e: unknown): boolean => isObj(e) && e.command === CURSOR_HOOK_COMMAND;

export const hasCursorHook = (file: unknown): boolean => entriesOf(file).list.some(isOurs);

export function addCursorHook(file: unknown): Json {
  const { root, hooks, list } = entriesOf(file);
  if (list.some(isOurs)) return root;
  const version = root.version === undefined ? 1 : root.version;
  return { ...root, version, hooks: { ...hooks, [CURSOR_HOOK_EVENT]: [...list, { command: CURSOR_HOOK_COMMAND, timeout: TIMEOUT_SECONDS }] } };
}

/** Drops our entry; an event list, `hooks` object, or a file holding only `{version}` that we emptied is dropped too. */
export function removeCursorHook(file: unknown): Json {
  const { root, hooks, list } = entriesOf(file);
  if (hooks === undefined || !list.some(isOurs)) return root;
  const kept = list.filter((e) => !isOurs(e));
  const { [CURSOR_HOOK_EVENT]: _gone, ...others } = hooks;
  const newHooks = kept.length > 0 ? { ...others, [CURSOR_HOOK_EVENT]: kept } : others;
  const { hooks: _old, ...rest } = root;
  if (Object.keys(newHooks).length > 0) return { ...rest, hooks: newHooks };
  return Object.keys(rest).every((k) => k === "version") ? {} : rest;
}

/** Cursor's sessionStart stdout contract: `{ additional_context }` is what reaches the model. */
export const cursorContextJson = (text: string): string => JSON.stringify({ additional_context: text });

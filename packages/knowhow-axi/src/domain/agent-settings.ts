// Pure merge/remove of knowhow's hooks (SessionStart, UserPromptSubmit, Stop) in a Claude Code settings.json object
// (shape: hooks.<Event>[] -> { matcher?, hooks: [{ type: "command", command, timeout? }] }, per the
// Claude Code hooks docs). Entries are matched by the exact command string only, so foreign hooks are never touched.
export const HOOK_COMMAND = "knowhow-axi hook session-start";
export const PROMPT_HOOK_COMMAND = "knowhow-axi hook user-prompt";
export const STOP_HOOK_COMMAND = "knowhow-axi hook stop";
export const CAPTURE_HOOK_COMMAND = "knowhow-axi hook capture-stop";
export type HookEvent = "SessionStart" | "UserPromptSubmit" | "Stop";
// Seconds. Claude Code kills the hook at this limit; the hook also enforces its own shorter deadline.
export const HOOK_TIMEOUT_SECONDS = 5;

export class InvalidSettingsError extends Error {
  constructor(detail: string) {
    super(`settings.json has an unexpected shape (${detail}); refusing to edit it`);
    this.name = "InvalidSettingsError";
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function groupsOf(settings: unknown, event: HookEvent): { root: Json; hooks: Json | undefined; groups: Json[] } {
  if (!isObj(settings)) throw new InvalidSettingsError("top level is not an object");
  const hooks = settings.hooks;
  if (hooks === undefined) return { root: settings, hooks: undefined, groups: [] };
  if (!isObj(hooks)) throw new InvalidSettingsError("hooks is not an object");
  const groups = hooks[event];
  if (groups === undefined) return { root: settings, hooks, groups: [] };
  if (!Array.isArray(groups) || !groups.every((g) => isObj(g) && Array.isArray(g.hooks))) throw new InvalidSettingsError(`hooks.${event} is not a list of hook groups`);
  return { root: settings, hooks, groups: groups as Json[] };
}

const isOurs = (h: unknown, command: string): boolean => isObj(h) && h.type === "command" && h.command === command;

export function hasHook(settings: unknown, event: HookEvent, command: string): boolean {
  return groupsOf(settings, event).groups.some((g) => (g.hooks as unknown[]).some((h) => isOurs(h, command)));
}

/** Returns a new settings object with our hook added; unchanged (same content) if already present. */
export function addHook(settings: unknown, event: HookEvent, command: string): Json {
  const { root, hooks, groups } = groupsOf(settings, event);
  if (hasHook(settings, event, command)) return root;
  const entry = { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] };
  return { ...root, hooks: { ...hooks, [event]: [...groups, entry] } };
}

/** Returns a new settings object without our hook entries; empty groups/containers we emptied are dropped. */
export function removeHook(settings: unknown, event: HookEvent, command: string): Json {
  const { root, hooks, groups } = groupsOf(settings, event);
  if (hooks === undefined || !hasHook(settings, event, command)) return root;
  // Only a group we emptied is dropped; a foreign group (even an already-empty one) is kept untouched.
  const kept = groups.flatMap((g) => {
    const all = g.hooks as unknown[];
    const rest = all.filter((h) => !isOurs(h, command));
    if (rest.length === all.length) return [g];
    return rest.length > 0 ? [{ ...g, hooks: rest }] : [];
  });
  const { [event]: _removed, ...otherEvents } = hooks;
  const newHooks = kept.length > 0 ? { ...otherEvents, [event]: kept } : otherEvents;
  const { hooks: _oldHooks, ...rest } = root;
  return Object.keys(newHooks).length > 0 ? { ...rest, hooks: newHooks } : rest;
}

export const hasSessionStartHook = (settings: unknown, command: string = HOOK_COMMAND): boolean => hasHook(settings, "SessionStart", command);
export const addSessionStartHook = (settings: unknown, command: string = HOOK_COMMAND): Json => addHook(settings, "SessionStart", command);
export const removeSessionStartHook = (settings: unknown, command: string = HOOK_COMMAND): Json => removeHook(settings, "SessionStart", command);

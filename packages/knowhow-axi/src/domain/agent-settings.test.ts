import { describe, expect, it } from "vitest";

import { addHook, addSessionStartHook, hasHook, hasSessionStartHook, HOOK_COMMAND, InvalidSettingsError, removeHook, removeSessionStartHook } from "./agent-settings.js";

const foreign = { matcher: "startup", hooks: [{ type: "command", command: "other-tool" }] };

describe("addSessionStartHook", () => {
  it("adds the hook to an empty object", () => {
    const out = addSessionStartHook({});
    expect(hasSessionStartHook(out)).toBe(true);
    expect(out).toEqual({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: HOOK_COMMAND, timeout: 5 }] }] } });
  });

  it("keeps foreign hooks, other events and other keys", () => {
    const input = { theme: "dark", hooks: { SessionStart: [foreign], Stop: [foreign] } };
    const out = addSessionStartHook(input) as typeof input;
    expect(out.theme).toBe("dark");
    expect(out.hooks.Stop).toEqual([foreign]);
    expect(out.hooks.SessionStart[0]).toEqual(foreign);
    expect(out.hooks.SessionStart).toHaveLength(2);
  });

  it("is idempotent and does not mutate its input", () => {
    const once = addSessionStartHook({});
    const snapshot = JSON.stringify(once);
    expect(addSessionStartHook(once)).toEqual(once);
    expect(JSON.stringify(once)).toBe(snapshot);
  });

  it.each([[[]], ["x"], [{ hooks: [] }], [{ hooks: { SessionStart: {} } }], [{ hooks: { SessionStart: [{ matcher: "x" }] } }]])("refuses malformed settings %j", (bad) => {
    expect(() => addSessionStartHook(bad)).toThrow(InvalidSettingsError);
  });
});

describe("removeSessionStartHook", () => {
  it("removes only our entry and leaves foreign hooks, even inside the same group", () => {
    const mixed = { hooks: { SessionStart: [foreign, { hooks: [{ type: "command", command: "other" }, { type: "command", command: HOOK_COMMAND }] }] } };
    const out = removeSessionStartHook(mixed) as typeof mixed;
    expect(out.hooks.SessionStart).toEqual([foreign, { hooks: [{ type: "command", command: "other" }] }]);
  });

  it("drops containers it emptied but keeps unrelated keys", () => {
    expect(removeSessionStartHook({ a: 1, ...addSessionStartHook({}) })).toEqual({ a: 1 });
  });

  it("leaves other hook events when SessionStart empties", () => {
    const out = removeSessionStartHook(addSessionStartHook({ hooks: { Stop: [foreign] } }));
    expect(out).toEqual({ hooks: { Stop: [foreign] } });
  });

  it("is a no-op when our hook is absent", () => {
    const input = { hooks: { SessionStart: [foreign] } };
    expect(removeSessionStartHook(input)).toEqual(input);
  });
});

describe("UserPromptSubmit and Stop hooks", () => {
  const PROMPT = "knowhow-axi hook user-prompt";
  const STOP = "knowhow-axi hook stop";
  it("adds each event next to SessionStart and foreign hooks, idempotently", () => {
    let s: unknown = { hooks: { SessionStart: [foreign], Stop: [foreign] } };
    s = addHook(s, "SessionStart", HOOK_COMMAND);
    s = addHook(s, "UserPromptSubmit", PROMPT);
    s = addHook(s, "Stop", STOP);
    expect(addHook(s, "Stop", STOP)).toEqual(s);
    expect(hasHook(s, "UserPromptSubmit", PROMPT)).toBe(true);
    expect((s as { hooks: { Stop: unknown[] } }).hooks.Stop).toHaveLength(2);
  });
  it("removes only our entry of the named event", () => {
    let s: unknown = { hooks: { Stop: [foreign] } };
    s = addHook(s, "Stop", STOP);
    s = addHook(s, "UserPromptSubmit", PROMPT);
    const out = removeHook(s, "Stop", STOP) as { hooks: Record<string, unknown[]> };
    expect(out.hooks.Stop).toEqual([foreign]);
    expect(hasHook(out, "UserPromptSubmit", PROMPT)).toBe(true);
    expect(removeHook(removeHook(out, "UserPromptSubmit", PROMPT), "Stop", STOP)).toEqual({ hooks: { Stop: [foreign] } });
  });
  it("refuses a malformed Stop list", () => {
    expect(() => hasHook({ hooks: { Stop: {} } }, "Stop", STOP)).toThrow(InvalidSettingsError);
  });
});

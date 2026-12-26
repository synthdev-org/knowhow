import { describe, expect, it } from "vitest";

import { InvalidSettingsError } from "./agent-settings.js";
import { addCursorHook, CURSOR_HOOK_COMMAND, cursorContextJson, hasCursorHook, removeCursorHook } from "./cursor-hooks.js";

describe("cursor hooks.json", () => {
  const foreign = { version: 1, hooks: { sessionStart: [{ command: "other" }], stop: [{ command: "s" }] } };
  it("adds next to foreign hooks, idempotently, and removes only its own", () => {
    const added = addCursorHook(foreign);
    expect(hasCursorHook(added)).toBe(true);
    expect(addCursorHook(added)).toBe(added);
    expect(removeCursorHook(added)).toEqual(foreign);
  });
  it("creates version 1 from nothing and removes back to an empty file", () => {
    const added = addCursorHook({});
    expect(added).toEqual({ version: 1, hooks: { sessionStart: [{ command: CURSOR_HOOK_COMMAND, timeout: 5 }] } });
    expect(removeCursorHook(added)).toEqual({});
  });
  it("refuses odd shapes", () => {
    expect(() => addCursorHook([])).toThrow(InvalidSettingsError);
    expect(() => addCursorHook({ hooks: { sessionStart: "x" } })).toThrow(InvalidSettingsError);
  });
  it("wraps context as additional_context JSON", () => {
    expect(JSON.parse(cursorContextJson("hi"))).toEqual({ additional_context: "hi" });
  });
});

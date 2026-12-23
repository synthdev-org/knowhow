import { describe, expect, it } from "vitest";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, agentNotesScopesAllowed, noteScopesFor } from "./scope.js";

describe("agentNotesScopesAllowed", () => {
  it.each([["note:_"], ["note:repo"], ["note:org/repo"], ["note:a.b_c-d"]])("accepts [%s]", (s) => expect(agentNotesScopesAllowed([s])).toBe(true));
  it.each([
    [["global"]], [["project:x"]], [["group:x"]], [["note:"]], [["note:__"]], [["note:A"]], [["note:a/b/c"]], [["note:a:b"]],
    [["note:x\n"]], [["note:x\nglobal"]], [["\nnote:x"]], [["note:x "]], [["note:a".concat("x".repeat(100))]],
    [["note:x", "global"]], [["note:x", "note:y"]], [[]], [["note:*"]], [["group:*"]], [["project:*"]],
  ])("rejects %j", (s) => expect(agentNotesScopesAllowed(s)).toBe(false));
  it("is the shape noteScopesFor produces", () => {
    expect(noteScopesFor(undefined)).toEqual(["note:_"]);
    expect(noteScopesFor("org/repo")).toEqual(["note:org/repo"]);
    expect(agentNotesScopesAllowed(noteScopesFor("org/repo"))).toBe(true);
  });
  it("exports the reserved ref and source", () => {
    expect(AGENT_NOTES_CONTAINER_REF).toBe("agent-notes");
    expect(AGENT_NOTES_SOURCE).toBe("agent-notes");
  });
});

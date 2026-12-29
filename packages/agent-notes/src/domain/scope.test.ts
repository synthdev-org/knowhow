import { describe, expect, it } from "vitest";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, agentNotesScopesAllowed, agentNotesVisibilityAllowed, noteScopesFor } from "./scope.js";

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

describe("agentNotesVisibilityAllowed sharedBy", () => {
  const U = "user:11111111-1111-1111-1111-111111111111";
  const V = "user:22222222-2222-2222-2222-222222222222";
  const sid = "11111111-1111-1111-1111-111111111111/k";
  it("accepts no stamp, and an org note shared by its owner", () => {
    expect(agentNotesVisibilityAllowed("private", U, sid)).toBe(true);
    expect(agentNotesVisibilityAllowed("org", U, sid, null)).toBe(true);
    expect(agentNotesVisibilityAllowed("org", U, sid, U)).toBe(true);
  });
  it("rejects a stamp by anyone but the owner, and a stamp on a private note", () => {
    expect(agentNotesVisibilityAllowed("org", U, sid, V)).toBe(false);
    expect(agentNotesVisibilityAllowed("private", U, sid, U)).toBe(false);
  });
});

describe("agentNotesVisibilityAllowed group rows (plan-memory-groups.md D5)", () => {
  const U = "user:11111111-1111-1111-1111-111111111111";
  const sid = "11111111-1111-1111-1111-111111111111/k";
  const G = "33333333-3333-3333-3333-333333333333";
  it.each([
    ["group with a uuid group id", "group", U, sid, null, G, true],
    ["group without a group id", "group", U, sid, null, null, false],
    ["group with a malformed group id", "group", U, sid, null, "not-a-uuid", false],
    ["group with a uuid-shaped injection", "group", U, sid, null, `${G}'; --`, false],
    ["group with a share stamp (sharing is org only)", "group", U, sid, U, G, false],
    ["org carrying a group id", "org", U, sid, null, G, false],
    ["private carrying a group id", "private", U, sid, null, G, false],
    ["group without an owner", "group", null, sid, null, G, false],
    ["group whose owner is not the source id author", "group", "user:22222222-2222-2222-2222-222222222222", sid, null, G, false],
    ["an unknown visibility", "team", U, sid, null, G, false],
  ])("%s", (_l, vis, owner, source, by, groupId, expected) => {
    expect(agentNotesVisibilityAllowed(vis, owner, source, by, groupId)).toBe(expected);
  });
});

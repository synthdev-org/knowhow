import { afterEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { DeleteAgentNoteByRef } from "./delete-agent-note-by-ref.js";

const input = { actingRole: "admin" as const, actingUserId: "admin-1", tenantId: "tenant-a", authorUuid: "11111111-1111-4111-8111-111111111111", key: "life/ttl" };

describe("DeleteAgentNoteByRef (D6)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("an admin pushes a delete for exactly <author>/<key> on the session tenant, counts it and logs the acting admin", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const deleter = { deleteByRef: vi.fn(async () => {}) };
    const adminDeletes = { add: vi.fn() };
    await new DeleteAgentNoteByRef({ deleter, adminDeletes }).execute(input);
    expect(deleter.deleteByRef).toHaveBeenCalledExactlyOnceWith("tenant-a", `${input.authorUuid}/life/ttl`);
    expect(adminDeletes.add).toHaveBeenCalledWith(1, { outcome: "ok" });
    expect(info).toHaveBeenCalledWith("accounts.agent_note_deleted_by_admin", expect.objectContaining({ actingUserId: "admin-1", tenantId: "tenant-a", authorUuid: input.authorUuid }));
  });

  it("a member is Forbidden and nothing is pushed or counted", async () => {
    const deleter = { deleteByRef: vi.fn(async () => {}) };
    const adminDeletes = { add: vi.fn() };
    await expect(new DeleteAgentNoteByRef({ deleter, adminDeletes }).execute({ ...input, actingRole: "member" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(deleter.deleteByRef).not.toHaveBeenCalled();
    expect(adminDeletes.add).not.toHaveBeenCalled();
  });

  it("a failing push is counted as error and rethrown, with no audit line", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const adminDeletes = { add: vi.fn() };
    await expect(new DeleteAgentNoteByRef({ deleter: { deleteByRef: async () => { throw new Error("down"); } }, adminDeletes }).execute(input)).rejects.toThrow("down");
    expect(adminDeletes.add).toHaveBeenCalledWith(1, { outcome: "error" });
    expect(info).not.toHaveBeenCalled();
  });
});

// Unit test for RevokeInvitation (rule-testing rule 4 — faked
// InvitationRepository port).

import { describe, expect, it } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import type { Invitation } from "../domain/invitation.js";
import { RevokeInvitation } from "./revoke-invitation.js";
import { NOW, TENANT_ID, fakeInvitationRepository } from "./test-support.js";

const PENDING_INVITATION: Invitation = {
  id: "invitation-1",
  tenantId: TENANT_ID,
  email: "invitee@acme.test",
  role: "member",
  invitedByUserId: "admin-1",
  tokenHash: "hash",
  status: "pending",
  expiresAt: "2026-07-28T00:00:00.000Z",
  createdAt: NOW.toISOString(),
};

describe("RevokeInvitation.execute", () => {
  it("rejects a member acting user", async () => {
    const invitationRepository = fakeInvitationRepository({ byId: PENDING_INVITATION });
    const useCase = new RevokeInvitation({ invitationRepository });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: TENANT_ID, invitationId: "invitation-1" }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(invitationRepository.statusUpdates).toEqual([]);
  });

  it("marks a pending invitation revoked for an admin acting user", async () => {
    const invitationRepository = fakeInvitationRepository({ byId: PENDING_INVITATION });
    const useCase = new RevokeInvitation({ invitationRepository });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, invitationId: "invitation-1" });

    expect(invitationRepository.statusUpdates).toEqual([
      { tenantId: TENANT_ID, id: "invitation-1", status: "revoked" },
    ]);
  });

  it("is a silent no-op for an unknown invitation", async () => {
    const invitationRepository = fakeInvitationRepository();
    const useCase = new RevokeInvitation({ invitationRepository });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, invitationId: "unknown" }),
    ).resolves.toBeUndefined();
    expect(invitationRepository.statusUpdates).toEqual([]);
  });

  it("is a silent no-op for an already-resolved (non-pending) invitation", async () => {
    const invitationRepository = fakeInvitationRepository({
      byId: { ...PENDING_INVITATION, status: "accepted" },
    });
    const useCase = new RevokeInvitation({ invitationRepository });

    await useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, invitationId: "invitation-1" });

    expect(invitationRepository.statusUpdates).toEqual([]);
  });
});

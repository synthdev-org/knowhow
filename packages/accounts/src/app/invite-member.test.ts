// Unit test for InviteMember (rule-testing rule 4 — faked ports).

import { describe, expect, it } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { InviteMember } from "./invite-member.js";
import {
  NOW,
  TENANT_ID,
  fakeEmailSender,
  fakeInvitationRepository,
  fixedClock,
  fixedTokenGenerator,
} from "./test-support.js";

describe("InviteMember.execute", () => {
  it("rejects a member acting user before touching any repository", async () => {
    const invitationRepository = fakeInvitationRepository();
    const useCase = new InviteMember({
      invitationRepository,
      secureTokenGenerator: fixedTokenGenerator("invite-token"),
      clock: fixedClock(),
      invitationTtlMs: 86_400_000,
      emailSender: fakeEmailSender(),
    });

    await expect(
      useCase.execute({
        actingUserId: "user-1",
        actingRole: "member",
        tenantId: TENANT_ID,
        email: "invitee@acme.test",
        role: "member",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(invitationRepository.insertCalls).toEqual([]);
  });

  it("creates an invitation and sends the invite email for an admin acting user", async () => {
    const invitationRepository = fakeInvitationRepository();
    const emailSender = fakeEmailSender();
    const useCase = new InviteMember({
      invitationRepository,
      secureTokenGenerator: fixedTokenGenerator("invite-token"),
      clock: fixedClock(),
      invitationTtlMs: 86_400_000,
      emailSender,
    });

    const result = await useCase.execute({
      actingUserId: "admin-1",
      actingRole: "admin",
      tenantId: TENANT_ID,
      email: "invitee@acme.test",
      role: "member",
    });

    expect(result).toEqual({ invitationId: "invitation-1" });
    expect(invitationRepository.insertCalls).toHaveLength(1);
    expect(invitationRepository.insertCalls[0]).toMatchObject({
      tenantId: TENANT_ID,
      email: "invitee@acme.test",
      role: "member",
      invitedByUserId: "admin-1",
    });
    // Kills an ObjectLiteral mutant that would replace the data object
    // passed to emailSender.send with `{}` — the invitee needs the real
    // token and tenant id to complete acceptance.
    expect(emailSender.sent).toEqual([
      {
        to: "invitee@acme.test",
        template: "invitation",
        data: { token: "invite-token", tenantId: TENANT_ID },
      },
    ]);
    // Kills an ArithmeticOperator mutant on `now + invitationTtlMs` (e.g. a
    // `+` -> `-` swap) — the invitation must expire strictly `invitationTtlMs`
    // milliseconds after `clock.now()`, not before it.
    expect(invitationRepository.insertCalls[0]?.expiresAt).toBe(
      new Date(NOW.getTime() + 86_400_000).toISOString(),
    );
  });
});

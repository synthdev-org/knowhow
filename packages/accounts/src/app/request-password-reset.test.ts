// Unit test for RequestPasswordReset (rule-testing rule 4 — faked ports).
// Includes a dedicated test proving it resolves identically (undefined, no
// thrown error) whether or not userRepository.findByEmail returns a user —
// the internal side-effect (emailSender.send called or not) is asserted via
// the fake, but the PUBLIC return value must be the same either way.

import { describe, expect, it, vi } from "vitest";

import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { User } from "../domain/user.js";
import { RequestPasswordReset } from "./request-password-reset.js";
import {
  NOW,
  TENANT_ID,
  fakeEmailSender,
  fakePasswordResetRepository,
  fakeUserRepository,
  fixedClock,
  fixedTokenGenerator,
} from "./test-support.js";

/** A `SecureTokenGenerator` whose `next()` is a spy — used to prove the miss
 *  path still mints (and discards) a token, per the timing equalization
 *  contract this file's use case implements. */
function spyingTokenGenerator(token: string): SecureTokenGenerator {
  return { next: vi.fn(() => token) };
}

const EXISTING_USER: User = {
  id: "user-1",
  tenantId: TENANT_ID,
  email: "user@acme.test",
  passwordHash: "x",
  role: "member",
  status: "active",
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

describe("RequestPasswordReset.execute", () => {
  it("mints a reset token and sends the email when the user exists", async () => {
    const passwordResetRepository = fakePasswordResetRepository();
    const emailSender = fakeEmailSender();
    const useCase = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: EXISTING_USER }),
      passwordResetRepository,
      secureTokenGenerator: fixedTokenGenerator("reset-token"),
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender,
    });

    await useCase.execute({ email: EXISTING_USER.email });

    expect(passwordResetRepository.insertCalls).toHaveLength(1);
    expect(emailSender.sent).toEqual([
      { to: EXISTING_USER.email, template: "password_reset", data: { token: "reset-token" } },
    ]);
    // Kills an ArithmeticOperator mutant on `now + passwordResetTtlMs` (e.g.
    // a `+` -> `-` swap) — the token must expire strictly `passwordResetTtlMs`
    // milliseconds after `clock.now()`, not before it.
    expect(passwordResetRepository.insertCalls[0]?.expiresAt).toBe(
      new Date(NOW.getTime() + 3_600_000).toISOString(),
    );
  });

  it("does nothing observable-server-side-wise when the email is unknown, beyond not sending mail", async () => {
    const passwordResetRepository = fakePasswordResetRepository();
    const emailSender = fakeEmailSender();
    const useCase = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: null }),
      passwordResetRepository,
      secureTokenGenerator: fixedTokenGenerator("reset-token"),
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender,
    });

    await useCase.execute({ email: "nobody@acme.test" });

    expect(passwordResetRepository.insertCalls).toEqual([]);
    expect(emailSender.sent).toEqual([]);
  });

  it("still mints (and discards) a token when the email is unknown — no timing oracle", async () => {
    const secureTokenGenerator = spyingTokenGenerator("dummy-token");
    const useCase = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: null }),
      passwordResetRepository: fakePasswordResetRepository(),
      secureTokenGenerator,
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender: fakeEmailSender(),
    });

    await useCase.execute({ email: "nobody@acme.test" });

    expect(secureTokenGenerator.next).toHaveBeenCalledTimes(1);
  });

  it("still mints (and discards) a token for a suspended user — no timing oracle", async () => {
    const secureTokenGenerator = spyingTokenGenerator("dummy-token");
    const useCase = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: { ...EXISTING_USER, status: "suspended" } }),
      passwordResetRepository: fakePasswordResetRepository(),
      secureTokenGenerator,
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender: fakeEmailSender(),
    });

    await useCase.execute({ email: EXISTING_USER.email });

    expect(secureTokenGenerator.next).toHaveBeenCalledTimes(1);
  });

  it("mints no token and sends no mail for a suspended user, with the same uniform (void) outcome (defense-in-depth)", async () => {
    const passwordResetRepository = fakePasswordResetRepository();
    const emailSender = fakeEmailSender();
    const useCase = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: { ...EXISTING_USER, status: "suspended" } }),
      passwordResetRepository,
      secureTokenGenerator: fixedTokenGenerator("reset-token"),
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender,
    });

    await expect(useCase.execute({ email: EXISTING_USER.email })).resolves.toBeUndefined();

    expect(passwordResetRepository.insertCalls).toEqual([]);
    expect(emailSender.sent).toEqual([]);
  });

  it("PROPERTY: resolves identically (undefined, no thrown error) whether or not the email exists", async () => {
    const emailSenderKnown = fakeEmailSender();
    const useCaseKnown = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: EXISTING_USER }),
      passwordResetRepository: fakePasswordResetRepository(),
      secureTokenGenerator: fixedTokenGenerator("reset-token"),
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender: emailSenderKnown,
    });

    const emailSenderUnknown = fakeEmailSender();
    const useCaseUnknown = new RequestPasswordReset({
      userRepository: fakeUserRepository({ byEmail: null }),
      passwordResetRepository: fakePasswordResetRepository(),
      secureTokenGenerator: fixedTokenGenerator("reset-token"),
      clock: fixedClock(),
      passwordResetTtlMs: 3_600_000,
      emailSender: emailSenderUnknown,
    });

    const knownResult = await useCaseKnown.execute({ email: EXISTING_USER.email });
    const unknownResult = await useCaseUnknown.execute({ email: "nobody@acme.test" });

    // Public return value: identical (both undefined), regardless of the
    // internal fact that only one call actually sent mail.
    expect(knownResult).toBeUndefined();
    expect(unknownResult).toBeUndefined();
    expect(knownResult).toEqual(unknownResult);

    // Internal side-effect assertion (fine to check via the fake, per the
    // task's own carve-out) — proves the two cases really did differ
    // server-side, even though the caller can't observe it.
    expect(emailSenderKnown.sent).toEqual([
      { to: EXISTING_USER.email, template: "password_reset", data: { token: "reset-token" } },
    ]);
    expect(emailSenderUnknown.sent).toEqual([]);
  });
});

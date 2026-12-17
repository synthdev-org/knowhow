// Unit test for PasswordAuthenticationMethod's R14 branch (rule-testing
// rule 4 — faked UserRepository/PasswordHasher ports). Phase 1's own
// behavior (unknown/suspended/wrong-password/success) is already fully
// characterized by login.test.ts exercising it through `Login`; this file
// covers ONLY the domain class directly for R14's `passwordHash === null`
// case, since `Login`'s own test suite constructs users with a real
// `passwordHash` string throughout.

import { describe, expect, it, vi } from "vitest";

import type { PasswordHasher } from "./password-hasher.js";
import type { User } from "./user.js";
import type { UserRepository } from "./user-repository.js";
import { PasswordAuthenticationMethod } from "./authentication-method.js";

const NOW = "2026-08-10T00:00:00.000Z";

const JIT_PROVISIONED_USER: User = {
  id: "user-1",
  tenantId: "tenant-1",
  email: "user@acme.test",
  passwordHash: null,
  role: "member",
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
};

/** `PasswordAuthenticationMethodDeps.userRepository` is the FULL
 *  `UserRepository` port (not narrowed via `Pick`); only `findByEmail` is
 *  ever actually called by `authenticate` — every other method rejects if
 *  reached, matching test-support.ts's own `rejectAll` shape. */
function fakeUserRepository(user: User | null): UserRepository {
  const unexercised = async (): Promise<never> => {
    throw new Error("fakeUserRepository: not exercised by PasswordAuthenticationMethod.authenticate");
  };
  return {
    findByEmail: vi.fn(async () => user),
    insert: unexercised,
    emailInUse: unexercised,
    anyUserExists: unexercised,
    insertFirstAdmin: unexercised,
    findById: unexercised,
    findActiveByTenantId: unexercised,
    updateRole: unexercised,
    updateStatus: unexercised,
    updatePasswordHash: unexercised,
  };
}

function spyingPasswordHasher(): PasswordHasher & { verifyCalls: string[] } {
  const verifyCalls: string[] = [];
  return {
    verifyCalls,
    hash: vi.fn(async (plaintext: string) => `hashed:${plaintext}`),
    verify: vi.fn(async (_plaintext: string, hash: string) => {
      verifyCalls.push(hash);
      return true;
    }),
  };
}

describe("PasswordAuthenticationMethod.authenticate — R14 (passwordHash === null)", () => {
  it("returns unauthenticated for a JIT-provisioned (passwordHash: null) user, without ever calling PasswordHasher.verify(password, null)", async () => {
    const userRepository = fakeUserRepository(JIT_PROVISIONED_USER);
    const passwordHasher = spyingPasswordHasher();
    const method = new PasswordAuthenticationMethod({ userRepository, passwordHasher });

    const outcome = await method.authenticate({ kind: "password", email: JIT_PROVISIONED_USER.email, password: "anything" });

    expect(outcome).toEqual({ ok: false, reason: "unauthenticated" });
    // Never called with `null` as the hash argument — R14's own stated
    // acceptance criterion.
    for (const hash of passwordHasher.verifyCalls) {
      expect(hash).not.toBeNull();
    }
  });

  it("still pays exactly one PasswordHasher.verify (against a dummy hash) for a null-passwordHash user — same timing cost as every other rejection branch", async () => {
    const userRepository = fakeUserRepository(JIT_PROVISIONED_USER);
    const passwordHasher = spyingPasswordHasher();
    const method = new PasswordAuthenticationMethod({ userRepository, passwordHasher });

    await method.authenticate({ kind: "password", email: JIT_PROVISIONED_USER.email, password: "anything" });

    expect(passwordHasher.verify).toHaveBeenCalledTimes(1);
  });

  it("PROPERTY: a null-passwordHash user and an unknown user produce the IDENTICAL outcome, each paying exactly one verify call", async () => {
    const nullHasher = spyingPasswordHasher();
    const nullResult = await new PasswordAuthenticationMethod({
      userRepository: fakeUserRepository(JIT_PROVISIONED_USER),
      passwordHasher: nullHasher,
    }).authenticate({ kind: "password", email: JIT_PROVISIONED_USER.email, password: "x" });

    const unknownHasher = spyingPasswordHasher();
    const unknownResult = await new PasswordAuthenticationMethod({
      userRepository: fakeUserRepository(null),
      passwordHasher: unknownHasher,
    }).authenticate({ kind: "password", email: "nobody@acme.test", password: "x" });

    expect(nullResult).toEqual(unknownResult);
    expect(nullHasher.verify).toHaveBeenCalledTimes(1);
    expect(unknownHasher.verify).toHaveBeenCalledTimes(1);
  });
});

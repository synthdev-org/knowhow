// Unit tests for RefreshLicenseState (rule-testing rule 4 — every port
// faked inline, no mocking library, no real Postgres/network/crypto). Each
// scenario below maps 1:1 to a load-bearing property from spec-licensing.md
// Decision 3 ("never reset by a restart", "an unreachable phone-home result
// never advances notValidSince", "only the next phone-home returning active
// clears a revoked status", the clock-rollback watermark).

import { describe, expect, it } from "vitest";

import type { Clock } from "../domain/clock.js";
import { deriveLicenseStatus } from "../domain/derive-license-status.js";
import type { DeploymentLicenseStore, PersistedDeploymentState } from "../domain/deployment-license-store.js";
import { computeIntegrityTag } from "../domain/integrity-tag.js";
import { effectiveNow } from "../domain/effective-now.js";
import type { LicenseCheckClient } from "../domain/license-check-client.js";
import type { License } from "../domain/license.js";
import type { LicenseValidator } from "../domain/license-validator.js";
import type { LicenseStateTransition } from "./refresh-license-state.js";
import { RefreshLicenseState } from "./refresh-license-state.js";

function createFakeClock(initial: Date): Clock & { set: (d: Date) => void } {
  let current = initial;
  return {
    now: () => current,
    set: (d: Date) => {
      current = d;
    },
  };
}

function createFakeDeploymentLicenseStore(initial: PersistedDeploymentState | null): DeploymentLicenseStore & { getRaw: () => PersistedDeploymentState | null } {
  let state = initial;
  return {
    read: async () => state,
    write: async (newState) => {
      state = newState;
    },
    getRaw: () => state,
  };
}

function createFakeLicenseValidator(verify: LicenseValidator["verify"]): LicenseValidator {
  return { verify };
}

function createFakeLicenseCheckClient(
  results: ReadonlyArray<{ result: "active" | "revoked" } | { result: "unreachable" }>,
): LicenseCheckClient & { callCount: () => number } {
  const calls: Array<{ licenseId: string; instanceId: string }> = [];
  return {
    check: async (licenseId, instanceId) => {
      calls.push({ licenseId, instanceId });
      const result = results[Math.min(calls.length - 1, results.length - 1)];
      return result;
    },
    callCount: () => calls.length,
  };
}

function neverCalledLicenseCheckClient(): LicenseCheckClient & { callCount: () => number } {
  let count = 0;
  return {
    check: async () => {
      count++;
      throw new Error("licenseCheckClient.check must never be called by runCheck()");
    },
    callCount: () => count,
  };
}

/** Capturing fake for the two optional observability callbacks — same
 * hand-rolled "record the calls, no mocking library" style as the fake ports
 * above (rule-testing rule 4). */
function createRecorder<T>(): { calls: T[]; record: (value: T) => void } {
  const calls: T[] = [];
  return { calls, record: (value: T) => void calls.push(value) };
}

const fixedLicense: License = {
  licenseId: "lic-1",
  licenseeName: "Acme Co",
  notBefore: new Date("2025-01-01T00:00:00Z"),
  notAfter: new Date("2026-01-01T00:00:00Z"),
  keyVersion: "v1",
};

describe("RefreshLicenseState.runCheck", () => {
  it("fresh boot with no token configured becomes not_installed, derives warning as just-entered, and does not reset notValidSince on a second call (restart-proof)", async () => {
    const clock = createFakeClock(new Date("2026-02-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => {
        throw new Error("no token configured — verify must not be called");
      }),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: undefined,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    const raw1 = refresh.getCachedRawEntitlement();
    expect(raw1.notValidReason).toBe("not_installed");
    expect(raw1.notValidSince).toEqual(new Date("2026-02-01T00:00:00Z"));
    expect(deriveLicenseStatus(raw1, clock.now()).state).toBe("warning");

    clock.set(new Date("2026-02-02T00:00:00Z"));
    await refresh.runCheck();
    const raw2 = refresh.getCachedRawEntitlement();
    expect(raw2.notValidSince).toEqual(new Date("2026-02-01T00:00:00Z"));
  });

  it("fresh boot with a token that verifies ok becomes valid, with the licenseId recorded", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBeNull();
    expect(raw.notValidSince).toBeNull();
    expect(store.getRaw()?.licenseId).toBe("lic-1");
  });

  it("boot with a token 10 days past notAfter is warning, dated at the token's own notAfter", async () => {
    const notAfter = fixedLicense.notAfter;
    const clock = createFakeClock(new Date(notAfter.getTime() + 10 * 24 * 60 * 60 * 1000));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: false, reason: "expired", notAfter })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-expired",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("expired");
    expect(raw.notValidSince).toEqual(notAfter);
    expect(deriveLicenseStatus(raw, clock.now()).state).toBe("warning");
  });

  it("boot with a token 31+ days past notAfter is disabled immediately on the very first observation", async () => {
    const notAfter = fixedLicense.notAfter;
    const clock = createFakeClock(new Date(notAfter.getTime() + 31 * 24 * 60 * 60 * 1000));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: false, reason: "expired", notAfter })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-long-expired",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    const raw = refresh.getCachedRawEntitlement();
    expect(deriveLicenseStatus(raw, clock.now()).state).toBe("disabled");
  });

  it("a revoked-key token (invalid_signature) is handled like any other invalid signature", async () => {
    const clock = createFakeClock(new Date("2026-02-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: false, reason: "invalid_signature" })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-revoked-key",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("invalid_signature");
    expect(raw.notValidSince).toEqual(clock.now());
  });

  it("never calls licenseCheckClient.check (boot never blocks on phone-home)", async () => {
    const clock = createFakeClock(new Date("2026-02-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "active" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: false, reason: "invalid_signature" })),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck();
    expect(checkClient.callCount()).toBe(0);
  });

  it("discards persisted notValidSince/notValidReason on a state_integrity_tag mismatch, but keeps instanceId/highestObservedAt", async () => {
    const highestObservedAt = new Date("2025-06-01T00:00:00Z");
    const tamperedRow: PersistedDeploymentState = {
      licenseToken: null,
      licenseId: "lic-old",
      notValidSince: new Date("2025-01-01T00:00:00Z"),
      notValidReason: "expired",
      lastPhoneHomeAt: null,
      lastPhoneHomeResult: null,
      instanceId: "instance-orig",
      highestObservedAt,
      stateIntegrityTag: "deadbeef", // deliberately wrong for this row's own fields + secret
    };
    const store = createFakeDeploymentLicenseStore(tamperedRow);
    // clock deliberately BEFORE highestObservedAt, so effectiveNow can only
    // resolve to highestObservedAt if that field really was preserved.
    const clock = createFakeClock(new Date("2025-01-01T00:00:00Z"));
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => {
        throw new Error("no token configured — verify must not be called");
      }),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: undefined,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-should-not-be-used",
    });

    await refresh.runCheck();
    const written = store.getRaw();
    expect(written?.instanceId).toBe("instance-orig");
    expect(written?.highestObservedAt).toEqual(highestObservedAt);
    // Re-derived from scratch: not_installed (no token), fresh eNow — not the
    // tampered row's "expired" carried forward.
    expect(written?.notValidReason).toBe("not_installed");
    expect(written?.notValidSince).toEqual(highestObservedAt);
  });

  it("a local runCheck after a prior phone-home 'revoked' keeps revoked unchanged when the token now verifies ok locally", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "revoked" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck(); // valid, licenseId recorded
    await refresh.runPhoneHomeCheck(); // revoked
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("revoked");

    clock.set(new Date("2025-06-05T00:00:00Z"));
    await refresh.runCheck(); // token still verifies ok locally
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("revoked");
  });

  it("a local runCheck overwrites a prior phone-home 'revoked' when the token is now locally invalid (local always wins)", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "revoked" }]);
    let verifyOk = true;
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() =>
        verifyOk ? { ok: true, license: fixedLicense } : { ok: false, reason: "expired", notAfter: fixedLicense.notAfter },
      ),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck(); // valid
    await refresh.runPhoneHomeCheck(); // revoked
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("revoked");

    verifyOk = false;
    clock.set(new Date(fixedLicense.notAfter.getTime() + 10 * 24 * 60 * 60 * 1000));
    await refresh.runCheck(); // now locally expired
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("expired");
    // Reason is overwritten, but the clock keeps the earlier revocation stamp (Decision 3).
    expect(raw.notValidSince).toEqual(new Date("2025-06-01T00:00:00Z"));
  });

  it("clock-rollback watermark: a later run cannot un-disable state by rolling the system clock back", async () => {
    const notAfter = fixedLicense.notAfter;
    const store = createFakeDeploymentLicenseStore(null);
    const clock = createFakeClock(new Date(notAfter.getTime() + 40 * 24 * 60 * 60 * 1000));
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: false, reason: "expired", notAfter })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-long-expired",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await refresh.runCheck(); // run #1: 40 days past notAfter -> disabled
    const afterRun1 = store.getRaw();
    expect(afterRun1).not.toBeNull();
    const highestObservedAtAfterRun1 = (afterRun1 as PersistedDeploymentState).highestObservedAt;

    // run #2: system clock rolled BACK to only 5 days past notAfter.
    clock.set(new Date(notAfter.getTime() + 5 * 24 * 60 * 60 * 1000));
    await refresh.runCheck();

    // effectiveNow for run #2 is computed off run #1's persisted watermark
    // (which stays >= run #1's eNow), the same way RefreshLicenseState
    // itself computes it internally — proving the watermark, not the raw
    // rolled-back clock, governs the derived state.
    const eNowRun2 = effectiveNow(clock.now(), highestObservedAtAfterRun1);
    const status = deriveLicenseStatus(refresh.getCachedRawEntitlement(), eNowRun2);
    expect(status.state).toBe("disabled");
  });

  it("still settles when licenseCheckClient.check() never resolves — boot is structurally non-blocking, not merely 'not observed to block'", async () => {
    // The literal non-blocking-boot proof (docs/plans/plan-deliver-licensing.md
    // task #14): the sibling "never calls licenseCheckClient.check" test
    // above asserts a call COUNT, which would still pass if runCheck awaited
    // a check that happened to resolve instantly. This one makes the network
    // call unresolvable-by-construction, so the only way runCheck can settle
    // is by never awaiting it at all.
    const clock = createFakeClock(new Date("2026-02-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const hangingCheckClient: LicenseCheckClient = {
      check: () => new Promise<never>(() => undefined), // deliberately never settles
    };
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: hangingCheckClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    // Bounded failure guard, not a sleep (rule-testing rule 6): on the
    // expected path the race settles on the very next microtask and the
    // timer is cleared without ever elapsing — the timeout only exists so a
    // regression fails with this explicit assertion instead of a runner-level
    // hang.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<"hung">((resolve) => {
      timer = setTimeout(() => resolve("hung"), 1_000);
    });
    try {
      await expect(Promise.race([refresh.runCheck().then(() => "settled" as const), guard])).resolves.toBe("settled");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    // And it produced real state, rather than settling by bailing out early.
    expect(refresh.getCachedRawEntitlement().notValidReason).toBeNull();
  });
});

describe("RefreshLicenseState: token removal does not restart the clock (Decision 3)", () => {
  const T_EXPIRED = new Date("2025-12-01T00:00:00Z");
  const verifyByToken: LicenseValidator["verify"] = (token) => {
    if (token === "bad") return { ok: false, reason: "invalid_signature" };
    if (token === "expired") return { ok: false, reason: "expired", notAfter: T_EXPIRED };
    return { ok: true, license: fixedLicense };
  };

  function boot(store: ReturnType<typeof createFakeDeploymentLicenseStore>, clock: ReturnType<typeof createFakeClock>, licenseToken: string | undefined, checkClient: LicenseCheckClient = neverCalledLicenseCheckClient()) {
    return new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(verifyByToken),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
  }

  it("expired -> token removed keeps the token's notAfter as notValidSince", async () => {
    const clock = createFakeClock(new Date("2026-01-10T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    await boot(store, clock, "expired").runCheck();
    clock.set(new Date("2026-01-20T00:00:00Z"));
    const removed = boot(store, clock, undefined);
    await removed.runCheck();
    expect(removed.getCachedRawEntitlement()).toMatchObject({ notValidReason: "not_installed", notValidSince: T_EXPIRED });
  });

  it("expired -> removed -> expired again never moves notValidSince later", async () => {
    const clock = createFakeClock(new Date("2026-01-10T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    await boot(store, clock, "expired").runCheck();
    await boot(store, clock, undefined).runCheck();
    const again = boot(store, clock, "expired");
    await again.runCheck();
    expect(again.getCachedRawEntitlement().notValidSince).toEqual(T_EXPIRED);
  });

  it("invalid_signature -> token removed keeps the first-observed failure time", async () => {
    const clock = createFakeClock(new Date("2026-01-10T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    await boot(store, clock, "bad").runCheck();
    clock.set(new Date("2026-01-20T00:00:00Z"));
    const removed = boot(store, clock, undefined);
    await removed.runCheck();
    expect(removed.getCachedRawEntitlement().notValidSince).toEqual(new Date("2026-01-10T00:00:00Z"));
  });

  it("revoked -> token removed keeps the revocation time", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const withToken = boot(store, clock, "good", createFakeLicenseCheckClient([{ result: "revoked" }]));
    await withToken.runCheck();
    await withToken.runPhoneHomeCheck();
    clock.set(new Date("2025-07-01T00:00:00Z"));
    const removed = boot(store, clock, undefined);
    await removed.runCheck();
    expect(removed.getCachedRawEntitlement()).toMatchObject({ notValidReason: "not_installed", notValidSince: new Date("2025-06-01T00:00:00Z") });
  });

  it("valid -> token removed stamps the current time", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    await boot(store, clock, "good").runCheck();
    clock.set(new Date("2025-07-01T00:00:00Z"));
    const removed = boot(store, clock, undefined);
    await removed.runCheck();
    expect(removed.getCachedRawEntitlement()).toMatchObject({ notValidReason: "not_installed", notValidSince: new Date("2025-07-01T00:00:00Z") });
  });

  it("a future-dated stamp (scheduled expiry) is not treated as already invalid: a valid token still clears it", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const future = new Date("2025-09-01T00:00:00Z");
    const store = createFakeDeploymentLicenseStore({
      licenseToken: null, licenseId: null, notValidSince: future, notValidReason: null, lastPhoneHomeAt: null, lastPhoneHomeResult: null,
      instanceId: "instance-1", highestObservedAt: clock.now(), stateIntegrityTag: computeIntegrityTag({ licenseId: null, notValidSince: future, notValidReason: null }, "secret"),
    });
    const refresh = boot(store, clock, "good");
    await refresh.runCheck();
    expect(refresh.getCachedRawEntitlement()).toMatchObject({ notValidReason: null, notValidSince: null });
  });
});

describe("RefreshLicenseState.runPhoneHomeCheck", () => {
  it("'unreachable' never advances notValidSince, across repeated calls", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "unreachable" }, { result: "unreachable" }, { result: "unreachable" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck(); // establishes licenseId, valid

    for (let i = 0; i < 3; i++) {
      clock.set(new Date(clock.now().getTime() + 24 * 60 * 60 * 1000));
      await refresh.runPhoneHomeCheck();
      const raw = refresh.getCachedRawEntitlement();
      expect(raw.notValidSince).toBeNull();
      expect(raw.notValidReason).toBeNull();
    }
    expect(checkClient.callCount()).toBe(3);
  });

  it("does nothing when no licenseId has ever been recorded", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "active" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => {
        throw new Error("no token configured — verify must not be called");
      }),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: undefined,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck(); // not_installed, no licenseId

    await refresh.runPhoneHomeCheck();
    expect(checkClient.callCount()).toBe(0);
  });

  it("'revoked' sets notValidSince at first observation and does not reset it on a later 'revoked' result", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "revoked" }, { result: "revoked" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck();

    clock.set(new Date("2025-06-05T00:00:00Z"));
    await refresh.runPhoneHomeCheck();
    const firstRevokedAt = refresh.getCachedRawEntitlement().notValidSince;
    expect(firstRevokedAt).toEqual(new Date("2025-06-05T00:00:00Z"));
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("revoked");

    clock.set(new Date("2025-06-10T00:00:00Z"));
    await refresh.runPhoneHomeCheck();
    expect(refresh.getCachedRawEntitlement().notValidSince).toEqual(firstRevokedAt);
  });

  it("'active' after a prior 'revoked' clears back to valid", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "revoked" }, { result: "active" }]);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck();
    await refresh.runPhoneHomeCheck(); // revoked
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("revoked");

    clock.set(new Date("2025-06-08T00:00:00Z"));
    await refresh.runPhoneHomeCheck(); // active
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBeNull();
    expect(raw.notValidSince).toBeNull();
  });

  it("'active' does not override a local-check-owned 'expired' state (independent concerns)", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "active" }]);
    let verifyOk = true;
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() =>
        verifyOk ? { ok: true, license: fixedLicense } : { ok: false, reason: "expired", notAfter: fixedLicense.notAfter },
      ),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck(); // valid, licenseId set

    verifyOk = false;
    clock.set(new Date(fixedLicense.notAfter.getTime() + 10 * 24 * 60 * 60 * 1000));
    await refresh.runCheck(); // now locally expired
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("expired");

    await refresh.runPhoneHomeCheck(); // active
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("expired");
    expect(raw.notValidSince).toEqual(fixedLicense.notAfter);
  });

  it("'revoked' does not override a local-check-owned 'expired' state (independent concerns)", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const checkClient = createFakeLicenseCheckClient([{ result: "revoked" }]);
    let verifyOk = true;
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() =>
        verifyOk ? { ok: true, license: fixedLicense } : { ok: false, reason: "expired", notAfter: fixedLicense.notAfter },
      ),
      licenseCheckClient: checkClient,
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });
    await refresh.runCheck(); // valid, licenseId set

    verifyOk = false;
    clock.set(new Date(fixedLicense.notAfter.getTime() + 10 * 24 * 60 * 60 * 1000));
    await refresh.runCheck(); // now locally expired
    expect(refresh.getCachedRawEntitlement().notValidReason).toBe("expired");

    // A phone-home 'revoked' result for an unrelated reason must not reset
    // the deployment's disabled state back to a fresh 30-day warning window.
    await refresh.runPhoneHomeCheck(); // revoked
    const raw = refresh.getCachedRawEntitlement();
    expect(raw.notValidReason).toBe("expired");
    expect(raw.notValidSince).toEqual(fixedLicense.notAfter);
  });
});

// The two optional observability callbacks (docs/plans/plan-deliver-licensing.md
// task #1). licensing/ is a true leaf with zero npm dependencies and no
// @opentelemetry/api import anywhere (spec-licensing.md Decision 4), so the
// signal it exposes is a plain callback the composition root turns into a
// real Counter — these tests pin the callback contract that wiring depends on.
describe("RefreshLicenseState observability callbacks", () => {
  it("calls onStateTransition on the boot check, carrying the same payload as the state-transition log", async () => {
    const clock = createFakeClock(new Date("2026-02-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const transitions = createRecorder<LicenseStateTransition>();
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => {
        throw new Error("no token configured — verify must not be called");
      }),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: undefined,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
      onStateTransition: transitions.record,
    });

    await refresh.runCheck();

    // valid (nothing persisted yet) -> warning/not_installed, on the very
    // first observation.
    expect(transitions.calls).toEqual([
      { previousReason: null, previousState: "valid", newReason: "not_installed", newState: "warning" },
    ]);
  });

  it("calls onStateTransition on EVERY persist, including a run that changed nothing", async () => {
    // Deliberate: the log line it mirrors fires unconditionally, so the
    // counter must too — the composition root, not this class, decides how to
    // label an unchanged run.
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const transitions = createRecorder<LicenseStateTransition>();
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: neverCalledLicenseCheckClient(),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
      onStateTransition: transitions.record,
    });

    await refresh.runCheck();
    await refresh.runCheck();

    expect(transitions.calls).toHaveLength(2);
    expect(transitions.calls[1]).toEqual({
      previousReason: null,
      previousState: "valid",
      newReason: null,
      newState: "valid",
    });
  });

  it("reports the real previous->new pair when a phone-home 'revoked' moves the state", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const transitions = createRecorder<LicenseStateTransition>();
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: createFakeLicenseCheckClient([{ result: "revoked" }]),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
      onStateTransition: transitions.record,
    });

    await refresh.runCheck();
    await refresh.runPhoneHomeCheck();

    expect(transitions.calls).toHaveLength(2);
    expect(transitions.calls[1]).toEqual({
      previousReason: null,
      previousState: "valid",
      newReason: "revoked",
      newState: "warning",
    });
  });

  it("calls onPhoneHomeResult with the raw result for each of active/revoked/unreachable", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const results = createRecorder<"active" | "revoked" | "unreachable">();
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: createFakeLicenseCheckClient([
        { result: "unreachable" },
        { result: "revoked" },
        { result: "active" },
      ]),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
      onPhoneHomeResult: results.record,
    });

    await refresh.runCheck();
    await refresh.runPhoneHomeCheck();
    await refresh.runPhoneHomeCheck();
    await refresh.runPhoneHomeCheck();

    expect(results.calls).toEqual(["unreachable", "revoked", "active"]);
  });

  it("does not call onPhoneHomeResult when there is no licenseId to phone home about (no round-trip happened)", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const results = createRecorder<"active" | "revoked" | "unreachable">();
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => {
        throw new Error("no token configured — verify must not be called");
      }),
      licenseCheckClient: createFakeLicenseCheckClient([{ result: "active" }]),
      deploymentLicenseStore: store,
      clock,
      licenseToken: undefined,
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
      onPhoneHomeResult: results.record,
    });

    await refresh.runCheck();
    await refresh.runPhoneHomeCheck();

    expect(results.calls).toEqual([]);
  });

  it("works unchanged when neither callback is supplied (both stay optional)", async () => {
    const clock = createFakeClock(new Date("2025-06-01T00:00:00Z"));
    const store = createFakeDeploymentLicenseStore(null);
    const refresh = new RefreshLicenseState({
      licenseValidator: createFakeLicenseValidator(() => ({ ok: true, license: fixedLicense })),
      licenseCheckClient: createFakeLicenseCheckClient([{ result: "active" }]),
      deploymentLicenseStore: store,
      clock,
      licenseToken: "token-valid",
      stateIntegrityTagSecret: "secret",
      generateInstanceId: () => "instance-1",
    });

    await expect(refresh.runCheck()).resolves.toBeUndefined();
    await expect(refresh.runPhoneHomeCheck()).resolves.toBeUndefined();
  });
});

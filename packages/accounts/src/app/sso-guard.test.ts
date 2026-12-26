// The guard is what makes a misbehaving SSO plugin harmless: every method degrades to its no-plugin value.
import { SsoUnavailableError } from "../domain/errors.js";
import type { SsoAdminPort, SsoLoginPort } from "@knowhow/tier1-ports";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NOOP_SSO } from "../domain/sso-noop.js";
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS, SSO_IDP_CALL_TIMEOUT_MS, countSsoUnavailable, guardSso } from "./sso-guard.js";

const CALLS = {
  login: {
    resolveLoginMethod: [{ email: "a@acme.test", redirectUri: "https://x/cb" }],
    completeLogin: [{ state: "s", authorizationCode: "c", redirectUri: "https://x/cb", browserBinding: null }],
    linkIdentity: [{ tenantId: "t", userId: "u", issuer: "i", subject: "s" }],
    abandonLogin: [{ state: "s", browserBinding: null }],
    isSsoEnforced: ["t"],
    isSsoConfigured: ["t"],
    isDomainClaimedByOtherTenant: [{ tenantId: "t", domain: "acme.test" }],
  },
  admin: {
    configure: [{ tenantId: "t", issuer: "i", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" }],
    update: [{ tenantId: "t", issuer: "i", clientId: "c", clientSecret: "s", allowedEmailDomain: "acme.test" }],
    getConfig: ["t"],
    disable: ["t"],
  },
} as const;

type Port = "login" | "admin";

/** A provider where every method misbehaves the same way. */
function misbehaving(behave: () => Promise<never>): { login: SsoLoginPort; admin: SsoAdminPort } {
  const make = (names: string[]) => Object.fromEntries(names.map((n) => [n, behave]));
  return {
    login: make(Object.keys(CALLS.login)) as unknown as SsoLoginPort,
    admin: make(Object.keys(CALLS.admin)) as unknown as SsoAdminPort,
  };
}

async function callEvery(guarded: { login: SsoLoginPort; admin: SsoAdminPort }, port: Port, method: string): Promise<unknown> {
  const args = (CALLS[port] as Record<string, readonly unknown[]>)[method]!;
  return (guarded[port] as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);
}

const everyMethod = (Object.entries(CALLS) as Array<[Port, Record<string, unknown>]>).flatMap(([port, methods]) => Object.keys(methods).map((m) => [port, m] as const));

afterEach(() => {
  vi.useRealTimers();
});

describe("guardSso fail-closed mapping", () => {
  it.each(everyMethod)("%s.%s resolves to the no-plugin value when the provider rejects", async (port, method) => {
    const guarded = guardSso(misbehaving(async () => { throw new Error("boom"); }), { warn: () => undefined });

    const noop = await callEvery(NOOP_SSO as never, port, method);
    if (["isDomainClaimedByOtherTenant", "isSsoEnforced", "isSsoConfigured"].includes(method)) {
      // Still refuses (fail closed), but as a typed outage so a caller can tell it from a real answer.
      await expect(callEvery(guarded, port, method)).rejects.toBeInstanceOf(SsoUnavailableError);
      return;
    }
    const got = await callEvery(guarded, port, method);

    // Where the no-op answers "fine/none" (getConfig, abandonLogin), a failing provider must say "unavailable".
    expect(got).toEqual(method === "getConfig" || method === "abandonLogin" ? { ok: false, reason: "unavailable" } : noop);
  });

  it.each(everyMethod)("%s.%s survives a provider that throws synchronously", async (port, method) => {
    const provider = misbehaving(async () => undefined as never);
    (provider[port] as unknown as Record<string, () => never>)[method] = () => {
      throw new Error("sync boom");
    };

    const call = callEvery(guardSso(provider, { warn: () => undefined }), port, method);
    await (["isDomainClaimedByOtherTenant", "isSsoEnforced", "isSsoConfigured"].includes(method) ? expect(call).rejects.toBeInstanceOf(SsoUnavailableError) : expect(call).resolves.toBeDefined());
  });

  it.each(everyMethod)("%s.%s times out a hanging provider after the budget", async (port, method) => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const guarded = guardSso(misbehaving(() => new Promise<never>(() => {})), { warn });

    const pending = callEvery(guarded, port, method);
    const settledOutcome = pending.then(() => "resolved", (error: unknown) => error); // attach now: a rejection must not go unhandled while timers advance
    const idpCall = ["completeLogin", "configure", "update"].includes(method);
    await vi.advanceTimersByTimeAsync((idpCall ? SSO_IDP_CALL_TIMEOUT_MS : DEFAULT_SSO_PROVIDER_TIMEOUT_MS) + 1);

    const outcome = await settledOutcome;
    if (method === "isDomainClaimedByOtherTenant") {
      expect(outcome).toBeInstanceOf(SsoUnavailableError);
    } else {
      expect(outcome).toBeDefined();
    }
    expect(warn).toHaveBeenCalledWith("accounts: sso provider call failed", expect.objectContaining({ method, error: expect.stringContaining("timed out") }));
  });

  it.each([["login", "completeLogin"], ["admin", "configure"], ["admin", "update"]] as const)("%s.%s is still waiting after the default budget", async (port, method) => {
    vi.useFakeTimers();
    const guarded = guardSso(misbehaving(() => new Promise<never>(() => {})), { warn: () => undefined });
    let settled = false;
    void callEvery(guarded, port, method).then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(DEFAULT_SSO_PROVIDER_TIMEOUT_MS + 1);

    expect(settled).toBe(false);
  });

  it("maps the security-relevant failures exactly as the contract says", async () => {
    const guarded = guardSso(misbehaving(async () => { throw new Error("x"); }), { warn: () => undefined });

    expect(await guarded.login.resolveLoginMethod(CALLS.login.resolveLoginMethod[0])).toEqual({ method: "password" });
    expect(await guarded.login.completeLogin(CALLS.login.completeLogin[0])).toEqual({ ok: false, reason: "idp_unavailable" });
    expect(await guarded.login.linkIdentity(CALLS.login.linkIdentity[0])).toEqual({ ok: false, reason: "unavailable" });
    await expect(guarded.login.isSsoEnforced("t")).rejects.toBeInstanceOf(SsoUnavailableError);
    await expect(guarded.login.isSsoConfigured("t")).rejects.toBeInstanceOf(SsoUnavailableError);
    await expect(guarded.login.isDomainClaimedByOtherTenant({ tenantId: "t", domain: "acme.test" })).rejects.toBeInstanceOf(SsoUnavailableError);
  });

  it("throws a fresh SsoUnavailableError per failure", async () => {
    const guarded = guardSso(misbehaving(async () => { throw new Error("x"); }), { warn: () => undefined });
    const args = { tenantId: "t", domain: "acme.test" };
    const first = await guarded.login.isDomainClaimedByOtherTenant(args).catch((e: unknown) => e);
    const second = await guarded.login.isDomainClaimedByOtherTenant(args).catch((e: unknown) => e);

    expect(first).toBeInstanceOf(SsoUnavailableError);
    expect(second).toBeInstanceOf(SsoUnavailableError);
    expect(first).not.toBe(second);
  });

  it("passes a healthy provider's answers through untouched", async () => {
    const answer = { ok: true as const, resolution: "existing_identity" as const, tenantId: "t", userId: "u" };
    const provider = { ...NOOP_SSO, login: { ...NOOP_SSO.login, completeLogin: async () => answer, isSsoEnforced: async () => true } };

    const guarded = guardSso(provider);

    expect(await guarded.login.completeLogin(CALLS.login.completeLogin[0])).toBe(answer);
    expect(await guarded.login.isSsoEnforced("t")).toBe(true);
  });

  it("logs the failure without the arguments (they may carry secrets)", async () => {
    const warn = vi.fn();
    const guarded = guardSso(misbehaving(async () => { throw new Error("db down"); }), { warn });

    await guarded.admin.configure({ ...CALLS.admin.configure[0], clientSecret: "TOP-SECRET" });

    expect(JSON.stringify(warn.mock.calls)).not.toContain("TOP-SECRET");
  });
});

describe("guardSso metrics", () => {
  const sinks = () => {
    const calls: Array<[number, Record<string, string> | undefined]> = [];
    const durations: Array<[number, Record<string, string> | undefined]> = [];
    return { calls, durations, metrics: { calls: { add: (v: number, a?: Record<string, string>) => calls.push([v, a]) }, duration: { record: (v: number, a?: Record<string, string>) => durations.push([v, a]) } } };
  };

  it("counts an ok call and records its duration under the method name", async () => {
    const s = sinks();
    const guarded = guardSso({ ...NOOP_SSO, login: { ...NOOP_SSO.login, isSsoEnforced: async () => false } }, { metrics: s.metrics });
    await guarded.login.isSsoEnforced("t");
    expect(s.calls).toEqual([[1, { method: "isSsoEnforced", outcome: "ok" }]]);
    expect(s.durations).toHaveLength(1);
    expect(s.durations[0]![1]).toEqual({ method: "isSsoEnforced" });
  });

  it("counts a rejecting provider as error", async () => {
    const s = sinks();
    const guarded = guardSso(misbehaving(async () => { throw new Error("boom"); }), { warn: () => undefined, metrics: s.metrics });
    await callEvery(guarded, "login", "resolveLoginMethod");
    expect(s.calls).toEqual([[1, { method: "resolveLoginMethod", outcome: "error" }]]);
  });

  it("counts a hanging provider as timeout, not error", async () => {
    vi.useFakeTimers();
    const s = sinks();
    const guarded = guardSso(misbehaving(() => new Promise<never>(() => {})), { warn: () => undefined, metrics: s.metrics });
    const pending = callEvery(guarded, "login", "resolveLoginMethod");
    await vi.advanceTimersByTimeAsync(DEFAULT_SSO_PROVIDER_TIMEOUT_MS);
    await pending;
    expect(s.calls).toEqual([[1, { method: "resolveLoginMethod", outcome: "timeout" }]]);
  });
});

describe("countSsoUnavailable", () => {
  it("counts an outage under its route and rethrows it", async () => {
    const adds: Array<Record<string, string> | undefined> = [];
    const login = { ...NOOP_SSO.login, isSsoConfigured: async () => { throw new SsoUnavailableError(); } };
    const wrapped = countSsoUnavailable(login, { add: (_v, a) => adds.push(a) }, "invite_link_join");
    await expect(wrapped.isSsoConfigured("t")).rejects.toBeInstanceOf(SsoUnavailableError);
    expect(adds).toEqual([{ route: "invite_link_join" }]);
  });

  it("does not count a real answer", async () => {
    const adds: unknown[] = [];
    const wrapped = countSsoUnavailable(NOOP_SSO.login, { add: () => adds.push(1) }, "invite_link_join");
    await expect(wrapped.isSsoEnforced("t")).resolves.toBe(false);
    expect(adds).toEqual([]);
  });
});

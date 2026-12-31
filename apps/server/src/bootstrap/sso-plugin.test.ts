import { describe, expect, it, vi } from "vitest";
import type { SsoPluginDeps } from "@knowhow/tier1-ports";

import { AUDIT_ADMIN_METHODS } from "@knowhow/accounts";

import { loadSsoPlugin } from "./sso-plugin.js";

function makeDeps() {
  const logs: string[] = [];
  const counters: Array<[string, Record<string, string> | undefined]> = [];
  const log = (m: string, f?: Record<string, unknown>) => void logs.push(JSON.stringify([m, f]));
  const deps: SsoPluginDeps = {
    db: { connect: async () => { throw new Error("unused"); } },
    isAllowedHost: async () => true,
    env: { KNOWHOW_SSO_ENCRYPTION_KEY: "super-secret-key" },
    now: () => new Date(0),
    log: { info: log, warn: log, error: log },
    counter: (n, l) => void counters.push([n, l]),
  };
  return { deps, logs, counters };
}

const fns = (...names: string[]) => Object.fromEntries(names.map((n) => [n, async () => ({})]));
const fakePlugin = {
  login: fns("resolveLoginMethod", "completeLogin", "linkIdentity", "abandonLogin", "isSsoEnforced", "isSsoConfigured", "isDomainClaimedByOtherTenant"),
  admin: fns("configure", "update", "getConfig", "disable"),
};
const goodModule = (over: Record<string, unknown> = {}) => ({
  pluginApiVersion: 1,
  manifest: { name: "@x/p", version: "1.2.3" },
  migrations: [{ name: "0001", sql: "select 1" }],
  createSsoPlugin: async () => fakePlugin,
  ...over,
});
const imp = (m: unknown) => async () => m;

// The port's eight management methods, written out by hand: the handshake checks the list the guard wraps, so the two cannot drift.
const AUDIT_ADMIN = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"];

describe("loadSsoPlugin", () => {
  it("with no plugin named it never imports and returns null", async () => {
    const { deps, counters } = makeDeps();
    const importer = vi.fn();
    await expect(loadSsoPlugin({ pluginName: null }, deps, importer)).resolves.toEqual({ plugin: null, migrations: [], manifest: null });
    expect(importer).not.toHaveBeenCalled();
    expect(counters).toEqual([["load", { outcome: "none" }]]);
  });

  it("loads a good plugin and logs only name, version and api version", async () => {
    const { deps, logs, counters } = makeDeps();
    const r = await loadSsoPlugin({ pluginName: "@x/p" }, deps, imp(goodModule()));
    expect(r.plugin).toBe(fakePlugin);
    expect(r.migrations).toEqual([{ name: "0001", sql: "select 1" }]);
    expect(r.manifest).toEqual({ name: "@x/p", version: "1.2.3" });
    expect(logs).toEqual([JSON.stringify(["sso-plugin: loaded", { name: "@x/p", version: "1.2.3", apiVersion: 1 }])]);
    expect(logs.join()).not.toContain("super-secret-key");
    expect(counters).toEqual([["load", { outcome: "loaded" }]]);
  });

  it("throws when the named plugin is missing (real resolver)", async () => {
    await expect(loadSsoPlugin({ pluginName: "knowhow-no-such-plugin-xyz" }, makeDeps().deps)).rejects.toThrow("sso-plugin: cannot load knowhow-no-such-plugin-xyz:");
  });

  it.each([
    ["import", async () => { throw new Error("nope"); }],
    ["handshake", async () => ({ pluginApiVersion: -1 })],
    ["init", async () => goodModule({ createSsoPlugin: async () => { throw new Error("boom"); } })],
  ])("logs a structured error naming the %s stage before aborting boot", async (stage, importer) => {
    const { deps, logs } = makeDeps();
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, deps, importer)).rejects.toThrow("sso-plugin:");
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)[1]).toMatchObject({ name: "@x/p", stage });
  });

  it("throws, not no-op, when the import itself fails (transitive dependency missing)", async () => {
    const importer = async () => { throw new Error("Cannot find package 'jose'"); };
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, importer)).rejects.toThrow("cannot load @x/p: Cannot find package 'jose'");
  });

  it("throws on a wrong plugin API version", async () => {
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(goodModule({ pluginApiVersion: 2 })))).rejects.toThrow("pluginApiVersion 2");
  });

  it("throws when createSsoPlugin rejects or throws synchronously", async () => {
    const rejecting = goodModule({ createSsoPlugin: async () => { throw new Error("no key"); } });
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(rejecting))).rejects.toThrow("failed to initialise: no key");
    const sync = goodModule({ createSsoPlugin: () => { throw new Error("boom"); } });
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(sync))).rejects.toThrow("failed to initialise: boom");
  });

  it("aborts boot when createSsoPlugin never settles", async () => {
    vi.useFakeTimers();
    try {
      const hanging = goodModule({ createSsoPlugin: () => new Promise(() => undefined) });
      const loading = expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(hanging))).rejects.toThrow("failed to initialise: createSsoPlugin timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await loading;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["null", null],
    ["a string", "nope"],
    ["an empty object", {}],
    ["no createSsoPlugin", goodModule({ createSsoPlugin: undefined })],
    ["a bad manifest", goodModule({ manifest: { name: 1 } })],
    ["non-array migrations", goodModule({ migrations: "x" })],
    ["malformed migrations", goodModule({ migrations: [{ name: "a" }] })],
    ["a factory returning garbage", goodModule({ createSsoPlugin: async () => 42 })],
    ["a factory returning null", goodModule({ createSsoPlugin: async () => null })],
    ["a null login port", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, login: null }) })],
    ["a login port missing a method", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, login: { ...fakePlugin.login, isSsoEnforced: undefined } }) })],
    ["an admin port missing a method", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, admin: {} }) })],
    ["a directory port that is not an object", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, directory: "x" }) })],
    ["a directory port without listUserGroups", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, directory: {} }) })],
    ["an audit facet that is not an object", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, audit: "x" }) })],
    ["an audit facet without a sink", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, audit: { admin: fns(...AUDIT_ADMIN), tick: async () => undefined } }) })],
    ["an audit facet whose admin port lacks a method", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, audit: { sink: fns("record"), admin: fns("list"), tick: async () => undefined } }) })],
    ["an audit facet without tick", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, audit: { sink: fns("record"), admin: fns(...AUDIT_ADMIN) } }) })],
    ["a non-function purgeExpiredAttempts", goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, purgeExpiredAttempts: "x" }) })],
  ])("throws when the module resolves to %s", async (_label, mod) => {
    await expect(loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(mod))).rejects.toThrow("sso-plugin:");
  });

  it("accepts a plugin with a complete audit facet and one without (additive, no API version bump)", async () => {
    const audit = { sink: fns("record"), admin: fns(...AUDIT_ADMIN), tick: async () => undefined };
    const r = await loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(goodModule({ createSsoPlugin: async () => ({ ...fakePlugin, audit }) })));
    expect(r.plugin?.audit).toBe(audit);
    expect((await loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(goodModule()))).plugin?.audit).toBeUndefined();
  });

  it("accepts a plugin with an optional directory port and one without (no API version bump, G5)", async () => {
    const withDirectory = { ...fakePlugin, directory: fns("listUserGroups") };
    const r = await loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(goodModule({ createSsoPlugin: async () => withDirectory })));
    expect(r.plugin?.directory).toBe(withDirectory.directory);
    const bare = await loadSsoPlugin({ pluginName: "@x/p" }, makeDeps().deps, imp(goodModule()));
    expect(bare.plugin?.directory).toBeUndefined();
  });
});

describe("audit admin method list", () => {
  it("the handshake checks exactly the methods the host guard wraps", () => {
    expect([...AUDIT_ADMIN_METHODS]).toEqual(AUDIT_ADMIN);
  });
});

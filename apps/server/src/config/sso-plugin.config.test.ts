import { describe, expect, it } from "vitest";

import { legacySsoEnvNames, loadSsoPluginConfig } from "./sso-plugin.config.js";

const BASE = "https://kb.example.com";

describe("loadSsoPluginConfig", () => {
  it("unset means no plugin", () => {
    expect(loadSsoPluginConfig({})).toEqual({ pluginName: null, redirectBaseUrl: null, allowPrivateNetwork: false });
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "  " }).pluginName).toBeNull();
  });

  it.each(["@knowhow/enterprise", "knowhow-sso", "@a/b.c_d-e"])("accepts %j", (name) => {
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: name, KNOWHOW_SSO_REDIRECT_BASE_URL: `${BASE}/` })).toEqual({ pluginName: name, redirectBaseUrl: BASE, allowPrivateNetwork: false });
  });

  it.each(["./x", "../x", "/abs/path", "file:///x", "node:fs", "https://evil.com/x.js", "@Knowhow/Enterprise", "Upper", "a..b", "@scope/", "a/b"])("rejects %j", (name) => {
    expect(() => loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: name, KNOWHOW_SSO_REDIRECT_BASE_URL: BASE })).toThrow("KNOWHOW_SSO_PLUGIN");
  });

  it("ignores a malformed redirect base when no plugin is named", () => {
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_REDIRECT_BASE_URL: "not a url" }).redirectBaseUrl).toBeNull();
  });

  it("requires the redirect base when a plugin is named", () => {
    expect(() => loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "p" })).toThrow("KNOWHOW_SSO_REDIRECT_BASE_URL is required");
  });

  it.each(["not a url", "http://kb.example.com", "https://kb.example.com/?x=1", "https://u:p@kb.example.com", "https://:p@kb.example.com", "https://kb.example.com/#f"])("rejects redirect base %j", (base) => {
    expect(() => loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "p", KNOWHOW_SSO_REDIRECT_BASE_URL: base })).toThrow("KNOWHOW_SSO_REDIRECT_BASE_URL");
  });

  it("allows http on loopback", () => {
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "p", KNOWHOW_SSO_REDIRECT_BASE_URL: "http://localhost:3000" }).redirectBaseUrl).toBe("http://localhost:3000");
  });

  it.each([["true", true], [" true ", true], ["TRUE", false], ["1", false], ["false", false], ["", false]])("KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK=%j gives %s", (value, expected) => {
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "p", KNOWHOW_SSO_REDIRECT_BASE_URL: BASE, KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK: value }).allowPrivateNetwork).toBe(expected);
  });

  it("defaults private-network access off when unset", () => {
    expect(loadSsoPluginConfig({ KNOWHOW_SSO_PLUGIN: "p", KNOWHOW_SSO_REDIRECT_BASE_URL: BASE }).allowPrivateNetwork).toBe(false);
  });
});

describe("legacySsoEnvNames", () => {
  it("lists the removed settings that are still set", () => {
    expect(legacySsoEnvNames({ ACCOUNTS_SSO_ENABLED: "true", ACCOUNTS_OIDC_ENCRYPTION_KEY: " k ", ACCOUNTS_OIDC_REDIRECT_BASE_URL: "" })).toEqual([
      "ACCOUNTS_SSO_ENABLED",
      "ACCOUNTS_OIDC_ENCRYPTION_KEY",
    ]);
  });

  it("treats ACCOUNTS_SSO_ENABLED=false as the old opt-out, not a leftover", () => {
    expect(legacySsoEnvNames({ ACCOUNTS_SSO_ENABLED: "false" })).toEqual([]);
    expect(legacySsoEnvNames({})).toEqual([]);
  });
});

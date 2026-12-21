import { describe, expect, it } from "vitest";

import { loadProjectsCredentialedConfig } from "./projects-credentialed.config.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const KEY2 = Buffer.alloc(32, 8).toString("base64");
const on = { enabled: true };

describe("loadProjectsCredentialedConfig", () => {
  it("is off by default, reads no key and ignores a bad one", () => {
    expect(loadProjectsCredentialedConfig({ enabled: false }, { PROJECTS_CREDENTIAL_ENCRYPTION_KEY: "garbage" })).toEqual({ enabled: false, previousKeys: [], confluenceAllowPrivateNetwork: false });
  });

  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable it (only the literal \"true\" does)", (v) => {
    expect(loadProjectsCredentialedConfig(on, { PROJECTS_CREDENTIALED_SOURCES_ENABLED: v }).enabled).toBe(false);
  });

  it("needs PROJECTS_ENABLED and the key, but not a mirror root", () => {
    const env = { PROJECTS_CREDENTIALED_SOURCES_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY };
    expect(() => loadProjectsCredentialedConfig({ enabled: false }, env)).toThrow(/requires PROJECTS_ENABLED/);
    expect(() => loadProjectsCredentialedConfig(on, { PROJECTS_CREDENTIALED_SOURCES_ENABLED: "true" })).toThrow(/PROJECTS_CREDENTIAL_ENCRYPTION_KEY/);
    expect(loadProjectsCredentialedConfig(on, env)).toMatchObject({ enabled: true, credentialKey: Buffer.alloc(32, 7), previousKeys: [] });
  });

  it("decodes previous keys and rejects a bad or repeated one, never echoing a key", () => {
    const env = { PROJECTS_CREDENTIALED_SOURCES_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY };
    expect(loadProjectsCredentialedConfig(on, { ...env, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: KEY2 }).previousKeys).toEqual([Buffer.alloc(32, 8)]);
    expect(() => loadProjectsCredentialedConfig(on, { ...env, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: KEY })).toThrow(/must not contain the current key/);
    expect(() => loadProjectsCredentialedConfig(on, { ...env, PROJECTS_CREDENTIAL_ENCRYPTION_KEY: "abc" })).toThrow(/exactly 32 bytes/);
    try {
      loadProjectsCredentialedConfig(on, { ...env, PROJECTS_CREDENTIAL_ENCRYPTION_KEY: "supersecretkeyvalue" });
    } catch (error) {
      expect(String(error)).not.toContain("supersecretkeyvalue");
    }
  });

  it("the private-network flag is separate and only the literal \"true\" enables it", () => {
    expect(loadProjectsCredentialedConfig(on, { PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK: "true" }).confluenceAllowPrivateNetwork).toBe(true);
    expect(loadProjectsCredentialedConfig(on, { PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK: "1" }).confluenceAllowPrivateNetwork).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import { loadCredentialKeys } from "./projects-credentials.config.js";
import { loadProjectsGithubConfig } from "./projects-github.config.js";

const KEY = Buffer.alloc(32, 1).toString("base64");
const KEY2 = Buffer.alloc(32, 2).toString("base64");
const on = { enabled: true };
const full = { PROJECTS_GITHUB_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_MIRROR_ROOT: "/var/lib/knowhow/mirrors", PROJECTS_GITHUB_PUBLIC_BASE_URL: "https://knowhow.example.com" };

describe("loadProjectsGithubConfig", () => {
  it("is off by default and needs nothing else", () => {
    expect(loadProjectsGithubConfig({ enabled: false }, {})).toMatchObject({ enabled: false, patEnabled: false, previousKeys: [] });
  });

  it.each(["TRUE", "1", "yes", "true ", ""])("%j does not enable either flag (only the literal \"true\" does)", (v) => {
    const c = loadProjectsGithubConfig(on, { PROJECTS_GITHUB_ENABLED: v, PROJECTS_GITHUB_PAT_ENABLED: v });
    expect([c.enabled, c.patEnabled]).toEqual([false, false]);
  });

  it("needs PROJECTS_ENABLED, the key, the mirror root and (for the app) the public url", () => {
    expect(() => loadProjectsGithubConfig({ enabled: false }, full)).toThrow(/requires PROJECTS_ENABLED/);
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_CREDENTIAL_ENCRYPTION_KEY: undefined })).toThrow(/PROJECTS_CREDENTIAL_ENCRYPTION_KEY/);
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_MIRROR_ROOT: undefined })).toThrow(/PROJECTS_MIRROR_ROOT/);
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_GITHUB_PUBLIC_BASE_URL: undefined })).toThrow(/PUBLIC_BASE_URL/);
  });

  it("accepts a complete configuration and decodes the keys", () => {
    const c = loadProjectsGithubConfig(on, { ...full, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: ` ${KEY2} ,` });
    expect(c.credentialKey).toEqual(Buffer.alloc(32, 1));
    expect(c.previousKeys).toEqual([Buffer.alloc(32, 2)]);
    expect(c.publicBaseUrl).toBe("https://knowhow.example.com");
  });

  it("the pasted-token flag stands alone: no public url, still key and volume", () => {
    const c = loadProjectsGithubConfig(on, { PROJECTS_GITHUB_PAT_ENABLED: "true", PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_MIRROR_ROOT: "/m" });
    expect(c).toMatchObject({ enabled: false, patEnabled: true });
    expect(() => loadProjectsGithubConfig(on, { PROJECTS_GITHUB_PAT_ENABLED: "true", PROJECTS_MIRROR_ROOT: "/m" })).toThrow(/PROJECTS_CREDENTIAL_ENCRYPTION_KEY/);
  });

  it.each([Buffer.alloc(16).toString("base64"), "not base64!!", Buffer.alloc(33).toString("base64")])("rejects a key of the wrong size (%s)", (k) => {
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_CREDENTIAL_ENCRYPTION_KEY: k })).toThrow(/exactly 32 bytes/);
  });

  it("rejects a previous key list that repeats the current key or has a bad entry", () => {
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: KEY })).toThrow(/must not contain the current key/);
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: "abc" })).toThrow(/PREVIOUS_KEYS/);
  });

  it.each(["relative/path", "/a/../b", "/a//b", ""])("rejects mirror root %j", (root) => {
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_MIRROR_ROOT: root })).toThrow(/PROJECTS_MIRROR_ROOT/);
  });

  it.each(["http://knowhow.example.com", "https://user:pw@k.example", "https://k.example/path", "https://k.example/?x=1", "ftp://k", "nope"])("rejects public url %j", (u) => {
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_GITHUB_PUBLIC_BASE_URL: u })).toThrow(/PUBLIC_BASE_URL/);
  });

  it("allows plain http only for localhost", () => {
    expect(loadProjectsGithubConfig(on, { ...full, PROJECTS_GITHUB_PUBLIC_BASE_URL: "http://localhost:8080" }).publicBaseUrl).toBe("http://localhost:8080");
  });

  it("reads and validates the mirror limits", () => {
    expect(loadProjectsGithubConfig(on, { ...full, PROJECTS_MIRROR_MAX_REPO_MB: "5" }).mirror.maxRepoBytes).toBe(5 * 1024 ** 2);
    expect(loadProjectsGithubConfig({ enabled: false }, {}).mirror.maxConcurrent).toBe(2);
    expect(() => loadProjectsGithubConfig(on, { ...full, PROJECTS_MIRROR_CONCURRENCY: "0" })).toThrow(/PROJECTS_MIRROR_CONCURRENCY/);
  });
});

describe("loadCredentialKeys (the rewrap tool: keys only, no mirror volume or public url)", () => {
  it("needs just the keys", () => {
    const k = loadCredentialKeys({ PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: KEY2 }, "rewrap");
    expect(k.credentialKey).toEqual(Buffer.alloc(32, 1));
    expect(k.previousKeys).toEqual([Buffer.alloc(32, 2)]);
  });

  it("refuses a missing key or a previous key equal to the current one", () => {
    expect(() => loadCredentialKeys({}, "rewrap")).toThrow(/PROJECTS_CREDENTIAL_ENCRYPTION_KEY/);
    expect(() => loadCredentialKeys({ PROJECTS_CREDENTIAL_ENCRYPTION_KEY: KEY, PROJECTS_CREDENTIAL_PREVIOUS_KEYS: KEY }, "rewrap")).toThrow(/must not contain the current key/);
  });
});

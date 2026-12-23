import { describe, expect, it } from "vitest";

import { DEFAULT_AGENT_NOTES_HTTP_PORT, loadAgentNotesConfig } from "./agent-notes.config.js";

describe("loadAgentNotesConfig", () => {
  it("ships dark with the spec defaults and port 3680", () => {
    expect(loadAgentNotesConfig({})).toEqual({
      enabled: false,
      port: 3680,
      trustedProxyCount: 0,
      keyTtlDays: 90,
      tenantCap: 5000,
      authorCap: 500,
      inboxMax: 1000,
      bodyMaxChars: 900,
      credentialBucket: { capacity: 30, refillPerSecond: 1 },
      tenantBucket: { capacity: 120, refillPerSecond: 2 },
      failureBucket: { capacity: 10, refillPerSecond: 1 },
      headersTimeoutMs: 10_000,
      requestTimeoutMs: 30_000,
    });
    expect(DEFAULT_AGENT_NOTES_HTTP_PORT).toBe(3680);
  });

  it.each(["TRUE", "1", "yes", "true ", "", "on"])("%j does not enable (only the literal \"true\" does)", (v) => {
    expect(loadAgentNotesConfig({ AGENT_NOTES_ENABLED: v }).enabled).toBe(false);
  });
  it("enables on the literal true", () => expect(loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }).enabled).toBe(true));

  it("reads overrides", () => {
    const c = loadAgentNotesConfig({
      AGENT_NOTES_HTTP_PORT: "3699",
      AGENT_NOTES_TRUSTED_PROXY_COUNT: "2",
      AGENT_NOTES_TENANT_CAP: "10",
      AGENT_NOTES_AUTHOR_CAP: "3",
      AGENT_NOTES_INBOX_MAX: "7",
      AGENT_NOTES_KEY_TTL_DAYS: "30",
      AGENT_NOTES_RATE_CREDENTIAL_CAPACITY: "5",
      AGENT_NOTES_RATE_TENANT_REFILL_PER_SEC: "0.5",
      AGENT_NOTES_RATE_FAILURE_IP_CAPACITY: "4",
    });
    expect(c).toMatchObject({ port: 3699, trustedProxyCount: 2, tenantCap: 10, authorCap: 3, inboxMax: 7, keyTtlDays: 30 });
    expect(c.credentialBucket).toEqual({ capacity: 5, refillPerSecond: 1 });
    expect(c.tenantBucket).toEqual({ capacity: 120, refillPerSecond: 0.5 });
    expect(c.failureBucket.capacity).toBe(4);
  });

  it("treats blank values as unset", () => {
    expect(loadAgentNotesConfig({ AGENT_NOTES_HTTP_PORT: " ", AGENT_NOTES_TENANT_CAP: "" }).tenantCap).toBe(5000);
  });

  it.each([
    ["AGENT_NOTES_HTTP_PORT", "0"],
    ["AGENT_NOTES_HTTP_PORT", "70000"],
    ["AGENT_NOTES_HTTP_PORT", "abc"],
    ["AGENT_NOTES_TRUSTED_PROXY_COUNT", "-1"],
    ["AGENT_NOTES_TRUSTED_PROXY_COUNT", "1.5"],
    ["AGENT_NOTES_TENANT_CAP", "0"],
    ["AGENT_NOTES_AUTHOR_CAP", "x"],
    ["AGENT_NOTES_INBOX_MAX", "-5"],
    ["AGENT_NOTES_KEY_TTL_DAYS", "0"],
    ["AGENT_NOTES_RATE_CREDENTIAL_REFILL_PER_SEC", "0"],
    ["AGENT_NOTES_RATE_TENANT_CAPACITY", "NaN"],
  ])("rejects %s=%s at boot, naming the variable", (name, value) => {
    expect(() => loadAgentNotesConfig({ [name]: value })).toThrow(name);
  });

  it("keeps requestTimeout at or above headersTimeout", () => {
    const c = loadAgentNotesConfig({ AGENT_NOTES_HEADERS_TIMEOUT_MS: "40000", AGENT_NOTES_REQUEST_TIMEOUT_MS: "1000" });
    expect(c.requestTimeoutMs).toBe(40_000);
  });
});

import { describe, expect, it } from "vitest";

import { DEFAULT_AGENT_NOTES_HTTP_PORT, loadAgentNotesConfig } from "./agent-notes.config.js";

describe("loadAgentNotesConfig", () => {
  it("ships dark with the spec defaults and port 3680", () => {
    expect(loadAgentNotesConfig({})).toEqual({
      enabled: false,
      privateEnabled: false,
      mcpWriteEnabled: false,
      observationsAdminEnabled: false,
      observationsJobEnabled: false,
      observationsJobIntervalMs: 3_600_000,
      port: 3680,
      trustedProxyCount: 0,
      keyTtlDays: 90,
      expiryEnabled: false,
      expiryIntervalMs: 3_600_000,
      expiryBatch: 100,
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
  it("OBSERVATIONS_ADMIN_ENABLED: literal true only, and refuses to boot without AGENT_NOTES_ENABLED", () => {
    for (const v of ["TRUE", "1", "yes", "", "on"]) expect(loadAgentNotesConfig({ OBSERVATIONS_ADMIN_ENABLED: v }).observationsAdminEnabled).toBe(false);
    expect(() => loadAgentNotesConfig({ OBSERVATIONS_ADMIN_ENABLED: "true" })).toThrow(/requires AGENT_NOTES_ENABLED=true/);
    expect(loadAgentNotesConfig({ OBSERVATIONS_ADMIN_ENABLED: "true", AGENT_NOTES_ENABLED: "true" }).observationsAdminEnabled).toBe(true);
  });
  it("OBSERVATIONS_JOB_ENABLED: default off, literal true only, needs the admin flag and the notes flag", () => {
    expect(loadAgentNotesConfig({}).observationsJobEnabled).toBe(false);
    expect(loadAgentNotesConfig({}).observationsJobIntervalMs).toBe(3_600_000);
    for (const v of ["TRUE", "1", "yes", "", "on"]) expect(loadAgentNotesConfig({ OBSERVATIONS_JOB_ENABLED: v }).observationsJobEnabled).toBe(false);
    expect(() => loadAgentNotesConfig({ OBSERVATIONS_JOB_ENABLED: "true", AGENT_NOTES_ENABLED: "true" })).toThrow(/requires OBSERVATIONS_ADMIN_ENABLED=true/);
    expect(() => loadAgentNotesConfig({ OBSERVATIONS_JOB_ENABLED: "true", OBSERVATIONS_ADMIN_ENABLED: "true" })).toThrow(/AGENT_NOTES_ENABLED=true/);
    const on = loadAgentNotesConfig({ OBSERVATIONS_JOB_ENABLED: "true", OBSERVATIONS_ADMIN_ENABLED: "true", AGENT_NOTES_ENABLED: "true", OBSERVATIONS_JOB_INTERVAL_MS: "60000" });
    expect(on.observationsJobEnabled).toBe(true);
    expect(on.observationsJobIntervalMs).toBe(60000);
  });
  it("S3: a default TTL without the expiry sweep refuses to boot (fail closed)", () => {
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "30" })).toThrow(/requires AGENT_NOTES_EXPIRY_ENABLED=true/);
    expect(loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "30", AGENT_NOTES_EXPIRY_ENABLED: "true" }).defaultTtlDays).toBe(30);
  });

  it("AGENT_NOTES_DEFAULT_TTL_DAYS: unset means never, a positive integer is read, junk or over the cap throws", () => {
    expect(loadAgentNotesConfig({}).defaultTtlDays).toBeUndefined();
    expect(loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "45", AGENT_NOTES_EXPIRY_ENABLED: "true" }).defaultTtlDays).toBe(45);
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "0", AGENT_NOTES_EXPIRY_ENABLED: "true" })).toThrow();
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "abc", AGENT_NOTES_EXPIRY_ENABLED: "true" })).toThrow();
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "99999", AGENT_NOTES_EXPIRY_ENABLED: "true" })).toThrow(/at most/);
  });
  it("expiry: on only for the literal true, interval and batch are positive integers", () => {
    expect(loadAgentNotesConfig({ AGENT_NOTES_EXPIRY_ENABLED: "TRUE" }).expiryEnabled).toBe(false);
    const c = loadAgentNotesConfig({ AGENT_NOTES_EXPIRY_ENABLED: "true", AGENT_NOTES_EXPIRY_INTERVAL_MS: "5000", AGENT_NOTES_EXPIRY_BATCH: "7" });
    expect([c.expiryEnabled, c.expiryIntervalMs, c.expiryBatch]).toEqual([true, 5000, 7]);
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_EXPIRY_BATCH: "0" })).toThrow();
    expect(() => loadAgentNotesConfig({ AGENT_NOTES_EXPIRY_INTERVAL_MS: "x" })).toThrow();
  });

  it("enables on the literal true", () => expect(loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }).enabled).toBe(true));

  it.each(["TRUE", "1", "", "garbage", "yes"])("AGENT_NOTES_PRIVATE_ENABLED=%j fails closed (only the literal \"true\" enables)", (v) => {
    expect(loadAgentNotesConfig({ AGENT_NOTES_PRIVATE_ENABLED: v }).privateEnabled).toBe(false);
  });
  it("AGENT_NOTES_PRIVATE_ENABLED=true enables private-by-default and is independent of AGENT_NOTES_ENABLED", () => {
    const c = loadAgentNotesConfig({ AGENT_NOTES_PRIVATE_ENABLED: "true" });
    expect(c.privateEnabled).toBe(true);
    expect(c.enabled).toBe(false);
  });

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

  it.each(["TRUE", "1", "yes", "false", "", " true"])("AGENT_NOTES_MCP_WRITE_ENABLED=%j stays off (literal true only)", (v) => {
    expect(loadAgentNotesConfig({ AGENT_NOTES_MCP_WRITE_ENABLED: v }).mcpWriteEnabled).toBe(false);
  });

  it("AGENT_NOTES_MCP_WRITE_ENABLED=true is independent of the listener flag but requires the private flag", () => {
    const c = loadAgentNotesConfig({ AGENT_NOTES_MCP_WRITE_ENABLED: "true", AGENT_NOTES_PRIVATE_ENABLED: "true" });
    expect(c).toMatchObject({ mcpWriteEnabled: true, enabled: false, privateEnabled: true });
  });

  it.each([undefined, "false", "TRUE", ""])("AGENT_NOTES_MCP_WRITE_ENABLED=true with AGENT_NOTES_PRIVATE_ENABLED=%j fails config load (tool text promises private-until-shared)", (priv) => {
    const env = { AGENT_NOTES_MCP_WRITE_ENABLED: "true", ...(priv !== undefined && { AGENT_NOTES_PRIVATE_ENABLED: priv }) };
    expect(() => loadAgentNotesConfig(env)).toThrow(/requires AGENT_NOTES_PRIVATE_ENABLED=true/);
  });
});

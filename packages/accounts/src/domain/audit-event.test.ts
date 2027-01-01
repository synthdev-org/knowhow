import { describe, expect, it } from "vitest";

import { auditEventWithinBounds, eventOutcome, isIsoUtcTimestamp, MAX_ACTION_LENGTH, normaliseAuditAction } from "./audit-event.js";

const ID = "3f2a9c1e-8b7d-4e5f-9a10-1234567890ab";

describe("normaliseAuditAction", () => {
  it.each([
    ["POST", "/api/accounts/api-keys", "POST /api/accounts/api-keys", []],
    ["DELETE", `/api/accounts/api-keys/${ID}`, "DELETE /api/accounts/api-keys/:id", [ID]],
    ["POST", `/api/accounts/conflicts/${ID.toUpperCase()}/dismiss`, "POST /api/accounts/conflicts/:id/dismiss", [ID]],
    ["PATCH", "/api/accounts/members/42/role", "PATCH /api/accounts/members/:id/role", []],
    ["PUT", "/api/accounts/audit/siem/", "PUT /api/accounts/audit/siem", []],
    ["POST", "/", "POST /", []],
    ["POST", "", "POST /", []],
    ["delete", "/api//members", "DELETE /api/members", []],
    ["PROPFIND", "/session", "OTHER /session", []],
    ["PROPFIND", "/x", "OTHER /:id", []],
  ])("%s %s", (method, path, action, targetIds) => {
    expect(normaliseAuditAction(method, path)).toEqual({ action, targetIds });
  });

  it("never lets caller-controlled text survive: newline, quote, markup, unicode, percent-escape and hex", () => {
    for (const hostile of ["note\nkey", 'a"b', "<script>", "caf\u00e9", "a%2Fb", "dead-beef-00", "UPPER", "1abc", "x".repeat(200), "ab_cd"]) {
      const { action } = normaliseAuditAction("POST", `/api/accounts/agent-notes/${hostile}`);
      expect(action).toBe("POST /api/accounts/agent-notes/:id");
    }
  });

  it("keeps a route word but turns a lowercase slug the caller chose (a connector or a note name) into :id", () => {
    expect(normaliseAuditAction("POST", "/api/accounts/connectors/main-confluence/engineering/retry").action).toBe("POST /api/accounts/connectors/:id/:id/retry");
    expect(normaliseAuditAction("POST", "/api/accounts/connectors/health/retry").action).toBe("POST /api/accounts/connectors/health/retry");
    expect(normaliseAuditAction("POST", `/${"a".repeat(32)}`).action).toBe("POST /:id");
  });

  it("cuts an over-long action at a segment boundary, so it stays a fixed point and never ends in a partial token", () => {
    for (const lead of [0, 1, 2, 3, 4, 5]) {
      const path = `/${[...Array.from({ length: lead }, () => "a".repeat(30)), ...Array.from({ length: 20 }, () => ID)].join("/")}`;
      const { action } = normaliseAuditAction("POST", path);
      expect(action.length).toBeLessThanOrEqual(MAX_ACTION_LENGTH);
      expect(action).toMatch(/^POST \/(([a-z]+|:id)(\/([a-z]+|:id))*)?$/);
      expect(normaliseAuditAction("POST", action.slice("POST ".length)).action).toBe(action);
    }
  });

  it("caps the length and lifts at most four uuids", () => {
    const long = normaliseAuditAction("POST", `/${Array.from({ length: 40 }, () => "segment-word").join("/")}`);
    expect(long.action.length).toBeLessThanOrEqual(MAX_ACTION_LENGTH);
    const many = normaliseAuditAction("POST", `/${Array.from({ length: 6 }, () => ID).join("/")}`);
    expect(many.targetIds).toHaveLength(4);
    expect(many.action).toBe("POST /:id/:id/:id/:id/:id/:id");
  });
});

describe("eventOutcome", () => {
  it.each([
    [0, "failed"],
    [200, "success"],
    [204, "success"],
    [302, "success"],
    [400, "failed"],
    [401, "denied"],
    [403, "denied"],
    [404, "failed"],
    [429, "failed"],
    [500, "failed"],
    [503, "failed"],
  ])("%i is %s", (status, outcome) => {
    expect(eventOutcome(status)).toBe(outcome);
  });
});

describe("auditEventWithinBounds", () => {
  const ok = {
    schemaVersion: 1, eventId: ID, occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:01Z", tenantId: "t", actor: { userId: ID, role: "member" },
    action: "POST /api/accounts/api-keys/:id", outcome: "success", status: 204, targetIds: [ID],
  };
  it.each([
    ["a well-formed event", ok, true],
    ["a github callback with status 0", { ...ok, action: "integrations.github_app.setup_callback", status: 0 }, true],
    ["the longest action and the highest status", { ...ok, action: "x".repeat(MAX_ACTION_LENGTH), status: 599 }, true],
    ["an empty action", { ...ok, action: "" }, false],
    ["an over-long action", { ...ok, action: "x".repeat(MAX_ACTION_LENGTH + 1) }, false],
    ["a newline in the action", { ...ok, action: "POST /x\n" }, false],
    ["markup in the action", { ...ok, action: "<b>" }, false],
    ["a numeric action", { ...ok, action: 5 }, false],
    ["an unknown outcome", { ...ok, outcome: "ok" }, false],
    ["status 600", { ...ok, status: 600 }, false],
    ["a negative status", { ...ok, status: -1 }, false],
    ["a fractional status", { ...ok, status: 1.5 }, false],
    ["a string status", { ...ok, status: "200" }, false],
    ["null", null, false],
    ["an array", [], false],
    ["an eventId that is not a UUID", { ...ok, eventId: "e1" }, false],
    ["a numeric eventId", { ...ok, eventId: 7 }, false],
    ["an occurredAt that is only a date", { ...ok, occurredAt: "2026-01-01" }, false],
    ["a recordedAt that is only a date", { ...ok, recordedAt: "2026-01-01" }, false],
    ["an occurredAt with an offset instead of Z", { ...ok, occurredAt: "2026-01-01T00:00:00+01:00" }, false],
    ["an occurredAt without a zone", { ...ok, occurredAt: "2026-01-01T00:00:00" }, false],
    ["an occurredAt with a date that does not exist", { ...ok, occurredAt: "2026-02-30T00:00:00Z" }, false],
    ["an occurredAt without seconds", { ...ok, occurredAt: "2026-01-01T00:00Z" }, false],
    ["an occurredAt with whole seconds", { ...ok, occurredAt: "2026-01-01T00:00:00Z" }, true],
    ["an occurredAt that does not parse", { ...ok, occurredAt: "9999-99-99T99:99:99Z" }, false],
    ["an occurredAt with a newline", { ...ok, occurredAt: "2026-01-01T00:00:00Z\n" }, false],
    ["an occurredAt that is not text", { ...ok, occurredAt: 1767225600000 }, false],
    ["a recordedAt with markup", { ...ok, recordedAt: "<b>2026-01-01</b>" }, false],
    ["a recordedAt that is far too long", { ...ok, recordedAt: `2026-01-01T00:00:00.${"0".repeat(40)}Z` }, false],
    ["the system actor", { ...ok, actor: { userId: "system", role: "system" } }, true],
    ["an actor that is neither a UUID nor system", { ...ok, actor: { userId: "u1", role: "admin" } }, false],
    ["an actor with text that breaks a line", { ...ok, actor: { userId: "a\u2028b", role: "admin" } }, false],
    ["an unknown actor role", { ...ok, actor: { userId: ID, role: "root" } }, false],
    ["no actor", { ...ok, actor: undefined }, false],
    ["four target ids", { ...ok, targetIds: [ID, ID, ID, ID] }, true],
    ["five target ids", { ...ok, targetIds: [ID, ID, ID, ID, ID] }, false],
    ["no target ids", { ...ok, targetIds: [] }, true],
    ["targetIds that is not a list", { ...ok, targetIds: ID }, false],
    ["a target id that is not text", { ...ok, targetIds: [5] }, false],
    ["an empty target id", { ...ok, targetIds: [""] }, false],
    ["an over-long target id", { ...ok, targetIds: ["a".repeat(65)] }, false],
    ["a target id with a quote", { ...ok, targetIds: ['a"b'] }, false],
    ["an IPv4 address", { ...ok, clientIp: "203.0.113.9" }, true],
    ["an IPv6 address", { ...ok, clientIp: "2001:db8::1" }, true],
    ["a clientIp that is not an IP", { ...ok, clientIp: "<script>" }, false],
    ["a clientIp that is a host name", { ...ok, clientIp: "example.com" }, false],
    ["a numeric clientIp", { ...ok, clientIp: 5 }, false],
    ["four numeric detail counters", { ...ok, detail: { a: 1, b: 2.5, c: 0, d: -3 } }, true],
    ["five detail counters", { ...ok, detail: { a: 1, b: 2, c: 3, d: 4, e: 5 } }, false],
    ["a text detail value", { ...ok, detail: { a: "x" } }, false],
    ["a non-finite detail value", { ...ok, detail: { a: Number.POSITIVE_INFINITY } }, false],
    ["a detail key with markup", { ...ok, detail: { "<b>": 1 } }, false],
    ["a detail that is a list", { ...ok, detail: [1] }, false],
  ])("judges %s", (_name, e, expected) => {
    expect(auditEventWithinBounds(e)).toBe(expected);
  });
});

describe("isIsoUtcTimestamp", () => {
  it.each([
    ["2026-01-01T00:00:00Z", true],
    ["2026-01-01T00:00:00.1Z", true],
    ["2026-01-01T00:00:00.12Z", true],
    ["2026-01-01T00:00:00.123Z", true],
    ["2026-01-01T00:00:00.Z", false],
    ["2026-01-01T00:00:00.1234Z", false],
    ["2026-01-01T00:00:00.1.2Z", false],
    ["2026-01-01T00:00:00+00:00", false],
    ["2026-02-30T00:00:00Z", false],
    ["2026-01-01", false],
  ])("judges %s", (v, expected) => {
    expect(isIsoUtcTimestamp(v)).toBe(expected);
  });

  it("refuses a 2 KB hostile string by shape alone (the pattern has one optional group and no nested quantifier)", () => {
    expect(isIsoUtcTimestamp(`2026-01-01T00:00:00${".1".repeat(1000)}Z`)).toBe(false);
    expect(isIsoUtcTimestamp(`2026-01-01T00:00:00.${"1".repeat(2000)}`)).toBe(false);
  });
});

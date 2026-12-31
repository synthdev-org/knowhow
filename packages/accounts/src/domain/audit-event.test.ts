import { describe, expect, it } from "vitest";

import { auditEventWithinBounds, eventOutcome, MAX_ACTION_LENGTH, normaliseAuditAction } from "./audit-event.js";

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
  const ok = { action: "POST /api/accounts/api-keys/:id", outcome: "success", status: 204 };
  it.each([
    [ok, true],
    [{ ...ok, action: "integrations.github_app.setup_callback", status: 0 }, true],
    [{ ...ok, action: "x".repeat(MAX_ACTION_LENGTH), status: 599 }, true],
    [{ ...ok, action: "" }, false],
    [{ ...ok, action: "x".repeat(MAX_ACTION_LENGTH + 1) }, false],
    [{ ...ok, action: "POST /x\n" }, false],
    [{ ...ok, action: "<b>" }, false],
    [{ ...ok, action: 5 }, false],
    [{ ...ok, outcome: "ok" }, false],
    [{ ...ok, status: 600 }, false],
    [{ ...ok, status: -1 }, false],
    [{ ...ok, status: 1.5 }, false],
    [{ ...ok, status: "200" }, false],
  ])("judges %j as %s", (e, expected) => {
    expect(auditEventWithinBounds(e)).toBe(expected);
  });
});

import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { auditClientIp, emitExplicitAuditEvent, registerAuditActor, watchForAudit } from "./audit-capture.js";

const actor = { userId: "u-1", tenantId: "t-1", role: "admin" } as const;

function setup() {
  const events: AuditEvent[] = [];
  const capture = { emitter: { emit: (e: AuditEvent) => void events.push(e) }, trustedProxyHops: 0, now: () => 1_700_000_000_000 };
  const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });
  const res = Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200 });
  watchForAudit(capture, req as never, res as never, "DELETE", "/api/accounts/api-keys/3f2a9c1e-8b7d-4e5f-9a10-1234567890ab");
  return { events, req, res };
}

describe("watchForAudit", () => {
  it("still records a mutation whose client left before the session resolved", () => {
    const { events, req, res } = setup();
    res.emit("close");
    expect(events).toHaveLength(0);
    registerAuditActor(req as never, actor);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: 0, outcome: "failed", tenantId: "t-1", action: "DELETE /api/accounts/api-keys/:id" });
    registerAuditActor(req as never, actor);
    expect(events).toHaveLength(1);
  });

  it("emits one event, not two, when an explicit event follows the late one", () => {
    const { events, req, res } = setup();
    res.emit("close");
    registerAuditActor(req as never, actor);
    emitExplicitAuditEvent({ emitter: { emit: (e: AuditEvent) => void events.push(e) }, trustedProxyHops: 0, now: () => 0 }, req as never, actor, "auth.logout", 204);
    expect(events).toHaveLength(1);
  });

  it("records nothing for a request that was answered without ever authenticating", () => {
    const { events, req, res } = setup();
    res.headersSent = true;
    res.statusCode = 401;
    res.emit("close");
    registerAuditActor(req as never, actor);
    expect(events).toHaveLength(0);
  });
});

describe("capture_failed", () => {
  const throwing = (counter: { add: (n: number, a?: Record<string, string>) => void }) => ({ emitter: { emit: () => { throw new Error("PLANTED"); } }, trustedProxyHops: 0, now: () => 0, counter });

  it("counts an event that was lost before it reached the emitter, on the edge hook and on an explicit event", () => {
    const adds: Array<[number, unknown]> = [];
    const capture = throwing({ add: (n, a) => void adds.push([n, a]) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });
    const res = Object.assign(new EventEmitter(), { headersSent: true, statusCode: 200 });
    watchForAudit(capture, req as never, res as never, "POST", "/api/accounts/logout");
    registerAuditActor(req as never, actor);
    res.emit("close");
    emitExplicitAuditEvent(capture, Object.assign(new EventEmitter(), { socket: {}, headers: {} }) as never, actor, "auth.login", 200);

    expect(adds).toEqual([[1, { outcome: "capture_failed" }], [1, { outcome: "capture_failed" }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PLANTED");
    warn.mockRestore();
  });

  it("still swallows the error when the meter itself throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const capture = throwing({ add: () => { throw new Error("meter"); } });

    expect(() => emitExplicitAuditEvent(capture, Object.assign(new EventEmitter(), { socket: {}, headers: {} }) as never, actor, "auth.login", 200)).not.toThrow();
  });
});

describe("auditClientIp", () => {
  it.each([
    ["1.2.3.4", "1.2.3.4"],
    ["::1", "::1"],
    ["2001:db8::7", "2001:db8::7"],
    ["::ffff:10.0.0.8", "::ffff:10.0.0.8"],
    ["1.2.3.4:5678", "1.2.3.4"],
    ["[2001:db8::7]:443", "2001:db8::7"],
    ["abcd", undefined],
    ["::::", undefined],
    ["1.2.3", undefined],
    ["300.1.1.1", undefined],
    ["300.1.1.1:80", undefined],
    ["[1.2.3.4]:80", undefined],
    ["[abcd]:80", undefined],
    ["2001:db8::7:443", "2001:db8::7:443"],
    ["fe80::1%eth0", undefined],
    ["unknown", undefined],
  ])("reduces %s to %s", (raw, want) => {
    expect(auditClientIp(raw)).toBe(want);
  });

  it("still emits the event, without clientIp, when the proxy-appended entry is not an address", () => {
    const events: AuditEvent[] = [];
    const capture = { emitter: { emit: (e: AuditEvent) => void events.push(e) }, trustedProxyHops: 1, now: () => 0 };
    for (const xff of ["abcd", "1.2.3.4:5678"]) {
      const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "10.0.0.1" }, headers: { "x-forwarded-for": xff } });
      const res = Object.assign(new EventEmitter(), { headersSent: true, statusCode: 200 });
      watchForAudit(capture, req as never, res as never, "POST", "/api/accounts/members/invite");
      registerAuditActor(req as never, actor);
      res.emit("close");
    }
    expect(events.map((e) => e.clientIp)).toEqual([undefined, "1.2.3.4"]);
  });
});

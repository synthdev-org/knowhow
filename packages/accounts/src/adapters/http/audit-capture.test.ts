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

  it("counts, and does not throw, when the clock fails inside the request-edge hook", () => {
    const adds: Array<[number, unknown]> = [];
    const capture = { emitter: { emit: () => undefined }, trustedProxyHops: 0, now: () => { throw new Error("CLOCK"); }, counter: { add: (n: number, a?: Record<string, string>) => void adds.push([n, a]) } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const req = Object.assign(new EventEmitter(), { socket: {}, headers: {} });

    expect(() => watchForAudit(capture, req as never, new EventEmitter() as never, "POST", "/api/accounts/logout")).not.toThrow();

    expect(adds).toEqual([[1, { outcome: "capture_failed" }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("CLOCK");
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
    ["1.2.3.4:999999", undefined],
    ["1.2.3.4:", undefined],
    ["1.2.3.4:80a", undefined],
    ["[::1]", undefined],
    ["[]:80", undefined],
    ["[::1]:", undefined],
    ["[::1]:80", "::1"],
  ])("reduces %s to %s", (raw, want) => {
    expect(auditClientIp(raw)).toBe(want);
  });

  it("answers a 2 KB hostile header without an address (a linear scan, no regex backtracking)", () => {
    for (const raw of [`1${".1".repeat(1000)}:`, `[${":".repeat(2000)}`, `${"1.".repeat(1000)}x:80`, `[${"a:".repeat(1000)}]:`, ":".repeat(2000)]) expect(auditClientIp(raw)).toBeUndefined();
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

describe("occurredAt is the request start", () => {
  function clocked(method: string) {
    let t = 1_700_000_000_000;
    const events: AuditEvent[] = [];
    const capture = { emitter: { emit: (e: AuditEvent) => void events.push(e) }, trustedProxyHops: 0, now: () => t };
    const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });
    const res = Object.assign(new EventEmitter(), { headersSent: true, statusCode: 204 });
    watchForAudit(capture, req as never, res as never, method, "/api/accounts/api-keys/3f2a9c1e-8b7d-4e5f-9a10-1234567890ab");
    return { events, req, res, capture, advance: (ms: number) => void (t += ms) };
  }
  const START = new Date(1_700_000_000_000).toISOString();

  it("stamps the edge event with the moment the request began, not when it closed", () => {
    const { events, req, res, advance } = clocked("DELETE");
    registerAuditActor(req as never, actor);
    advance(9_000);

    res.emit("close");

    expect(events.map((e) => e.occurredAt)).toEqual([START]);
  });

  it("stamps the late event of a client that left before the session resolved with the request start", () => {
    const { events, req, res, advance } = clocked("DELETE");
    res.headersSent = false;
    res.emit("close");
    advance(9_000);

    registerAuditActor(req as never, actor);

    expect(events.map((e) => e.occurredAt)).toEqual([START]);
  });

  it("stamps an explicit event, including one of a GET, with the request start", () => {
    for (const method of ["POST", "GET"]) {
      const { events, req, capture, advance } = clocked(method);
      advance(9_000);

      emitExplicitAuditEvent(capture, req as never, actor, "audit.export", 200);

      expect(events.map((e) => e.occurredAt)).toEqual([START]);
    }
  });

  it("falls back to the clock for an explicit event on a request the hook never saw", () => {
    const events: AuditEvent[] = [];
    const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });

    emitExplicitAuditEvent({ emitter: { emit: (e) => void events.push(e) }, trustedProxyHops: 0, now: () => 5_000 }, req as never, actor, "auth.login", 200);

    expect(events[0]?.occurredAt).toBe(new Date(5_000).toISOString());
  });
});

import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { emitExplicitAuditEvent, registerAuditActor, watchForAudit } from "./audit-capture.js";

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

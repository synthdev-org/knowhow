// lexlegis law (high level): the edge hook that turns a request into an audit event (docs/tenant-guides/audit-export.md).
// The REAL watchForAudit / registerAuditActor / emitExplicitAuditEvent run over fake request and response objects (event emitters), so the lifecycle
// (headers sent or not, close before or after the actor is known, explicit event already sent) is driven exactly.
// Properties:
//  - with no capture, or for GET/HEAD/OPTIONS, the response is never listened to (no `close` hook is registered at all);
//  - for a state-changing request exactly one event is emitted, at `close`, iff an actor was registered and no explicit event was sent for it;
//  - the status is the status line actually sent, or 0 when headers never went out (the client went away first), and the outcome follows from it;
//  - tenant, user and role come from the registered actor only; the action is the normalised route;
//  - a state-changing request whose client leaves (close, nothing sent) before the actor is known still yields exactly one event, status 0, once the actor registers, even when
//    an explicit event follows; one answered before the actor registered yields none;
//  - an explicit event emits once with no target ids and suppresses the edge event for the same request;
//  - a state-changing request whose client leaves with the actor known and no answer sent yields one event, status 0 and the route action, and a later explicit event (any of the six names)
//    adds none; on a GET, or when the explicit event came first, the explicit event is the one;
//  - every event of a request (edge, late or explicit, GET or not) carries `occurredAt` = the clock as it read when the request began, and the hook reads the clock once per request;
//  - clientIp is present only when it is a valid IP address (an `ip:port` or `[ip6]:port` entry is reduced to the address, anything else is omitted and the event is still emitted), and with 0 trusted hops comes from the socket, never from X-Forwarded-For;
//  - a throwing emitter never reaches the caller, is counted `capture_failed` once per lost event (and nothing is counted otherwise), and a failure in one request does not affect another's event.
import { EventEmitter } from "node:events";
import { isIP } from "node:net";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { emitExplicitAuditEvent, registerAuditActor, watchForAudit } from "../packages/accounts/src/adapters/http/audit-capture.ts";
import { eventOutcome, normaliseAuditAction } from "../packages/accounts/src/domain/audit-event.ts";

const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const PATHS = ["/api/accounts/api-keys/3f2a9c1e-8b7d-4e5f-9a10-1234567890ab", "/api/accounts/members/invite", "/api/accounts/x/%0d%0a/y", "/"];
const XFF = [undefined, "203.0.113.9", "198.51.100.1, 203.0.113.9", "spoof\r\nX: y, <script>", "::1", "not an ip at all", "300.300.300.300.300.300.300.300", "1.2.3.4:5678", "[2001:db8::7]:443", "abcd", "::::", "1.2.3.4:99999x", "fe80::1%eth0"];
const SOCKETS = ["127.0.0.1", "10.0.0.7", "::ffff:10.0.0.8"];
const WIRE_IP = (v: string) => /^[0-9a-fA-F:.]+$/.test(v) && isIP(v) !== 0;
const STATUSES = [200, 201, 204, 302, 400, 401, 403, 404, 409, 429, 500, 503];

const EXPLICIT_ACTIONS = ["auth.login", "auth.sso_login", "auth.logout", "audit.export", "integrations.github_app.manifest_callback", "integrations.github_app.setup_callback"] as const;

// The model: a valid IP is kept, `v4:port` and `[v6]:port` are reduced to the address, anything else is omitted; the event is emitted in every case.
function modelIp(v: string): string | undefined {
  const m = /^(?:(\d+\.\d+\.\d+\.\d+)|\[([^\]]+)\]):\d{1,5}$/.exec(v);
  if (m?.[1] !== undefined) return isIP(m[1]) === 4 ? m[1] : undefined;
  if (m?.[2] !== undefined) return isIP(m[2]) === 6 && WIRE_IP(m[2]) ? m[2] : undefined;
  return WIRE_IP(v) ? v : undefined;
}

class AuditCaptureLaw extends Law {
  events: AuditEvent[] = [];
  violations: string[] = [];
  throwing = false;
  thrown = 0;
  lost: Array<Record<string, string> | undefined> = [];
  now = 1_700_000_000_000;

  override runs() { return 60; }
  override maxActions() { return 10; }

  given() { this.events = []; this.violations = []; this.throwing = false; this.thrown = 0; this.lost = []; }

  /** `stamps` records every read of the clock: the hook reads it once, when the request starts, and every event of that request carries that reading. */
  private capture(hops: number) {
    const stamps: number[] = [];
    return { stamps, emitter: { emit: (e: AuditEvent) => { this.events.push(e); if (this.throwing) { this.thrown++; throw new Error("PLANTED-EMITTER"); } } }, trustedProxyHops: hops, now: () => { this.now += 1000; stamps.push(this.now); return this.now; }, counter: { add: (_v: number, a?: Record<string, string>) => void this.lost.push(a) } };
  }

  actions() {
    return [
      action(
        "request",
        {
          method: Gen.choice(METHODS), path: Gen.choice(PATHS), withCapture: Gen.choice([true, true, true, false]), hops: Gen.choice([0, 1]), xff: Gen.choice(XFF), socket: Gen.choice(SOCKETS),
          authenticated: Gen.bool(), authAfterClose: Gen.choice([false, false, false, true]), explicit: Gen.bool(), headersSent: Gen.bool(), status: Gen.choice(STATUSES), role: Gen.choice(["admin", "member"] as const), throwing: Gen.bool(),
        },
        (i) => {
          this.throwing = i.throwing;
          const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: i.socket }, headers: i.xff === undefined ? {} : { "x-forwarded-for": i.xff } });
          let listeners = 0;
          const res = Object.assign(new EventEmitter(), { headersSent: i.headersSent, statusCode: i.headersSent ? i.status : 200 });
          const origOn = res.on.bind(res);
          (res as { on: unknown }).on = (name: string, fn: (...a: unknown[]) => void) => { listeners++; return origOn(name, fn); };
          const actor = { userId: "u-1", tenantId: "tenant-z", role: i.role };
          const capture = i.withCapture ? this.capture(i.hops) : undefined;
          const before = this.events.length;
          const label = JSON.stringify({ ...i, throwing: undefined });
          try {
            watchForAudit(capture as never, req as never, res as never, i.method, i.path);
            if (i.authenticated && !i.authAfterClose) registerAuditActor(req as never, actor);
            if (i.explicit && i.authenticated && !i.authAfterClose) emitExplicitAuditEvent(capture as never, req as never, actor, "auth.login", 200);
            const afterExplicit = this.events.length - before;
            if (i.authenticated && i.authAfterClose) registerAuditActor(req as never, actor);
            res.emit("close");
            const added = this.events.slice(before);
            const watched = capture !== undefined && !SAFE.has(i.method);
            if (!watched && listeners !== 0) this.violations.push(`${label}: a close hook was registered`);
            const explicitDone = i.explicit && i.authenticated && !i.authAfterClose && capture !== undefined;
            const edgeExpected = watched && i.authenticated && !explicitDone ? 1 : 0;
            const expected = (explicitDone ? 1 : 0) + edgeExpected;
            if (afterExplicit !== (explicitDone ? 1 : 0)) this.violations.push(`${label}: explicit emitted ${afterExplicit}`);
            if (added.length !== expected) this.violations.push(`${label}: ${added.length} events, expected ${expected}`);
            const edge = explicitDone ? undefined : added[added.length - 1];
            if (edgeExpected === 1 && edge) {
              const wantStatus = i.headersSent ? i.status : 0;
              const n = normaliseAuditAction(i.method, i.path);
              if (edge.status !== wantStatus || edge.outcome !== eventOutcome(wantStatus)) this.violations.push(`${label}: status/outcome ${edge.status}/${edge.outcome}`);
              if (edge.action !== n.action || JSON.stringify(edge.targetIds) !== JSON.stringify(n.targetIds)) this.violations.push(`${label}: action ${edge.action}`);
            }
            for (const e of added) {
              if (e.tenantId !== "tenant-z" || e.actor.userId !== "u-1" || e.actor.role !== i.role) this.violations.push(`${label}: identity ${JSON.stringify(e.actor)} ${e.tenantId}`);
              if (e.clientIp !== undefined) {
                if (modelIp(e.clientIp) !== e.clientIp) this.violations.push(`${label}: clientIp ${JSON.stringify(e.clientIp)}`);
                if (i.hops === 0 && e.clientIp !== i.socket) this.violations.push(`${label}: clientIp ${e.clientIp} is not the socket address with 0 hops`);
              }
              if (i.hops === 1 && i.xff !== undefined) {
                const entry = i.xff.split(",").pop()?.trim() ?? "";
                const want = modelIp(entry);
                if (e.clientIp !== want) this.violations.push(`${label}: clientIp ${e.clientIp}, the proxy-appended entry is ${want}`);
              }
              if (i.hops === 0 && e.clientIp === undefined && modelIp(i.socket) !== undefined) this.violations.push(`${label}: clientIp missing`);
              if (Number.isNaN(Date.parse(e.occurredAt)) || new Date(e.occurredAt).toISOString() !== e.occurredAt) this.violations.push(`${label}: occurredAt ${e.occurredAt}`);
              if (capture !== undefined && (capture.stamps.length !== 1 || e.occurredAt !== new Date(capture.stamps[0]!).toISOString())) this.violations.push(`${label}: occurredAt ${e.occurredAt} is not the request start ${JSON.stringify(capture.stamps)}`);
              if (e.action === "auth.login" && e.targetIds.length !== 0) this.violations.push(`${label}: explicit event has targets`);
            }
          } catch (err) {
            this.violations.push(`${label}: threw ${String(err)}`);
          }
        },
      ),
      action(
        "disconnectBeforeSession",
        { method: Gen.choice(METHODS), headersSent: Gen.bool(), explicit: Gen.bool(), twice: Gen.bool(), role: Gen.choice(["admin", "member"] as const) },
        (i) => {
          this.throwing = false;
          const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });
          const res = Object.assign(new EventEmitter(), { headersSent: i.headersSent, statusCode: 200 });
          const actor = { userId: "u-1", tenantId: "tenant-z", role: i.role };
          const capture = this.capture(0);
          const before = this.events.length;
          const label = `disconnectBeforeSession ${JSON.stringify(i)}`;
          try {
            watchForAudit(capture as never, req as never, res as never, i.method, PATHS[0] ?? "/");
            res.emit("close");
            if (this.events.length !== before) this.violations.push(`${label}: emitted before any actor`);
            registerAuditActor(req as never, actor);
            if (i.explicit) emitExplicitAuditEvent(capture as never, req as never, actor, "auth.logout", 204);
            if (i.twice) registerAuditActor(req as never, actor);
            const added = this.events.slice(before);
            const expected = SAFE.has(i.method) || i.headersSent ? (i.explicit ? 1 : 0) : 1;
            if (added.length !== expected) this.violations.push(`${label}: ${added.length} events, expected ${expected}`);
            const e = added[0];
            for (const x of added) if (capture.stamps.length !== 1 || x.occurredAt !== new Date(capture.stamps[0]!).toISOString()) this.violations.push(`${label}: occurredAt ${x.occurredAt} is not the request start ${JSON.stringify(capture.stamps)}`);
            if (!SAFE.has(i.method) && !i.headersSent && e && (e.status !== 0 || e.outcome !== "failed" || e.tenantId !== "tenant-z" || e.actor.userId !== "u-1")) this.violations.push(`${label}: ${JSON.stringify([e.status, e.outcome, e.tenantId])}`);
          } catch (err) {
            this.violations.push(`${label}: threw ${String(err)}`);
          }
        },
      ),
      // The actor is known, the client leaves before any answer, and the handler still reaches an explicit emit: one event for the request, in either order.
      action(
        "disconnectBeforeAnswer",
        { method: Gen.choice(METHODS), explicitAction: Gen.choice([...EXPLICIT_ACTIONS]), closeFirst: Gen.bool(), role: Gen.choice(["admin", "member"] as const) },
        (i) => {
          this.throwing = false;
          const req = Object.assign(new EventEmitter(), { socket: { remoteAddress: "127.0.0.1" }, headers: {} });
          const res = Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200 });
          const actor = { userId: "u-1", tenantId: "tenant-z", role: i.role };
          const capture = this.capture(0);
          const before = this.events.length;
          const label = `disconnectBeforeAnswer ${JSON.stringify(i)}`;
          try {
            watchForAudit(capture as never, req as never, res as never, i.method, PATHS[1] ?? "/");
            registerAuditActor(req as never, actor);
            if (i.closeFirst) res.emit("close");
            emitExplicitAuditEvent(capture as never, req as never, actor, i.explicitAction, 200);
            if (!i.closeFirst) res.emit("close");
            const added = this.events.slice(before);
            if (added.length !== 1) { this.violations.push(`${label}: ${added.length} events, expected 1`); return; }
            const e = added[0];
            if (capture.stamps.length !== 1 || e?.occurredAt !== new Date(capture.stamps[0]!).toISOString()) this.violations.push(`${label}: occurredAt ${e?.occurredAt} is not the request start ${JSON.stringify(capture.stamps)}`);
            // Closed first on a state-changing route: the edge event says what the client saw (nothing). Otherwise the handler's own explicit event stands.
            const edge = i.closeFirst && !SAFE.has(i.method);
            const wantAction = edge ? normaliseAuditAction(i.method, PATHS[1] ?? "/").action : i.explicitAction;
            if (e?.action !== wantAction || e.status !== (edge ? 0 : 200)) this.violations.push(`${label}: ${JSON.stringify([e?.action, e?.status])}`);
          } catch (err) {
            this.violations.push(`${label}: threw ${String(err)}`);
          }
        },
      ),
    ];
  }

  check(c: C) {
    const ids = this.events.map((e) => e.eventId);
    if (new Set(ids).size !== ids.length) this.violations.push("duplicate eventId");
    // An event lost on its way to the emitter is counted `capture_failed`, once each, and nothing else is.
    if (this.lost.length !== this.thrown || this.lost.some((a) => JSON.stringify(a) !== JSON.stringify({ outcome: "capture_failed" }))) this.violations.push(`${this.thrown} events lost, counted ${JSON.stringify(this.lost)}`);
    if (JSON.stringify(this.events).includes("PLANTED")) this.violations.push("emitter error text reached an event");
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditCaptureLaw());

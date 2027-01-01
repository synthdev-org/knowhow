// Edge capture of audit events (docs/tenant-guides/audit-export.md). One hook in the request dispatcher turns every authenticated,
// state-changing request into one event, so no handler needs its own call and a new route is covered without an edit.
// The actor comes from a WeakMap filled by `resolveAuthenticatedSession`, so a request that never authenticated has no actor and is not
// recorded. The hook listens to `close`, not `finish`: `finish` never fires when the client goes away, yet the mutation may have run.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";

import type { AuditEvent } from "@knowhow/tier1-ports";

import type { AuditEmitter } from "../../domain/audit-emitter.js";
import type { MetricCounter } from "../../domain/authentication-method.js";
import { eventOutcome, normaliseAuditAction } from "../../domain/audit-event.js";
import { clientIpFrom } from "./client-ip.js";

export interface AuditActor {
  userId: string;
  tenantId: string;
  role: "admin" | "member";
}

export interface AuditCapture {
  emitter: AuditEmitter;
  trustedProxyHops: number;
  now: () => number;
  /** The emit counter: an event lost before it reached the emitter is counted `capture_failed`. */
  counter?: MetricCounter;
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const actors = new WeakMap<IncomingMessage, AuditActor>();
// Requests that already produced an explicit event (login, logout, export): the edge hook must not add a second one.
const explicitlyEmitted = new WeakSet<IncomingMessage>();
// When the request began (the edge hook's first look at it): an event says when the action was asked for, not when the handler or the client got done.
const startedAt = new WeakMap<IncomingMessage, number>();
// The client address of a state-changing request, read at its start: an explicit event emitted after the client has gone would otherwise find no socket address.
const clientIps = new WeakMap<IncomingMessage, string>();

// Never reaches the request, but is not silent either. Error name only, and no tenant to name: the event was not built.
function swallowed(capture: AuditCapture, error: unknown): void {
  try {
    capture.counter?.add(1, { outcome: "capture_failed" });
  } catch {
    // A broken meter must not reach the request.
  }
  // eslint-disable-next-line no-console
  console.warn("accounts: audit capture failed", { error: error instanceof Error ? error.name : "unknown" });
}

// The client left before the session resolved, yet the handler keeps running and may still mutate: the event is emitted once the actor is known.
const lateEmitters = new WeakMap<IncomingMessage, (actor: AuditActor) => void>();
// Requests whose edge event is already out because the client left first (late, or at close with the actor known): an explicit event
// the handler emits afterwards for the same request would be a second one.
const edgeEmitted = new WeakSet<IncomingMessage>();

/** Called by `resolveAuthenticatedSession` once a session resolved. */
export function registerAuditActor(req: IncomingMessage, actor: AuditActor): void {
  actors.set(req, actor);
  const late = lateEmitters.get(req);
  if (late === undefined) return;
  lateEmitters.delete(req);
  edgeEmitted.add(req);
  late(actor);
}

// The address can come from a header, so only a real IP literal is kept: `ip:port` and `[ip6]:port` are reduced to the address, anything else is dropped (the event is still emitted).
// The charset check also keeps out IPv6 zone ids (`fe80::1%eth0`), which `net.isIP` accepts.
const IP_CHARS = /^[0-9a-fA-F:.]{2,45}$/;

const isPort = (s: string): boolean => s.length >= 1 && s.length <= 5 && [...s].every((c) => c >= "0" && c <= "9");

// Splits `[v6]:port` and `v4:port` by scanning (no regex, so no backtracking on a hostile header). Anything else comes back whole.
// A bare `host:port` needs an all-digit tail, so an IPv6 literal (more colons in the tail) is never cut.
function splitPort(raw: string): { host: string; bracketed: boolean } {
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]:");
    return end > 1 && isPort(raw.slice(end + 2)) ? { host: raw.slice(1, end), bracketed: true } : { host: raw, bracketed: false };
  }
  const colon = raw.indexOf(":");
  return colon > 0 && isPort(raw.slice(colon + 1)) ? { host: raw.slice(0, colon), bracketed: false } : { host: raw, bracketed: false };
}

export function auditClientIp(raw: string): string | undefined {
  const { host, bracketed } = splitPort(raw);
  const family = IP_CHARS.test(host) ? isIP(host) : 0;
  return family !== 0 && (!bracketed || family === 6) ? host : undefined; // brackets only wrap IPv6
}

function ipOf(capture: AuditCapture, req: IncomingMessage): string | undefined {
  return auditClientIp(clientIpFrom(req, capture.trustedProxyHops));
}

function build(occurredAtMs: number, ip: string | undefined, actor: AuditActor, action: string, targetIds: string[], status: number): AuditEvent {
  return {
    schemaVersion: 1,
    eventId: randomUUID(),
    occurredAt: new Date(occurredAtMs).toISOString(),
    tenantId: actor.tenantId,
    actor: { userId: actor.userId, role: actor.role },
    action,
    outcome: eventOutcome(status),
    status,
    targetIds,
    ...(ip === undefined ? {} : { clientIp: ip }),
  };
}

/** An explicit event (`auth.login`, `auth.sso_login`, `auth.logout`, `audit.export`, `integrations.github_app.*_callback`). Never throws. */
export function emitExplicitAuditEvent(capture: AuditCapture | undefined, req: IncomingMessage, actor: AuditActor, action: string, status: number): void {
  if (capture === undefined || edgeEmitted.has(req)) return;
  try {
    explicitlyEmitted.add(req);
    capture.emitter.emit(build(startedAt.get(req) ?? capture.now(), clientIps.get(req) ?? ipOf(capture, req), actor, action, [], status));
  } catch (error) {
    swallowed(capture, error);
  }
}

/** Registers the close hook for a state-changing request. A no-op for GET, HEAD and OPTIONS, and with no capture configured. */
export function watchForAudit(capture: AuditCapture | undefined, req: IncomingMessage, res: ServerResponse, method: string, pathname: string): void {
  if (capture === undefined) return;
  // Called first in the request dispatcher: nothing the capture reads (the clock, the socket address) may fail the request.
  try {
    watch(capture, req, res, method, pathname);
  } catch (error) {
    swallowed(capture, error);
  }
}

function watch(capture: AuditCapture, req: IncomingMessage, res: ServerResponse, method: string, pathname: string): void {
  // Stamped for every method: an explicit event of a GET (the export, a GitHub callback) uses it too.
  const occurredAtMs = capture.now();
  startedAt.set(req, occurredAtMs);
  if (SAFE_METHODS.has(method)) return;
  // Read now: once the client has gone the socket no longer knows its address.
  const ip = ipOf(capture, req);
  if (ip !== undefined) clientIps.set(req, ip);
  const emitFor = (actor: AuditActor, status: number): void => {
    try {
      if (explicitlyEmitted.has(req)) return;
      const { action, targetIds } = normaliseAuditAction(method, pathname);
      capture.emitter.emit(build(occurredAtMs, ip, actor, action, targetIds, status));
    } catch (error) {
      swallowed(capture, error);
    }
  };
  res.on("close", () => {
    const actor = actors.get(req);
    // headersSent false means the client went away (or the handler died) before any answer: status 0.
    if (actor !== undefined) {
      // No answer was sent: the handler may still reach an explicit emit (`auth.logout`), which must not add a second event.
      if (!res.headersSent) edgeEmitted.add(req);
      emitFor(actor, res.headersSent ? res.statusCode : 0);
    }
    // No actor and no answer yet: the session may still be resolving, and the handler goes on after a disconnect. Emit when it does.
    else if (!res.headersSent) lateEmitters.set(req, (late) => {
      emitFor(late, 0);
    });
  });
}

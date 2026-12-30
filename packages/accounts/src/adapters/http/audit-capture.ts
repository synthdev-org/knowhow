// Edge capture of audit events (docs/tenant-guides/audit-export.md). One hook in the request dispatcher turns every authenticated,
// state-changing request into one event, so no handler needs its own call and a new route is covered without an edit.
// The actor comes from a WeakMap filled by `resolveAuthenticatedSession`, so a request that never authenticated has no actor and is not
// recorded. The hook listens to `close`, not `finish`: `finish` never fires when the client goes away, yet the mutation may have run.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AuditEvent } from "@knowhow/tier1-ports";

import type { AuditEmitter } from "../../domain/audit-emitter.js";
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
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const actors = new WeakMap<IncomingMessage, AuditActor>();
// Requests that already produced an explicit event (login, logout, export): the edge hook must not add a second one.
const explicitlyEmitted = new WeakSet<IncomingMessage>();

// Never reaches the request, but is not silent either. Error name only, and no tenant to name: the event was not built.
function swallowed(error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn("accounts: audit capture failed", { error: error instanceof Error ? error.name : "unknown" });
}

/** Called by `resolveAuthenticatedSession` once a session resolved. */
export function registerAuditActor(req: IncomingMessage, actor: AuditActor): void {
  actors.set(req, actor);
}

// Closed charset: the address can come from a header, so anything that is not an IPv4/IPv6 literal is dropped.
const IP_LITERAL = /^[0-9a-fA-F:.]{2,45}$/;

function ipOf(capture: AuditCapture, req: IncomingMessage): string | undefined {
  const ip = clientIpFrom(req, capture.trustedProxyHops);
  return IP_LITERAL.test(ip) ? ip : undefined;
}

function build(capture: AuditCapture, ip: string | undefined, actor: AuditActor, action: string, targetIds: string[], status: number): AuditEvent {
  return {
    schemaVersion: 1,
    eventId: randomUUID(),
    occurredAt: new Date(capture.now()).toISOString(),
    tenantId: actor.tenantId,
    actor: { userId: actor.userId, role: actor.role },
    action,
    outcome: eventOutcome(status),
    status,
    targetIds,
    ...(ip === undefined ? {} : { clientIp: ip }),
  };
}

/** An explicit event (`auth.login`, `auth.sso_login`, `auth.logout`, `audit.export`). Never throws. */
export function emitExplicitAuditEvent(capture: AuditCapture | undefined, req: IncomingMessage, actor: AuditActor, action: string, status: number): void {
  if (capture === undefined) return;
  try {
    explicitlyEmitted.add(req);
    capture.emitter.emit(build(capture, ipOf(capture, req), actor, action, [], status));
  } catch (error) {
    swallowed(error);
  }
}

/** Registers the close hook for a state-changing request. A no-op for GET, HEAD and OPTIONS, and with no capture configured. */
export function watchForAudit(capture: AuditCapture | undefined, req: IncomingMessage, res: ServerResponse, method: string, pathname: string): void {
  if (capture === undefined || SAFE_METHODS.has(method)) return;
  // Read now: once the client has gone the socket no longer knows its address.
  const ip = ipOf(capture, req);
  res.on("close", () => {
    try {
      const actor = actors.get(req);
      if (actor === undefined || explicitlyEmitted.has(req)) return;
      const { action, targetIds } = normaliseAuditAction(method, pathname);
      // headersSent false means the client went away (or the handler died) before any answer: status 0.
      capture.emitter.emit(build(capture, ip, actor, action, targetIds, res.headersSent ? res.statusCode : 0));
    } catch (error) {
      swallowed(error);
    }
  });
}

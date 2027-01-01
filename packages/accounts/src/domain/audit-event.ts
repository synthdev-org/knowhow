// Pure rules for the audit events the host emits (the plugin stores them; see @knowhow/tier1-ports audit-export.ts).
// The action is derived from the request path with a closed charset, so a hostile path can never put a newline, a quote or markup
// into an export line, and no user-controlled text (note keys, names, tokens) ever reaches an event.
import type { AuditOutcome } from "@knowhow/tier1-ports";

import { isIpAddress } from "./ip-address.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The static words of the accounts route table. A segment outside it is caller-controlled (a connector, a note key, a group name) and must not reach an event.
// audit-event-vocabulary.test.ts checks this list against the route table in adapters/http, so a new route word cannot be forgotten and a removed one cannot linger.
export const AUDIT_ROUTE_WORDS: ReadonlySet<string> = new Set([
  "accept", "accounts", "activity", "agent-keys", "agent-notes", "api", "api-keys", "audit", "bulk-approve", "callback", "clear-quarantine", "confirm", "conflicts",
  "confluence-export-config", "confluence-pages", "connections", "connectors", "convention-rules", "csrf", "decision", "dismiss", "disable", "enrichment-config", "entries",
  "events", "failing-documents", "github", "groups", "health", "indexing-default", "indexing-policies", "install", "invitations", "invite", "invite-link", "join",
  "llm-usage", "login", "login-method", "logout", "manifest-callback", "members", "memory-costing", "mine", "oauth-clients", "password-reset", "policy", "preview",
  "project-repo-candidates", "projects", "purge", "redeliver", "register", "repositories", "request", "retention", "retry", "revert", "role", "session", "setup-callback", "siem",
  "sources", "spend", "sso", "sso-config", "start", "status", "summary", "test", "total-cost", "webhook-containers", "webhook-health", "webhook-tokens", "wiki",
]);
const VERBS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const MAX_ACTION_LENGTH = 128;
export const MAX_TARGET_IDS = 4;
const MAX_DETAIL_KEYS = 4;
/** Every action the host emits fits this: a normalised route (`A-Z a-z / : -` and a space) or an explicit dotted name (`audit.export`, `integrations.github_app.setup_callback`). */
export const AUDIT_ACTION_PATTERN = /^[A-Za-z0-9_.:/ -]+$/;
export const AUDIT_OUTCOMES: readonly AuditOutcome[] = ["success", "denied", "failed"];
const MAX_TARGET_ID_LENGTH = 64;
/** ISO 8601 UTC with a `Z`: `YYYY-MM-DDTHH:MM:SS` and up to three fraction digits (what `Date.toISOString()` writes). */
export const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d|\.\d\d|\.\d\d\d)?Z$/;
const TARGET_ID_CHARS = /^[A-Za-z0-9_-]+$/;
const DETAIL_KEY_CHARS = /^[A-Za-z0-9_.:-]+$/;
const ACTOR_ROLES: readonly unknown[] = ["admin", "member", "system"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * A full ISO 8601 UTC instant that parses and whose date part survives a round trip (`Date.parse` rolls 2026-02-30 over to March 2).
 * The closed shape keeps anything a line of text could break on out; a date-only string or an offset form is refused.
 */
export function isIsoUtcTimestamp(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_UTC.test(v)) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v.slice(0, 10);
}

/**
 * What a stored event read back from the plugin must satisfy before the host relays it (an export line must never carry markup, a newline or a wild value).
 * Mirrors `AuditEvent` in @knowhow/tier1-ports: eventId is a UUID, both timestamps full ISO 8601 UTC (`2026-01-01T00:00:00.000Z`; a date alone is refused), the actor a UUID (or `system`) with a known role, at most 4 short
 * target ids, an optional IP literal, and `detail` at most 4 numeric counters. Beyond the seam's own words: target ids are held to a closed charset and a length.
 * `tenantId` is checked against the session by the caller. Never throws.
 */
export function auditEventWithinBounds(e: unknown): boolean {
  if (!isRecord(e)) return false;
  const { action, outcome, status, eventId, occurredAt, recordedAt, actor, targetIds, clientIp, detail } = e;
  // Every check is a pure boolean over one field, so all run and none can throw.
  return [
    isAction(action),
    AUDIT_OUTCOMES.includes(outcome as AuditOutcome),
    isHttpStatus(status),
    isUuid(eventId),
    isIsoUtcTimestamp(occurredAt),
    isIsoUtcTimestamp(recordedAt),
    actorWithinBounds(actor),
    targetIdsWithinBounds(targetIds),
    clientIp === undefined || (typeof clientIp === "string" && isIpAddress(clientIp)),
    detail === undefined || detailWithinBounds(detail),
  ].every(Boolean);
}

const isAction = (v: unknown): boolean => typeof v === "string" && v.length >= 1 && v.length <= MAX_ACTION_LENGTH && AUDIT_ACTION_PATTERN.test(v);
const isHttpStatus = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 599;
const isUuid = (v: unknown): boolean => typeof v === "string" && UUID.test(v);

function actorWithinBounds(actor: unknown): boolean {
  return isRecord(actor) && ACTOR_ROLES.includes(actor.role) && (actor.userId === "system" || isUuid(actor.userId));
}

function targetIdsWithinBounds(ids: unknown): boolean {
  return Array.isArray(ids) && ids.length <= MAX_TARGET_IDS && ids.every((t) => typeof t === "string" && t.length >= 1 && t.length <= MAX_TARGET_ID_LENGTH && TARGET_ID_CHARS.test(t));
}

function detailWithinBounds(detail: unknown): boolean {
  if (!isRecord(detail)) return false;
  const entries = Object.entries(detail);
  return entries.length <= MAX_DETAIL_KEYS && entries.every(([k, v]) => k.length >= 1 && k.length <= 64 && DETAIL_KEY_CHARS.test(k) && typeof v === "number" && Number.isFinite(v));
}

export interface NormalisedAction {
  action: string;
  targetIds: string[];
}

/**
 * `POST /api/accounts/api-keys/3f2a...` becomes `{ action: "POST /api/accounts/api-keys/:id", targetIds: ["3f2a..."] }`.
 * A segment survives only if it is a word of the accounts route table (`AUDIT_ROUTE_WORDS`); every other segment (uuid, number, hex, a slug the
 * caller chose, a percent-escape) becomes `:id`, and uuid-shaped ones are lifted into `targetIds` (lowercased, at most 4).
 * Never throws; the output charset is `A-Z a-z / : -` plus a space and is at most 128 chars.
 */
export function normaliseAuditAction(method: string, pathname: string): NormalisedAction {
  const verb = VERBS.has(method.toUpperCase()) ? method.toUpperCase() : "OTHER";
  const targetIds: string[] = [];
  const segments = pathname
    .split("/")
    .filter((s) => s !== "")
    .map((s) => {
      if (AUDIT_ROUTE_WORDS.has(s)) return s;
      if (UUID.test(s) && targetIds.length < MAX_TARGET_IDS) targetIds.push(s.toLowerCase());
      return ":id";
    });
  // Cut at a segment boundary: a blind slice could leave `:i` or a trailing `/`, and the result would no longer normalise to itself.
  let action = `${verb} /`;
  for (const [i, segment] of segments.entries()) {
    const next = `${action}${i === 0 ? "" : "/"}${segment}`;
    if (next.length > MAX_ACTION_LENGTH) break;
    action = next;
  }
  return { action, targetIds };
}

/** 2xx and 3xx succeeded, 401 and 403 were refused, everything else (including 0, no response sent) failed. */
export function eventOutcome(status: number): AuditOutcome {
  if (status >= 200 && status < 400) return "success";
  if (status === 401 || status === 403) return "denied";
  return "failed";
}

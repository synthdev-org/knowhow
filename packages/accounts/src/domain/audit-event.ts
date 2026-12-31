// Pure rules for the audit events the host emits (the plugin stores them; see @knowhow/tier1-ports audit-export.ts).
// The action is derived from the request path with a closed charset, so a hostile path can never put a newline, a quote or markup
// into an export line, and no user-controlled text (note keys, names, tokens) ever reaches an event.
import type { AuditOutcome } from "@knowhow/tier1-ports";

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
/** Every action the host emits fits this: a normalised route (`A-Z a-z / : -` and a space) or an explicit dotted name (`audit.export`, `integrations.github_app.setup_callback`). */
export const AUDIT_ACTION_PATTERN = /^[A-Za-z0-9_.:/ -]+$/;
export const AUDIT_OUTCOMES: readonly AuditOutcome[] = ["success", "denied", "failed"];
/** What a stored event read back from the plugin must satisfy before the host relays it (an export line must never carry markup, a newline or a wild value). */
export function auditEventWithinBounds(e: { action: unknown; outcome: unknown; status: unknown }): boolean {
  return (
    typeof e.action === "string" && e.action.length >= 1 && e.action.length <= MAX_ACTION_LENGTH && AUDIT_ACTION_PATTERN.test(e.action) &&
    AUDIT_OUTCOMES.includes(e.outcome as AuditOutcome) &&
    typeof e.status === "number" && Number.isInteger(e.status) && e.status >= 0 && e.status <= 599
  );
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

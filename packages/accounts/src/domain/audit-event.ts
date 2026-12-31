// Pure rules for the audit events the host emits (the plugin stores them; see @knowhow/tier1-ports audit-export.ts).
// The action is derived from the request path with a closed charset, so a hostile path can never put a newline, a quote or markup
// into an export line, and no user-controlled text (note keys, names, tokens) ever reaches an event.
import type { AuditOutcome } from "@knowhow/tier1-ports";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORD = /^[a-z][a-z-]{0,31}$/;
const VERBS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const MAX_ACTION_LENGTH = 128;
export const MAX_TARGET_IDS = 4;

export interface NormalisedAction {
  action: string;
  targetIds: string[];
}

/**
 * `POST /api/accounts/api-keys/3f2a...` becomes `{ action: "POST /api/accounts/api-keys/:id", targetIds: ["3f2a..."] }`.
 * A segment survives only if it is a short lowercase word; every other segment (uuid, number, hex, anything caller-controlled,
 * a percent-escape) becomes `:id`, and uuid-shaped ones are lifted into `targetIds` (lowercased, at most 4).
 * Never throws; the output charset is `A-Z a-z / : -` plus a space and is at most 128 chars.
 */
export function normaliseAuditAction(method: string, pathname: string): NormalisedAction {
  const verb = VERBS.has(method.toUpperCase()) ? method.toUpperCase() : "OTHER";
  const targetIds: string[] = [];
  const segments = pathname
    .split("/")
    .filter((s) => s !== "")
    .map((s) => {
      if (WORD.test(s)) return s;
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

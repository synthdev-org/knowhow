// docs/plans/plan-complete-wiki.md Phase 6's "needs attention" staleness
// predicate for the wiki Confluence-export settings screen — mirrors
// packages/admin/src/screens/connectors/connector-health-rules.ts's
// convention exactly: the SINGLE source of truth for "does this row need
// attention," a pure function importable by every screen that needs the
// answer (today, only `WikiExportSettingsPanel`).
//
// Rule (Phase 6's own wording): "flags when last_export_at's age exceeds
// roughly twice the configured interval for an active config" — so a
// silently-stalled export is visible on the same screen an admin already
// checks, not only inferable from raw OTel metrics.
//
// The interval now comes from `config.exportIntervalMs` — the composition
// root's REAL `WIKI_CONFLUENCE_EXPORT_INTERVAL_MS`
// (`apps/server/src/config/wiki.config.ts`), threaded through
// `wiki-export-handlers.ts`'s response DTO (`ConfluenceExportConfigDto
// .exportIntervalMs`). Previously this function silently fell back to a
// hardcoded `DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS` guess because no route
// surfaced the real value — an operator overriding the env var would see the
// badge threshold silently diverge from the real scheduler cadence. That gap
// is now closed; the constant below survives only as a defensive fallback
// for a response that somehow omits the field (e.g. an older server), never
// as the primary path.

import type { ConfluenceExportConfigDto } from "../../api/client";

/** Must match `apps/server/src/config/wiki.config.ts`'s own
 * `DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS` (weekly-scale) — used ONLY when
 * `config.exportIntervalMs` is somehow absent (see this file's header
 * comment). The real value always rides along on the fetched config. */
export const DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** A Confluence export config needs attention when it is `active` AND has
 * exported at least once AND that last export's age exceeds twice the
 * CONFIGURED interval (`config.exportIntervalMs`, the composition root's
 * real `WIKI_CONFLUENCE_EXPORT_INTERVAL_MS` — see this file's header
 * comment). `disabled` configs are never flagged (an admin deliberately
 * paused it — that's not "stalled"); a never-yet-exported `active` config is
 * not flagged either (it hasn't had a chance to run yet, not evidence of a
 * stall). */
export function confluenceExportNeedsAttention(
  config: Pick<ConfluenceExportConfigDto, "status" | "lastExportAt" | "exportIntervalMs">,
  now: Date = new Date(),
): boolean {
  if (config.status !== "active" || config.lastExportAt === null) {
    return false;
  }
  const intervalMs = config.exportIntervalMs ?? DEFAULT_CONFLUENCE_EXPORT_INTERVAL_MS;
  const ageMs = now.getTime() - new Date(config.lastExportAt).getTime();
  return ageMs > intervalMs * 2;
}

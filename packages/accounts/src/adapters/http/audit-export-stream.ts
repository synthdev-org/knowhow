// The NDJSON stream of `GET /api/accounts/audit/events/export.ndjson`: writing pages to the socket, backpressure, limits and how the export ended.
// Imported by audit-handlers.ts; it imports nothing from there.
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import { emitExplicitAuditEvent, type AuditCapture } from "./audit-capture.js";
import type { AuthenticatedSession } from "./auth-handlers.js";
import type { AuditEventDto } from "./contract.js";

/** How long a connected client may leave a full socket undrained before the export is cut off. */
export const AUDIT_EXPORT_STALL_MS = 60_000;

export interface ExportRun {
  sent: number;
  /** The duration histogram measures streams only: a request refused before the 200 went out (rejected, rate_limited, failed_first_page, aborted before the headers) would drown the p95 in near-zero samples. */
  streamStarted: boolean;
}
export const AUDIT_EXPORT_OUTCOMES = ["ok", "truncated_events", "truncated_time", "aborted", "failed_first_page", "failed_midstream", "rejected", "rate_limited"] as const;
export type ExportOutcome = (typeof AUDIT_EXPORT_OUTCOMES)[number];
export type ExportCount = (outcome: ExportOutcome) => void;
export interface ExportPage {
  events: AuditEventDto[];
  nextCursor?: string;
}
export interface ExportPlan {
  tenantId: string;
  limits: { maxEvents: number; maxMs: number; stallMs?: number };
  /** One validated page fetch (the guard's own `exportList` allowance when there is one); no cursor is the first page. A string is the fault that made the page unusable. */
  read: (cursor?: string) => Promise<ExportPage | string>;
}
/** Everything the stream needs from the request, so no handler type crosses this module's edge. */
export interface ExportStream {
  req: IncomingMessage;
  res: ServerResponse;
  plan: ExportPlan;
  session: AuthenticatedSession;
  capture: AuditCapture | undefined;
  now: () => number;
  isGone: () => boolean;
  run: ExportRun;
  count: ExportCount;
}

/**
 * Writes one line, waiting for `drain` when the socket is full; false when the client has gone. A client that stays connected but stops reading is given
 * `stallMs` to drain, then cut off (and counted `aborted`), so it cannot hold the handler, its buffer and its in-flight count past the 10 minute export limit.
 */
async function writeLine(res: ServerResponse, line: string, closed: () => boolean, stallMs: number): Promise<boolean> {
  if (closed()) return false;
  if (res.write(line)) return true;
  // The abort removes whichever listener lost the race, so a long export under backpressure does not pile them up.
  const stop = new AbortController();
  const stall = { hit: false };
  const timer = setTimeout(() => {
    stall.hit = true;
    stop.abort();
  }, stallMs);
  try {
    await Promise.race([once(res, "drain", { signal: stop.signal }), once(res, "close", { signal: stop.signal })]);
  } catch (error) {
    if (!stall.hit) throw error;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
  if (stall.hit) {
    res.destroy();
    return false;
  }
  return !closed();
}

/** From the 200 on, the export is counted exactly once whatever happens: an exception that escapes (a throwing writeHead or write, a throwing plugin reply) is a failure midstream. */
export async function streamExport(stream: ExportStream, first: ExportPage): Promise<void> {
  const { req, res, plan, run, count } = stream;
  let counted = false;
  const countOnce: ExportCount = (outcome) => {
    if (counted) return;
    counted = true;
    count(outcome);
  };
  try {
    res.writeHead(200, { "content-type": "application/x-ndjson", "content-disposition": 'attachment; filename="audit-events.ndjson"', "cache-control": "no-store" });
    // The export is the one GET that reads sensitive data, so it is the one GET that is recorded: after the headers are committed, so a failed writeHead records no export that never left.
    emitExplicitAuditEvent(stream.capture, req, stream.session, "audit.export", 200);
    const outcome = await writePages(stream, first);
    countOnce(outcome);
    // An aborted export has no client left to end the response for.
    if (outcome !== "aborted") res.end();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn("accounts: audit export failed after the headers", { tenantId: plan.tenantId, sent: run.sent, error: error instanceof Error ? error.name : "unknown" });
    countOnce("failed_midstream");
    res.destroy();
  }
}

/** Writes every event of a page; false when the client has gone (or stalled). */
async function writeEvents(res: ServerResponse, events: readonly AuditEventDto[], isGone: () => boolean, stallMs: number, run: ExportRun): Promise<boolean> {
  for (const event of events) {
    if (!(await writeLine(res, `${JSON.stringify(event)}\n`, isGone, stallMs))) return false;
    run.sent += 1;
  }
  return true;
}

/** Streams the pages and answers how the export ended (the caller counts it and ends the response). */
async function writePages(stream: ExportStream, first: ExportPage): Promise<ExportOutcome> {
  const { res, plan, run, isGone } = stream;
  const stallMs = plan.limits.stallMs ?? AUDIT_EXPORT_STALL_MS;
  const startedAt = stream.now();
  let page = first;
  for (;;) {
    if (!(await writeEvents(res, page.events, isGone, stallMs, run))) return "aborted";
    const next = page.nextCursor;
    if (next === undefined) break;
    const byEvents = run.sent >= plan.limits.maxEvents;
    if (byEvents || stream.now() - startedAt >= plan.limits.maxMs) {
      // A client that left before the marker could be written is an abort, not a truncation it saw.
      const marked = await writeLine(res, `${JSON.stringify({ truncated: true, nextCursor: next })}\n`, isGone, stallMs);
      return truncationOutcome(marked, byEvents);
    }
    const more = await plan.read(next);
    if (typeof more === "string") {
      // eslint-disable-next-line no-console
      console.warn("accounts: audit export cut short", { tenantId: plan.tenantId, sent: run.sent });
      await writeLine(res, `${JSON.stringify({ error: "unavailable" })}\n`, isGone, stallMs);
      return "failed_midstream";
    }
    page = more;
  }
  // A client that left during the last list call (an empty final page writes nothing, so no write noticed) did not receive the whole export.
  return isGone() ? "aborted" : "ok";
}

function truncationOutcome(marked: boolean, byEvents: boolean): ExportOutcome {
  if (!marked) return "aborted";
  return byEvents ? "truncated_events" : "truncated_time";
}

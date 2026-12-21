// A bounded, live check that a token can read one Confluence container (Phase 8 R13): one search with limit 1, through the
// SAME guarded fetch the connector uses for project instances (host guard, no redirects, capped body) plus a hard timeout.
// Only the outcome leaves: never Confluence's text, status or timing (no SSRF oracle). The token is only sent as the
// Authorization header and is never logged or echoed.
import { ConnectorError } from "@knowhow/connectors-runtime";

import type { ConfluenceContainerConfig } from "../domain/cursor.js";
import { buildCql } from "../domain/cursor.js";
import { ConfluenceApiClient, type FetchImpl } from "./confluence-api-client.js";

export type ConfluenceProbeOutcome = "ok" | "refused" | "unreachable";

const PROBE_TIMEOUT_MS = 5_000;

export async function probeConfluenceContainer(
  target: { readonly baseUrl: string; readonly email?: string; readonly container: ConfluenceContainerConfig },
  token: string,
  guardedFetch: FetchImpl,
): Promise<ConfluenceProbeOutcome> {
  const timed: FetchImpl = (input, init) => guardedFetch(input, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  try {
    const client = new ConfluenceApiClient(target.baseUrl, token, timed, target.email);
    await client.searchContent(buildCql(target.container, { since: null, start: 0, runMaxSeen: null }, false), 0, 1);
    return "ok";
  } catch (error) {
    // A 4xx other than auth (unknown space, bad CQL) means the target is wrong for this token; a blocked host is refused too.
    return error instanceof ConnectorError && (error.kind === "auth" || error.kind === "permanent") ? "refused" : "unreachable";
  }
}

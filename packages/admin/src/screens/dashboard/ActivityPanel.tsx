// "What is happening now" on the Home screen (docs/specs/spec-activity.md).
// Polls via `useActivityPoll`; each block of the response renders on its own,
// a `null` block shows "Unavailable" and never zeroes its neighbours.
import type { GetActivityResponse } from "@knowhow/accounts/http-contract";
import { Alert, Badge, Heading, Row, Stack, Stat, StatLabel, StatValue, Table, TableCell, TableCellHead, TableHead, TableRow, Text } from "@knowhow/ui";

import { getActivity, type ApiClientDeps } from "../../api/client";
import { formatDuration } from "../../lib/format-duration.js";
import { StatusIcon } from "../../lib/status-icon.js";
import { isSyncStalled, secondsSinceProgress } from "../connectors/connector-health-rules.js";
import { formatCount } from "../../lib/format-number.js";
import { formatUsd } from "../../lib/format-currency.js";
import { useActivityPoll } from "../../lib/use-activity-poll.js";

const formatRunningFor = (startedAt: string, now: string) => formatDuration((Date.parse(now) - Date.parse(startedAt)) / 1000);

const formatMs = (ms: number | null) => (ms === null ? "—" : `${formatCount(ms)} ms`);

/** The live-region text is a pure function of these facts only, so it changes
 * on sync-count / error-presence / availability changes, never on every tick. */
function summarize(data: GetActivityResponse): string {
  const parts = [
    data.syncsInFlight === null ? "Sync status unavailable" : `${data.syncsInFlight.length} ${data.syncsInFlight.length === 1 ? "sync" : "syncs"} running`,
  ];
  const stalled = data.syncsInFlight?.filter((s) => isSyncStalled(s, data.generatedAt)).length ?? 0;
  if (stalled > 0) parts.push(`${stalled} ${stalled === 1 ? "sync has" : "syncs have"} stopped making progress`);
  if (data.queries === null) parts.push("Search activity unavailable");
  else parts.push(data.queries.errorsLastHour > 0 ? "Search errors in the last hour" : "No search errors in the last hour");
  if (data.indexing === null) parts.push("Indexing activity unavailable");
  if (data.llm === null) parts.push("LLM activity unavailable");
  return parts.join(". ") + ".";
}

function Tile({ label, value, unavailable }: { label: string; value: string; unavailable: boolean }) {
  return (
    <Stat>
      <StatLabel>{label}</StatLabel>
      <StatValue>{unavailable ? "Unavailable" : value}</StatValue>
    </Stat>
  );
}

export function ActivityPanel({ apiDeps = {} }: { apiDeps?: ApiClientDeps }) {
  const { data, failed, disabled } = useActivityPoll(() => getActivity(apiDeps));
  if (disabled) return null;

  const { queries, indexing, llm, syncsInFlight } = data ?? { queries: null, indexing: null, llm: null, syncsInFlight: null };
  const loaded = data !== null;

  return (
    <Stack gap="md" aria-labelledby="activity-heading" role="region">
      <Heading size="lg" as="h2" id="activity-heading">
        Activity
      </Heading>
      <div role="status" aria-live="polite" className="sr-only">
        {data ? summarize(data) : ""}
      </div>
      {failed ? (
        <Alert tone="danger" role="alert">
          <Text>{loaded ? "Activity is out of date — retrying." : "Unable to load activity — retrying."}</Text>
        </Alert>
      ) : null}
      {loaded ? (
        <>
          <Row gap="lg" align="start" className="flex-wrap">
            <Tile label="Queries / min" value={queries ? formatCount(queries.lastMinute) : ""} unavailable={queries === null} />
            <Tile label="Query p95" value={queries ? (queries.lastHour === 0 ? "—" : formatMs(queries.p95Ms)) : ""} unavailable={queries === null} />
            <Tile label="Query errors (1h)" value={queries ? formatCount(queries.errorsLastHour) : ""} unavailable={queries === null} />
            <Tile label="Chunks indexed (1h)" value={indexing ? formatCount(indexing.chunksLastHour) : ""} unavailable={indexing === null} />
            <Tile
              label="LLM calls (1h)"
              value={llm ? `${formatCount(llm.callsLastHour)} · ${formatUsd(llm.costLastHour)}` : ""}
              unavailable={llm === null}
            />
          </Row>
          <Stack gap="xs">
            <Heading size="lg" as="h3">
              Running now
            </Heading>
            {syncsInFlight === null ? (
              <Text tone="muted">Unavailable</Text>
            ) : syncsInFlight.length === 0 ? (
              <Text tone="muted">Nothing is syncing right now</Text>
            ) : (
              <Table>
                <TableHead>
                  <TableRow>
                    <TableCellHead>Connector</TableCellHead>
                    <TableCellHead>Mode</TableCellHead>
                    <TableCellHead>Running for / last activity</TableCellHead>
                    <TableCellHead align="end">Documents</TableCellHead>
                  </TableRow>
                </TableHead>
                {syncsInFlight.map((sync) => (
                  <TableRow key={`${sync.connectorInstance}/${sync.containerKey}/${sync.startedAt}`}>
                    <TableCell>
                      {sync.connectorInstance} / {sync.containerKey}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{sync.mode}</TableCell>
                    <TableCell>
                      <div className="whitespace-nowrap">{formatRunningFor(sync.startedAt, data.generatedAt)}</div>
                      <div className="text-xs text-muted">
                        {isSyncStalled(sync, data.generatedAt) ? (
                          <Badge tone="warning" className="whitespace-normal">
                            <StatusIcon kind="warning" />
                            Stalled: no progress for {formatDuration(secondsSinceProgress(sync, data.generatedAt))}
                          </Badge>
                        ) : (
                          `Last activity ${formatDuration(secondsSinceProgress(sync, data.generatedAt))} ago`
                        )}
                      </div>
                    </TableCell>
                    <TableCell align="end" className="whitespace-nowrap">
                      {formatCount(sync.documentsDelivered)}
                      {sync.documentsFailed > 0 ? ` (${formatCount(sync.documentsFailed)} failed)` : ""}
                      <Text size="xs" tone="muted">
                        {formatCount(sync.pagesDeliveredThisRun)} {sync.pagesDeliveredThisRun === 1 ? "page" : "pages"}
                      </Text>
                    </TableCell>
                  </TableRow>
                ))}
              </Table>
            )}
          </Stack>
          <Text size="xs" tone="muted">
            Counts reset when the server restarts.
          </Text>
        </>
      ) : null}
    </Stack>
  );
}

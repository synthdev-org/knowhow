// Level 4 of the connector diagnostics (spec-connector-health.md amendment):
// a right-docked sheet opened from a Data-sources row. It answers, in order:
// what happened, will it fix itself, what exactly failed, and what can I do.
// Focus is trapped inside while open, Escape closes, and focus returns to the
// opening row button (shared `useModalFocusTrap`).
import { useCallback, useEffect, useRef, useState } from "react";

import type { ConnectorHealthSummaryDto, ListFailingDocumentsResponse } from "@knowhow/accounts/http-contract";
import { Alert, Badge, Button, Heading, Sheet, SheetOverlay, SheetPanel, Skeleton, Stack, Text } from "@knowhow/ui";

import { getActivity, getFailingDocuments, type ApiClientDeps } from "../../api/client";
import { formatCount } from "../../lib/format-number.js";
import { formatDateTime } from "../../lib/format-date.js";
import { ATTENTION_ICON, StatusIcon } from "../../lib/status-icon.js";
import { useActivityPoll } from "../../lib/use-activity-poll.js";
import { useAsyncSection } from "../../lib/use-async-section.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";
import type { ConnectorRetryRowState } from "./ConnectorsPanel";
import { buildDiagnosticsReport } from "./connector-diagnostics.js";
import { ATTENTION_LABEL, connectorAttentionKind, connectorNextStep } from "./connector-health-rules.js";

/** The sheet shows this many failing documents; the rest is "and N more". */
export const FAILING_DOCUMENTS_SHOWN = 10;

const ERROR_EXPLANATION = {
  transient:
    "Temporary. The database was busy updating the same record at the same moment. This usually clears on the next attempt without any action.",
  persistent: "Persistent. This error is not one we recognise as temporary, so retrying may not fix it. The message below says what failed.",
} as const;

export interface ConnectorDetailSheetProps {
  row: ConnectorHealthSummaryDto;
  isAdmin: boolean;
  retryState: ConnectorRetryRowState | undefined;
  onClose: () => void;
  onRetry: (row: ConnectorHealthSummaryDto) => void;
  onClearQuarantine: (row: ConnectorHealthSummaryDto) => void;
  apiDeps?: ApiClientDeps;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="font-mono text-xs uppercase text-muted">{label}</dt>
      <dd className="m-0 text-base">{value}</dd>
    </div>
  );
}

export function ConnectorDetailSheet({ row, isAdmin, retryState, onClose, onRetry, onClearQuarantine, apiDeps = {} }: ConnectorDetailSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onClose);

  // A run in flight (also the "first run in progress" case) from the shared
  // activity poll; no data yet or a failed poll just means "not known to be
  // running", so the Retry button stays usable.
  const { data: activity } = useActivityPoll(() => getActivity(apiDeps));
  const running = activity?.syncsInFlight?.find((s) => s.connectorInstance === row.connectorInstance && s.containerKey === row.containerKey);

  const [docs, setDocs] = useState<ListFailingDocumentsResponse | null>(null);
  const docsSection = useAsyncSection(
    () => getFailingDocuments(row.connectorInstance, row.containerKey, FAILING_DOCUMENTS_SHOWN, apiDeps),
    setDocs,
    [row.connectorInstance, row.containerKey],
  );
  const loadDocs = docsSection.run;
  useEffect(() => {
    // Members get 403 from this route, so they never ask.
    if (isAdmin) void loadDocs();
  }, [isAdmin, loadDocs]);

  const [copyMessage, setCopyMessage] = useState("");
  const copy = useCallback(async () => {
    const report = buildDiagnosticsReport(row, docs, new Date().toISOString());
    try {
      await navigator.clipboard.writeText(report);
      setCopyMessage("Diagnostics copied to the clipboard.");
    } catch {
      setCopyMessage("Could not copy. Your browser blocked clipboard access.");
    }
  }, [row, docs]);

  const kind = connectorAttentionKind(row);
  const next = connectorNextStep(row);
  const title = `${row.connectorInstance} / ${row.containerKey}`;
  const neverSynced = row.status === "never_synced";
  const delivered = running ? running.documentsDelivered : row.lastRunDocumentsDelivered;
  const failedDocs = running ? running.documentsFailed : row.lastRunDocumentsFailed;

  return (
    <Sheet>
      <SheetOverlay onClick={onClose} />
      <SheetPanel role="dialog" aria-modal="true" aria-labelledby="connector-sheet-title" className="w-[32rem]!">
        <div ref={panelRef}>
          <Stack gap="md">
            <Stack gap="2xs">
              <Heading size="lg" as="h2" id="connector-sheet-title" className="break-words">
                {title}
              </Heading>
              {kind ? (
                <Badge tone={kind === "quarantined" ? "danger" : "warning"} className="w-fit">
                  <StatusIcon kind={ATTENTION_ICON[kind]} />
                  {ATTENTION_LABEL[kind]}
                </Badge>
              ) : null}
              {next.sentence ? <Text>{next.sentence}</Text> : null}
              {kind === null && !neverSynced ? <Text tone="muted">No problems reported.</Text> : null}
            </Stack>

            {running ? (
              <Alert tone="info">
                {/* Only the constant sentence is a live region; the count changes every poll and would be re-announced. */}
                <Text role="status">{neverSynced ? "First sync in progress." : "A sync is running now."}</Text>
                <Text>{formatCount(running.documentsDelivered)} documents delivered so far.</Text>
              </Alert>
            ) : null}

            {row.lastError ? (
              <Stack gap="2xs" role="group" aria-label="Last error">
                <Heading size="lg" as="h3">
                  Error
                </Heading>
                {row.errorClass ? (
                  <Badge tone="neutral" className="w-fit">
                    {row.errorClass === "transient" ? "Transient" : "Persistent"}
                  </Badge>
                ) : null}
                {row.errorClass ? <Text size="sm">{ERROR_EXPLANATION[row.errorClass]}</Text> : null}
                <pre className="m-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs p-xs rounded-md bg-surface border border-border">
                  {row.lastError}
                </pre>
              </Stack>
            ) : null}

            <Stack gap="2xs">
              <Heading size="lg" as="h3">
                Last run
              </Heading>
              <dl className="m-0 grid grid-cols-2 gap-sm">
                <Fact label="Documents delivered" value={formatCount(delivered)} />
                <Fact label="Documents failed" value={formatCount(failedDocs)} />
                <Fact label="Failed attempts in a row" value={formatCount(row.consecutiveFailures)} />
                <Fact label="Last synced" value={row.lastIncrementalAt ? `${formatDateTime(row.lastIncrementalAt)} UTC` : "Never"} />
              </dl>
            </Stack>

            {isAdmin ? (
              <Stack gap="2xs">
                <Heading size="lg" as="h3">
                  Failing documents
                </Heading>
                {docsSection.loading ? <Skeleton aria-label="Loading failing documents" className="h-10 w-full" /> : null}
                {docsSection.error ? (
                  <Alert tone="danger" role="alert">
                    <Stack gap="2xs">
                      <Text>Could not load the document list: {docsSection.error}</Text>
                      <Button intent="secondary" onClick={() => void loadDocs()}>
                        Retry loading documents
                      </Button>
                    </Stack>
                  </Alert>
                ) : null}
                {!docsSection.loading && !docsSection.error && docs ? (
                  docs.total === 0 ? (
                    <Text tone="muted">No documents are failing right now.</Text>
                  ) : (
                    <Stack gap="xs">
                      <ul className="m-0 pl-md flex flex-col gap-xs">
                        {docs.documents.map((d) => (
                          <li key={d.sourceId} className="break-words [overflow-wrap:anywhere]">
                            <span className="font-mono text-xs">{d.sourceId}</span>
                            {d.title ? <span> ({d.title})</span> : null}
                            {d.lastError ? <div className="text-xs text-muted">{d.lastError}</div> : null}
                          </li>
                        ))}
                      </ul>
                      {docs.total > docs.documents.length ? <Text tone="muted">and {formatCount(docs.total - docs.documents.length)} more</Text> : null}
                    </Stack>
                  )
                ) : null}
              </Stack>
            ) : (
              <Text tone="muted" size="sm">
                The list of failing documents is available to admins.
              </Text>
            )}

            <Stack gap="xs">
              <div className="flex flex-wrap gap-xs">
                {isAdmin ? (
                  <Button intent="primary" disabled={retryState?.submitting || running !== undefined} onClick={() => onRetry(row)}>
                    {retryState?.submitting ? "Requesting…" : "Retry sync now"}
                  </Button>
                ) : null}
                {isAdmin && row.quarantined ? (
                  <Button intent="secondary" onClick={() => onClearQuarantine(row)}>
                    Clear quarantine
                  </Button>
                ) : null}
                <Button intent="secondary" onClick={() => void copy()}>
                  Copy diagnostics
                </Button>
                <Button intent="ghost" onClick={onClose}>
                  Close
                </Button>
              </div>
              {isAdmin && running ? (
                <Text size="xs" tone="muted">
                  Retry is unavailable while a sync is running.
                </Text>
              ) : null}
              {retryState?.error ? (
                <Text size="xs" role="alert">
                  {retryState.error}
                </Text>
              ) : null}
              <div role="status" aria-live="polite" className="text-xs">
                {copyMessage}
              </div>
            </Stack>
          </Stack>
        </div>
      </SheetPanel>
    </Sheet>
  );
}

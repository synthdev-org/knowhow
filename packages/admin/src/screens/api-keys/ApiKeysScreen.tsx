// The API keys screen (docs/plans/plan-management-plane.md WP9b): on mount
// fetches `GET /api-keys` and renders a table of key summaries — never a
// `tenantId`, never any hash material, because `ApiKeyDto` (the contract
// this screen renders from) doesn't carry either field (§3.3). An "Issue
// key" modal collects `accessLevel`/`subject`, posts `POST /api-keys`, and
// is the ONLY place the raw, shown-once token ever appears: it gets its own
// design attention (a monospace readout, a copy button, and an explicit
// "you will not see this again" notice) and lives ONLY in that modal
// component's own local state — this screen (the parent) never receives
// the token, never stores it, and nothing here (or anywhere in this
// package) writes it to `localStorage`/`sessionStorage`. Once the modal is
// dismissed with "Done", the component unmounts and the token goes with
// it; the list is refreshed from the server (never fabricated client-side —
// `IssueApiKeyResponse` doesn't carry `status`/`createdAt`/`lastUsedAt`, so
// there's nothing honest to synthesize a row from) to pick up the new key's
// summary.
//
// D12 (no mutation is ever auto-retried) applies to issue/revoke here the
// same way it does on the members screen: failures surface inline with an
// explicit "Retry" action that re-issues the *same* request.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Field,
  FieldLabel,
  Heading,
  Input,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  ModalPanel,
  Select,
  SelectChevron,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
} from "@knowhow/ui";

import type {
  AccessLevelDto,
  ApiKeyDto,
  IssueApiKeyRequest,
  IssueApiKeyResponse,
  ListApiKeysResponse,
} from "@knowhow/accounts/http-contract";

import {
  apiDelete,
  apiGet,
  apiPost,
  type ApiClientDeps,
} from "../../api/client";

import { ACCESS_LEVELS } from "../../lib/access-levels.js";
import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import { describeApiError } from "../../lib/describe-api-error.js";
import { formatDateTime } from "../../lib/format-date.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";

/** Maps a rejected api-client call to the message this screen renders — same
 * §3.6 status rows the members screen (WP9a) establishes the pattern for. */
export interface ApiKeysScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function ApiKeysScreen({ apiDeps = {} }: ApiKeysScreenProps) {
  const [apiKeys, setApiKeys] = useState<ApiKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [issueModalOpen, setIssueModalOpen] = useState(false);

  const revokeAction = useConfirmAction<string>((keyId) =>
    apiDelete<void>(`/api-keys/${keyId}`, apiDeps).then(() => {
      setApiKeys((prev) => prev.map((key) => (key.id === keyId ? { ...key, status: "revoked" } : key)));
    }),
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await apiGet<ListApiKeysResponse>("/api-keys", apiDeps);
      setApiKeys(response.apiKeys);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see MembersScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleIssued(): Promise<void> {
    // The modal already unmounts on close, taking the raw token with it —
    // this screen never touched it. Re-fetch rather than fabricate a row:
    // `IssueApiKeyResponse` doesn't carry `status`/`createdAt`/`lastUsedAt`.
    setIssueModalOpen(false);
    await load();
  }

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          API keys
        </Heading>
        <Button intent="primary" onClick={() => setIssueModalOpen(true)}>
          Issue new key
        </Button>
      </Stack>

      {loading ? <Text tone="muted">Loading API keys…</Text> : null}

      {loadError ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{loadError}</Text>
            <Button intent="secondary" onClick={() => load()}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!loading && !loadError && apiKeys.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No API keys yet</EmptyStateTitle>
          <EmptyStateDescription>Issue a key to authenticate programmatic access.</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !loadError && apiKeys.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Subject</TableCellHead>
              <TableCellHead>Access level</TableCellHead>
              <TableCellHead>Status</TableCellHead>
              <TableCellHead>Last used</TableCellHead>
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {apiKeys.map((key) => (
            <TableRow key={key.id}>
              <TableCell>{key.subject}</TableCell>
              <TableCell>{key.accessLevel}</TableCell>
              <TableCell>
                <Badge tone={key.status === "active" ? "success" : "neutral"}>{key.status}</Badge>
              </TableCell>
              <TableCell>{key.lastUsedAt === null ? "Never" : formatDateTime(key.lastUsedAt)}</TableCell>
              <TableCell align="end">
                {key.status === "active" ? (
                  <ConfirmActionCell action={revokeAction} id={key.id} activeLabel="Revoke" confirmLabel="Confirm revoke" />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </Table>
      ) : null}

      {issueModalOpen ? (
        <IssueApiKeyModal apiDeps={apiDeps} onClose={() => setIssueModalOpen(false)} onIssued={handleIssued} />
      ) : null}
    </Stack>
  );
}

interface IssueApiKeyModalProps {
  apiDeps: ApiClientDeps;
  onClose: () => void;
  onIssued: () => void;
}

function IssueApiKeyModal({ apiDeps, onClose, onIssued }: IssueApiKeyModalProps) {
  const [accessLevel, setAccessLevel] = useState<AccessLevelDto>("internal");
  const [subject, setSubject] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The ONLY place the raw token is ever held — this component's own local
  // state. It is never lifted to the parent, never written to storage, and
  // is gone the moment this component unmounts (i.e. the instant the modal
  // closes).
  const [issued, setIssued] = useState<IssueApiKeyResponse | null>(null);
  const [copied, setCopied] = useState(false);

  // Focus-trap + Escape-to-close (UX & Design → Accessibility) — this modal
  // previously had neither, unlike MembersScreen's invite modal and
  // ConnectorsPanel.tsx's quarantine-confirm modal (see
  // use-modal-focus-trap.js's header comment: this screen was one of the
  // still-missing rollouts it names). One ref/hook call covers both this
  // component's views (the "collect fields" form and the subsequent "key
  // issued" view) since they render the identical Modal/ModalOverlay/
  // ModalPanel/div shape at the same tree position, so React keeps the same
  // underlying DOM node across the transition instead of unmounting it;
  // Escape closes the form view but acknowledges/dismisses the issued view
  // (same action as its "Done" button, so a keyboard user can't press
  // Escape to bypass ever seeing the copy-it-now warning silently — it
  // still requires having reached that view first).
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, () => (issued ? handleDone() : onClose()));

  async function submitIssue(): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      const response = await apiPost<IssueApiKeyResponse, IssueApiKeyRequest>(
        "/api-keys",
        { accessLevel, subject },
        apiDeps,
      );
      setIssued(response);
    } catch (cause) {
      // D12: no auto-retry — the "Retry" button below re-issues this exact
      // request; nothing resubmits on its own.
      setError(describeApiError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    await submitIssue();
  }

  async function handleCopy(): Promise<void> {
    if (!issued) {
      return;
    }
    try {
      await navigator.clipboard.writeText(issued.token);
      setCopied(true);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error("admin: failed to copy api key to clipboard", cause);
    }
  }

  function handleDone(): void {
    // The parent only learns a key was issued, never the token itself — it
    // re-fetches the list to pick up the new summary (see the header
    // comment on `handleIssued`).
    onIssued();
  }

  if (issued) {
    return (
      <Modal>
        <ModalOverlay />
        <ModalPanel role="dialog" aria-modal="true" aria-labelledby="issued-key-title">
          <div ref={panelRef}>
            <ModalHeader>
              <Heading size="lg" as="h2" id="issued-key-title">
                API key issued
              </Heading>
            </ModalHeader>
            <ModalBody>
              <Stack gap="md">
                <Alert tone="warning" role="alert">
                  You will not see this key again after you close this dialog. Copy it now.
                </Alert>
                <Field>
                  <FieldLabel id="issued-key-label">Key</FieldLabel>
                  <Stack gap="2xs">
                    <Text
                      aria-labelledby="issued-key-label"
                      className="font-mono break-all"
                      data-testid="issued-api-key-token"
                    >
                      {issued.token}
                    </Text>
                    <Button type="button" intent="secondary" onClick={handleCopy}>
                      {copied ? "Copied" : "Copy"}
                    </Button>
                  </Stack>
                </Field>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button type="button" intent="primary" onClick={handleDone}>
                Done
              </Button>
            </ModalFooter>
          </div>
        </ModalPanel>
      </Modal>
    );
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="issue-key-title">
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="issue-key-title">
              Issue an API key
            </Heading>
          </ModalHeader>
          <ModalBody>
            <form onSubmit={handleSubmit} noValidate>
              <Stack gap="md">
                <Field>
                  <FieldLabel id="issue-subject-label">Subject</FieldLabel>
                  <Input
                    id="issue-subject"
                    aria-labelledby="issue-subject-label"
                    type="text"
                    required
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel id="issue-access-level-label">Access level</FieldLabel>
                  <div className="relative inline-block">
                    <Select
                      id="issue-access-level"
                      aria-labelledby="issue-access-level-label"
                      value={accessLevel}
                      onChange={(event) => setAccessLevel(event.target.value as AccessLevelDto)}
                    >
                      {ACCESS_LEVELS.map((level) => (
                        <option key={level} value={level}>
                          {level}
                        </option>
                      ))}
                    </Select>
                    <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">
                      ▾
                    </SelectChevron>
                  </div>
                </Field>
                {error ? (
                  <Alert tone="danger" role="alert">
                    <Stack gap="2xs">
                      <Text>{error}</Text>
                      <Button type="button" intent="secondary" onClick={() => submitIssue()}>
                        Retry
                      </Button>
                    </Stack>
                  </Alert>
                ) : null}
              </Stack>
              <ModalFooter>
                <Button type="button" intent="ghost" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" intent="primary" disabled={submitting}>
                  {submitting ? "Issuing…" : "Issue key"}
                </Button>
              </ModalFooter>
            </form>
          </ModalBody>
        </div>
      </ModalPanel>
    </Modal>
  );
}

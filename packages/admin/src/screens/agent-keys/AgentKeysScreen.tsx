/* eslint-disable @typescript-eslint/no-confusing-void-expression, @typescript-eslint/no-floating-promises, @typescript-eslint/no-invalid-void-type, @typescript-eslint/no-misused-promises, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-arguments -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// The Agent keys screen (docs/plans/plan-agent-notes.md Phase 2; spec-agent-notes.md
// D13/D14). Same shape as ApiKeysScreen: list from `GET /agent-keys`, issue
// via a modal that shows the `knk_` secret once (shared IssuedSecretView),
// revoke with a two-step confirm. Members see their own keys, admins see all
// (the server filters). The raw token lives only in the issue modal's state.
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
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
} from "@knowhow/ui";

import type {
  AgentKeyDto,
  IssueAgentKeyRequest,
  IssueAgentKeyResponse,
  ListAgentKeysResponse,
} from "@knowhow/accounts/http-contract";

import { apiDelete, apiGet, apiPost, type ApiClientDeps } from "../../api/client";

import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import { describeApiError } from "../../lib/describe-api-error.js";
import { formatDateTime } from "../../lib/format-date.js";
import { IssuedSecretView } from "../../lib/issued-secret-view.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";

const EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

export interface AgentKeysScreenProps {
  apiDeps?: ApiClientDeps;
  /** Injectable clock for the expiring-soon notice. */
  now?: () => Date;
}

// #lizard forgives
export function AgentKeysScreen({ apiDeps = {}, now = () => new Date() }: AgentKeysScreenProps) {
  const [keys, setKeys] = useState<AgentKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [issueModalOpen, setIssueModalOpen] = useState(false);

  const revokeAction = useConfirmAction((keyId) =>
    apiDelete<void>(`/agent-keys/${keyId}`, apiDeps).then(() => {
      setKeys((prev) => prev.map((key) => (key.id === keyId ? { ...key, status: "revoked" } : key)));
    }),
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await apiGet<ListAgentKeysResponse>("/agent-keys", apiDeps);
      setKeys(response.agentKeys);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam, stable in real usage (see ApiKeysScreen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const nowMs = now().getTime();
  const expiringSoon = keys.filter((key) => {
    const msLeft = new Date(key.expiresAt).getTime() - nowMs;
    return key.status === "active" && msLeft > 0 && msLeft <= EXPIRY_WARNING_MS;
  });

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          Agent keys
        </Heading>
        <Text tone="muted">
          Agent keys let a coding agent read, and optionally write, your memories. New memories are private to you
          by default; nothing is visible to the team until you share it explicitly. Shared notes are saved with the
          &quot;internal&quot; visibility floor: anyone who can search internal content can read them. Do not put
          restricted or secret information in a note. Each member can hold up to two active keys.
        </Text>
        <Button intent="primary" onClick={() => setIssueModalOpen(true)}>
          Issue new key
        </Button>
      </Stack>

      {expiringSoon.length > 0 ? (
        <Alert tone="warning" role="status">
          {expiringSoon.length === 1
            ? `The key "${expiringSoon[0]!.displayName}" expires within 14 days. Issue a new key before it stops working.`
            : `${expiringSoon.length} keys expire within 14 days (${expiringSoon.map((k) => `"${k.displayName}"`).join(", ")}). Issue new keys before they stop working.`}
        </Alert>
      ) : null}

      {loading ? <Text tone="muted">Loading agent keys…</Text> : null}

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

      {!loading && !loadError && keys.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No agent keys yet</EmptyStateTitle>
          <EmptyStateDescription>Issue a key so an agent can write team notes.</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !loadError && keys.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Name</TableCellHead>
              <TableCellHead>Status</TableCellHead>
              <TableCellHead>Access</TableCellHead>
              <TableCellHead>Expires</TableCellHead>
              <TableCellHead>Last used</TableCellHead>
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {keys.map((key) => (
            <TableRow key={key.id}>
              <TableCell>{key.displayName}</TableCell>
              <TableCell>
                <Badge tone={key.status === "active" ? "success" : "neutral"}>{key.status}</Badge>
              </TableCell>
              <TableCell>
                <Badge tone={key.memoryWrite ? "primary" : "neutral"}>{key.memoryWrite ? "Read and write" : "Read-only"}</Badge>
              </TableCell>
              <TableCell>{formatDateTime(key.expiresAt)}</TableCell>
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
        <IssueAgentKeyModal
          apiDeps={apiDeps}
          onClose={() => setIssueModalOpen(false)}
          onIssued={() => {
            setIssueModalOpen(false);
            void load();
          }}
        />
      ) : null}
    </Stack>
  );
}

interface IssueAgentKeyModalProps {
  apiDeps: ApiClientDeps;
  onClose: () => void;
  onIssued: () => void;
}

// #lizard forgives
function IssueAgentKeyModal({ apiDeps, onClose, onIssued }: IssueAgentKeyModalProps) {
  const [displayName, setDisplayName] = useState("");
  const [memoryWrite, setMemoryWrite] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The ONLY place the raw token is held; gone when this modal unmounts.
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve the imported type
  const [issued, setIssued] = useState<IssueAgentKeyResponse | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, () => (issued ? onIssued() : onClose()));

  async function submitIssue(): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      const name = displayName.trim();
      setIssued(
        await apiPost<IssueAgentKeyResponse, IssueAgentKeyRequest>(
          "/agent-keys",
          name === "" ? { memoryWrite } : { displayName: name, memoryWrite },
          apiDeps,
        ),
      );
    } catch (cause) {
      // D12: no auto-retry; the Retry button re-issues this exact request.
      setError(describeApiError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!submitting) {
      await submitIssue();
    }
  }

  if (issued) {
    return (
      <IssuedSecretView
        idPrefix="issued-agent-key"
        title="Agent key issued"
        secret={issued.token}
        secretTestId="issued-agent-key-token"
        panelRef={panelRef}
        onDone={onIssued}
      />
    );
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="issue-agent-key-title">
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="issue-agent-key-title">
              Issue an agent key
            </Heading>
          </ModalHeader>
          <ModalBody>
            <form onSubmit={handleSubmit} noValidate>
              <Stack gap="md">
                <Field>
                  <FieldLabel id="issue-agent-key-name-label">Name (optional)</FieldLabel>
                  <Input
                    id="issue-agent-key-name"
                    aria-labelledby="issue-agent-key-name-label"
                    type="text"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                  />
                </Field>
                <Field>
                  <label htmlFor="issue-agent-key-memory-write">
                    <input
                      id="issue-agent-key-memory-write"
                      type="checkbox"
                      checked={memoryWrite}
                      onChange={(event) => setMemoryWrite(event.target.checked)}
                    />{" "}
                    Can write memories
                  </label>
                  <Text tone="muted" size="sm">
                    Off by default: the key can only read. New memories stay private until shared.
                  </Text>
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

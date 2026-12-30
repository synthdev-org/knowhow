// The OAuth clients screen (docs/plans/plan-oidc-machine-credentials.md
// Phase 4; spec-oidc-machine-credentials.md Decision 8/9). Structurally
// mirrors ApiKeysScreen.tsx exactly: on mount fetches `GET /oauth-clients`
// and renders a table of client summaries; a "Register client" modal
// collects issuer/clientId/accessLevel plus a proof-of-possession access
// token (Decision 9), posts `POST /oauth-clients`, and appends the returned
// row directly to the table — unlike `IssueApiKeyModal`, there is nothing
// knowhow-issued to reveal once (no shown-once-secret state): the pasted
// token is verified once, in-request, and discarded server-side, never
// echoed back in `OAuthClientDto`.
//
// One addition beyond ApiKeysScreen: the Status `Badge` carries a small
// warning indicator when a row's `lastVerificationError` is non-null,
// surfacing `lastVerificationErrorAt` + the reason via a native `title`
// tooltip and an `aria-label` (screen-reader equivalent) — the UI surface
// for Phase 1's `last_verification_error` columns, closing the plan-review
// finding that a permanently-broken registration was otherwise invisible
// here. No new `Badge` tone: status stays `active`/`revoked`-driven per the
// PRD's accessibility requirement that status never rely on color alone —
// the indicator is additive, not a replacement.
//
// D12 (no mutation is ever auto-retried) applies to register/revoke here
// the same way it does on the API keys screen: failures surface inline with
// an explicit "Retry" action that re-issues the *same* request.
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
  Skeleton,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
  Textarea,
} from "@knowhow/ui";

import type {
  AccessLevelDto,
  ListOAuthClientsResponse,
  OAuthClientDto,
  RegisterOAuthClientRequest,
  RegisterOAuthClientResponse,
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

export interface OAuthClientsScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function OAuthClientsScreen({ apiDeps = {} }: OAuthClientsScreenProps) {
  const [oauthClients, setOAuthClients] = useState<OAuthClientDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Undefined until the first successful load — never renders the warning
  // banner below on a guess (code-review finding: registration/list/revoke
  // are wired regardless of IDENTITY_OAUTH_ENABLED, but a client registered
  // while it's off can never actually authenticate; this surfaces that gap
  // instead of leaving it invisible in the admin UI — see
  // ListOAuthClientsResponse's own doc comment in @knowhow/accounts's
  // http-contract).
  const [oauthResolutionEnabled, setOAuthResolutionEnabled] = useState<boolean | undefined>(undefined);

  const [registerModalOpen, setRegisterModalOpen] = useState(false);

  const revokeAction = useConfirmAction<string>((clientId) =>
    apiDelete<void>(`/oauth-clients/${clientId}`, apiDeps).then(() => {
      setOAuthClients((prev) => prev.map((client) => (client.id === clientId ? { ...client, status: "revoked" } : client)));
    }),
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await apiGet<ListOAuthClientsResponse>("/oauth-clients", apiDeps);
      setOAuthClients(response.oauthClients);
      setOAuthResolutionEnabled(response.oauthResolutionEnabled);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see ApiKeysScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function handleRegistered(oauthClient: OAuthClientDto): void {
    // Unlike ApiKeysScreen's issue flow, the register response's row IS the
    // full, honest row (no shown-once secret was withheld from it) — appended
    // directly rather than triggering a re-fetch.
    setOAuthClients((prev) => [...prev, oauthClient]);
    setRegisterModalOpen(false);
  }

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          OAuth clients
        </Heading>
        <Button intent="primary" onClick={() => { setRegisterModalOpen(true); }}>
          Register new client
        </Button>
      </Stack>

      {oauthResolutionEnabled === false ? (
        <Alert tone="warning" role="alert">
          <Text>
            OAuth resolution is currently disabled for this deployment. Clients registered now will be saved, but
            can&apos;t authenticate until an operator enables it.
          </Text>
        </Alert>
      ) : null}

      {loading ? <Skeleton className="h-40" /> : null}

      {loadError ? (
        <Alert tone="danger" role="alert">
          <Stack gap="2xs">
            <Text>{loadError}</Text>
            <Button intent="secondary" onClick={() => { void load(); }}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : null}

      {!loading && !loadError && oauthClients.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No OAuth clients yet</EmptyStateTitle>
          <EmptyStateDescription>Register a client to allow machine-to-machine access via OIDC.</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !loadError && oauthClients.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Issuer</TableCellHead>
              <TableCellHead>Client ID</TableCellHead>
              <TableCellHead>Access level</TableCellHead>
              <TableCellHead>Status</TableCellHead>
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {oauthClients.map((client) => (
            <TableRow key={client.id}>
              <TableCell>{client.issuer}</TableCell>
              <TableCell>{client.clientId}</TableCell>
              <TableCell>{client.accessLevel}</TableCell>
              <TableCell>
                <Stack gap="2xs" align="start">
                  <Badge tone={client.status === "active" ? "success" : "neutral"}>{client.status}</Badge>
                  {client.lastVerificationError ? (
                    <LastVerificationErrorIndicator
                      error={client.lastVerificationError}
                      at={client.lastVerificationErrorAt}
                    />
                  ) : null}
                </Stack>
              </TableCell>
              <TableCell align="end">
                {client.status === "active" ? (
                  <ConfirmActionCell action={revokeAction} id={client.id} activeLabel="Revoke" confirmLabel="Confirm revoke" />
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </Table>
      ) : null}

      {registerModalOpen ? (
        <RegisterOAuthClientModal apiDeps={apiDeps} onClose={() => { setRegisterModalOpen(false); }} onRegistered={handleRegistered} />
      ) : null}
    </Stack>
  );
}

interface LastVerificationErrorIndicatorProps {
  error: string;
  at: string | null;
}

/** A small warning indicator, additive to the Status badge's own text (never
 * a color-only signal) — a native `title` attribute supplies the tooltip and
 * doubles as the accessible name via `aria-label`, so the same copy reaches
 * a sighted mouse user hovering and a screen-reader user tabbing to it. */
function LastVerificationErrorIndicator({ error, at }: LastVerificationErrorIndicatorProps) {
  const label = at
    ? `Last verification error (${formatDateTime(at)}): ${error}`
    : `Last verification error: ${error}`;
  return (
    <Text
      size="xs"
      tone="muted"
      tabIndex={0}
      title={label}
      aria-label={label}
      data-testid="oauth-client-last-error"
      className="cursor-help"
    >
      <span aria-hidden="true">⚠</span> Last error
    </Text>
  );
}

interface RegisterOAuthClientModalProps {
  apiDeps: ApiClientDeps;
  onClose: () => void;
  onRegistered: (oauthClient: OAuthClientDto) => void;
}

/** Maps a rejected register call to this modal's own inline copy — five
 * distinct messages (UX & Design's "not one generic failure" requirement),
 * covering the registrar's typed failure reasons
 * (oauth-client-handlers.ts's `mapRegisterFailure`) plus the network/timeout
 * case, which surfaces via `ApiNetworkError` and falls through to
 * `describeApiError`'s own shared copy. */
function describeRegisterError(cause: unknown): string {
  return describeApiError(cause, {
    // `status` is unused here — every real branch below switches on the
    // typed `error` code instead, since four of these reasons
    // (unreachable/host_not_allowed/malformed_document/proof_token_invalid)
    // all share HTTP 400 and don't map 1:1 to status alone.
    describeStatus: (_status, body) => {
      switch (body?.error) {
        case "unreachable":
          return "Could not reach the issuer. Check the URL and try again.";
        case "host_not_allowed":
          return "That host isn't allowed for security reasons.";
        case "malformed_document":
          return "The issuer didn't return a valid OIDC discovery document.";
        case "proof_token_invalid":
          return "That access token could not be verified for this issuer and client ID.";
        case "conflict":
          return "This issuer and client ID are already registered.";
        default:
          return undefined;
      }
    },
  });
}

function RegisterOAuthClientModal({ apiDeps, onClose, onRegistered }: RegisterOAuthClientModalProps) {
  const [issuer, setIssuer] = useState("");
  const [clientId, setClientId] = useState("");
  const [proofToken, setProofToken] = useState("");
  const [accessLevel, setAccessLevel] = useState<AccessLevelDto>("internal");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onClose);

  async function submitRegister(): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      const response = await apiPost<RegisterOAuthClientResponse, RegisterOAuthClientRequest>(
        "/oauth-clients",
        { issuer, clientId, proofToken, accessLevel },
        apiDeps,
      );
      onRegistered(response.oauthClient);
    } catch (cause) {
      // D12: no auto-retry — the "Retry" button below re-issues this exact
      // request; nothing resubmits on its own.
      setError(describeRegisterError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    await submitRegister();
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="register-oauth-client-title">
        <div ref={panelRef}>
        <ModalHeader>
          <Heading size="lg" as="h2" id="register-oauth-client-title">
            Register an OAuth client
          </Heading>
        </ModalHeader>
        <ModalBody>
          <form onSubmit={(e) => { void handleSubmit(e); }} noValidate>
            <Stack gap="md">
              <Field>
                <FieldLabel id="register-issuer-label">Issuer URL</FieldLabel>
                <Input
                  id="register-issuer"
                  aria-labelledby="register-issuer-label"
                  type="text"
                  required
                  value={issuer}
                  onChange={(event) => { setIssuer(event.target.value); }}
                />
              </Field>
              <Field>
                <FieldLabel id="register-client-id-label">Client ID</FieldLabel>
                <Input
                  id="register-client-id"
                  aria-labelledby="register-client-id-label"
                  type="text"
                  required
                  value={clientId}
                  onChange={(event) => { setClientId(event.target.value); }}
                />
              </Field>
              <Field>
                <FieldLabel id="register-proof-token-label">Access token</FieldLabel>
                <Textarea
                  id="register-proof-token"
                  aria-labelledby="register-proof-token-label"
                  required
                  value={proofToken}
                  onChange={(event) => { setProofToken(event.target.value); }}
                />
                <Text size="xs" tone="muted">
                  A real, currently-valid access token for this client, obtained out of band from your machine
                  client. It is verified once and never stored.
                </Text>
              </Field>
              <Field>
                <FieldLabel id="register-access-level-label">Access level</FieldLabel>
                <div className="relative inline-block">
                  <Select
                    id="register-access-level"
                    aria-labelledby="register-access-level-label"
                    value={accessLevel}
                    onChange={(event) => { setAccessLevel(event.target.value as AccessLevelDto); }}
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
                    <Button type="button" intent="secondary" onClick={() => { void submitRegister(); }}>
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
                {submitting ? "Registering…" : "Register client"}
              </Button>
            </ModalFooter>
          </form>
        </ModalBody>
        </div>
      </ModalPanel>
    </Modal>
  );
}

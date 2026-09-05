// The members screen (docs/plans/plan-management-plane.md WP9a): on mount
// fetches `GET /session` (to learn the viewer's own role — admin-only
// controls render disabled for a `member`-role viewer) and `GET /members`
// (the roster). Ships an invite modal (email + role), a per-row change-role
// select, a remove action with an inline confirm step, and a revoke action
// for invitations issued in this session.
//
// The frozen contract (plan §3.2) has no `GET /invitations` — a pending
// invitation only ever becomes known to this screen the moment
// `POST /members/invite` returns its `invitationId`, so the invite modal is
// this screen's only source of them; there is nothing to fetch on mount for
// invitations already pending before this screen loaded.
//
// D12 (no mutation is ever auto-retried) applies to every write here:
// invite/change-role/remove/revoke each surface their own failure inline
// with an explicit "Retry" action that re-issues the *same* request — never
// a background retry loop. And per the plan: even though admin-only
// controls are disabled client-side for a `member`-role viewer, the server
// remains the actual enforcer — any 403 that comes back still surfaces as a
// visible error, never a silent no-op (same for the initial `GET /members`
// load itself).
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
  InviteMemberRequest,
  InviteMemberResponse,
  ListMembersResponse,
  MemberDto,
  RoleDto,
  SessionResponse,
} from "@knowhow/accounts/http-contract";

import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  getSession,
  type ApiClientDeps,
} from "../../api/client";
import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { useModalFocusTrap } from "../../lib/use-modal-focus-trap.js";

/** A pending invitation this screen learned about from a
 * `POST /members/invite` response in this session — see the module header
 * for why there is no other source. */
interface PendingInvitation {
  invitationId: string;
  email: string;
  role: RoleDto;
}

/** This screen's own 409 copy (§3.6's "last admin" rule — the one status
 * code the shared default doesn't special-case) layered on the shared
 * describeApiError via its describeStatus override. */
function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => {
      if (status !== 409) {
        return undefined;
      }
      return body?.error === "last_admin"
        ? "This tenant must keep at least one admin."
        : "That conflicts with the current state. Reload and try again.";
    },
  });
}

export interface MembersScreenProps {
  /** Injectable fetch/navigate seams — default to the real `fetch`/401
   * redirect (see `api/client.ts`). */
  apiDeps?: ApiClientDeps;
}

export function MembersScreen({ apiDeps = {} }: MembersScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [members, setMembers] = useState<MemberDto[]>([]);
  const [pendingInvitations, setPendingInvitations] = useState<PendingInvitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [inviteModalOpen, setInviteModalOpen] = useState(false);

  const [roleChangeErrors, setRoleChangeErrors] = useState<Record<string, { message: string; role: RoleDto }>>({});

  const removeAction = useConfirmAction<string>(
    (userId) =>
      apiDelete<void>(`/members/${userId}`, apiDeps).then(() => {
        setMembers((prev) => prev.filter((member) => member.id !== userId));
      }),
    { describeError: describeApiError },
  );
  const revokeInvitationAction = useConfirmAction<string>(
    (invitationId) =>
      apiDelete<void>(`/invitations/${invitationId}`, apiDeps).then(() => {
        setPendingInvitations((prev) => prev.filter((invitation) => invitation.invitationId !== invitationId));
      }),
    { describeError: describeApiError },
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [sessionResponse, membersResponse] = await Promise.all([
        getSession(apiDeps),
        apiGet<ListMembersResponse>("/members", apiDeps),
      ]);
      setSession(sessionResponse);
      setMembers(membersResponse.members);
    } catch (cause) {
      // The server remains the actual enforcer — surface this visibly
      // (e.g. an unexpected 403) rather than rendering a blank screen.
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see LoginScreen's identical justification) —
    // re-running this on every render would refetch pointlessly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const isAdmin = session?.role === "admin";

  async function handleChangeRole(userId: string, role: RoleDto): Promise<void> {
    setRoleChangeErrors((prev) => {
      const next = { ...prev };
      delete next[userId];
      return next;
    });
    try {
      await apiPatch<void, { role: RoleDto }>(`/members/${userId}/role`, { role }, apiDeps);
      setMembers((prev) => prev.map((member) => (member.id === userId ? { ...member, role } : member)));
    } catch (cause) {
      // Keep the attempted role alongside the message so the row's
      // "Retry" re-issues this exact PATCH — never a different one.
      setRoleChangeErrors((prev) => ({ ...prev, [userId]: { message: describeApiError(cause), role } }));
    }
  }

  function handleInvited(invitation: PendingInvitation): void {
    setPendingInvitations((prev) => [...prev, invitation]);
    setInviteModalOpen(false);
  }

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          Members
        </Heading>
        <Button intent="primary" onClick={() => setInviteModalOpen(true)} disabled={!isAdmin}>
          Invite member
        </Button>
      </Stack>

      {loading ? <Text tone="muted">Loading members…</Text> : null}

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

      {!loading && !loadError && members.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No members yet</EmptyStateTitle>
          <EmptyStateDescription>Invite a teammate to get started.</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !loadError && members.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Email</TableCellHead>
              <TableCellHead>Role</TableCellHead>
              <TableCellHead>Status</TableCellHead>
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {members.map((member) => (
            <TableRow key={member.id}>
              <TableCell>{member.email}</TableCell>
              <TableCell>
                <div className="relative inline-block">
                  <Select
                    aria-label={`Role for ${member.email}`}
                    value={member.role}
                    disabled={!isAdmin}
                    onChange={(event) => handleChangeRole(member.id, event.target.value as RoleDto)}
                  >
                    <option value="admin">Admin</option>
                    <option value="member">Member</option>
                  </Select>
                  <SelectChevron className="absolute right-xs top-1/2 -translate-y-1/2 pointer-events-none">
                    ▾
                  </SelectChevron>
                </div>
                {roleChangeErrors[member.id] ? (
                  <Stack gap="2xs">
                    <Text size="xs" role="alert">
                      {roleChangeErrors[member.id].message}
                    </Text>
                    <Button
                      intent="secondary"
                      onClick={() => handleChangeRole(member.id, roleChangeErrors[member.id].role)}
                      disabled={!isAdmin}
                    >
                      Retry
                    </Button>
                  </Stack>
                ) : null}
              </TableCell>
              <TableCell>
                <Badge tone={member.status === "active" ? "success" : "neutral"}>{member.status}</Badge>
              </TableCell>
              <TableCell align="end">
                <ConfirmActionCell action={removeAction} id={member.id} activeLabel="Remove" confirmLabel="Confirm remove" disabled={!isAdmin} />
              </TableCell>
            </TableRow>
          ))}
        </Table>
      ) : null}

      {!loading && !loadError && pendingInvitations.length > 0 ? (
        <Stack gap="sm">
          <Heading size="lg" as="h2">
            Pending invitations
          </Heading>
          <Table>
            <TableHead>
              <TableRow>
                <TableCellHead>Email</TableCellHead>
                <TableCellHead>Role</TableCellHead>
                <TableCellHead align="end">Actions</TableCellHead>
              </TableRow>
            </TableHead>
            {pendingInvitations.map((invitation) => (
              <TableRow key={invitation.invitationId}>
                <TableCell>{invitation.email}</TableCell>
                <TableCell>{invitation.role}</TableCell>
                <TableCell align="end">
                  <ConfirmActionCell
                    action={revokeInvitationAction}
                    id={invitation.invitationId}
                    activeLabel="Revoke"
                    confirmLabel="Confirm revoke"
                    disabled={!isAdmin}
                  />
                </TableCell>
              </TableRow>
            ))}
          </Table>
        </Stack>
      ) : null}

      {inviteModalOpen ? (
        <InviteMemberModal apiDeps={apiDeps} onClose={() => setInviteModalOpen(false)} onInvited={handleInvited} />
      ) : null}
    </Stack>
  );
}

interface InviteMemberModalProps {
  apiDeps: ApiClientDeps;
  onClose: () => void;
  onInvited: (invitation: PendingInvitation) => void;
}

function InviteMemberModal({ apiDeps, onClose, onInvited }: InviteMemberModalProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<RoleDto>("member");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Focus-trap + Escape-to-close (UX & Design → Accessibility) — this modal
  // previously had neither, unlike ConnectorsPanel.tsx's quarantine-confirm
  // Modal (code-review finding: the gap was never rolled out to this
  // package's other form-in-`Modal` screens; see use-modal-focus-trap.js's
  // header comment).
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onClose);

  async function submitInvite(): Promise<void> {
    setSubmitting(true);
    setError(null);
    try {
      const response = await apiPost<InviteMemberResponse, InviteMemberRequest>(
        "/members/invite",
        { email, role },
        apiDeps,
      );
      onInvited({ invitationId: response.invitationId, email, role });
    } catch (cause) {
      // D12: no auto-retry — the failure surfaces here with an explicit
      // "Retry" action (below) that re-issues this exact request; nothing
      // resubmits on its own.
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
    await submitInvite();
  }

  return (
    <Modal>
      <ModalOverlay />
      <ModalPanel role="dialog" aria-modal="true" aria-labelledby="invite-member-title">
        {/* `ModalPanel` (packages/ui) is a plain `ComponentPropsWithoutRef<"div">`
         * function component — it does not accept a `ref` prop, so the
         * focus-trap boundary is this wrapping `<div>` instead, immediately
         * inside it (same shape as ConnectorsPanel.tsx's quarantine-confirm
         * Modal). */}
        <div ref={panelRef}>
          <ModalHeader>
            <Heading size="lg" as="h2" id="invite-member-title">
              Invite a teammate
            </Heading>
          </ModalHeader>
          <ModalBody>
            <form onSubmit={handleSubmit} noValidate>
              <Stack gap="md">
                <Field>
                  <FieldLabel id="invite-email-label">Email</FieldLabel>
                  <Input
                    id="invite-email"
                    aria-labelledby="invite-email-label"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel id="invite-role-label">Role</FieldLabel>
                  <div className="relative inline-block">
                    <Select
                      id="invite-role"
                      aria-labelledby="invite-role-label"
                      value={role}
                      onChange={(event) => setRole(event.target.value as RoleDto)}
                    >
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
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
                      <Button type="button" intent="secondary" onClick={() => submitInvite()}>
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
                  {submitting ? "Sending…" : "Send invite"}
                </Button>
              </ModalFooter>
            </form>
          </ModalBody>
        </div>
      </ModalPanel>
    </Modal>
  );
}

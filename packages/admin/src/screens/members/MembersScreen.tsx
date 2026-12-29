// The members screen (docs/plans/plan-management-plane.md WP9a): on mount
// fetches `GET /session` (to learn the viewer's own role — admin-only
// controls render disabled for a `member`-role viewer) and `GET /members`
// (the roster). Ships a per-row change-role select, a remove action with an
// inline confirm step, and — for admins — the one shareable "Invite link"
// panel (docs/plans/plan-first-run.md Phase 3). The per-person invite form of
// the original screen is gone (Q10); its routes still exist server-side.
//
// D12 (no mutation is ever auto-retried) applies to every write here:
// change-role/remove each surface their own failure inline with an explicit
// "Retry" action that re-issues the *same* request — never a background retry
// loop. And per the plan: even though admin-only controls are disabled
// client-side for a `member`-role viewer, the server remains the actual
// enforcer — any 403 that comes back still surfaces as a visible error, never
// a silent no-op (same for the initial `GET /members` load itself).
import { useCallback, useEffect, useState } from "react";

import {
  Alert,
  Badge,
  Button,
  EmptyState,
  EmptyStateDescription,
  EmptyStateTitle,
  Heading,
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
  ListMembersResponse,
  MemberDto,
  RoleDto,
  SessionResponse,
} from "@knowhow/accounts/http-contract";

import {
  apiDelete,
  apiGet,
  apiPatch,
  getSession,
  type ApiClientDeps,
} from "../../api/client";
import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { domainOf, InviteLinkPanel } from "./InviteLinkPanel";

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [roleChangeErrors, setRoleChangeErrors] = useState<Record<string, { message: string; role: RoleDto }>>({});

  const removeAction = useConfirmAction<string>(
    (userId) =>
      apiDelete<void>(`/members/${userId}`, apiDeps).then(() => {
        setMembers((prev) => prev.filter((member) => member.id !== userId));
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

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          Members
        </Heading>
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
          <EmptyStateDescription>Share the invite link below to add colleagues.</EmptyStateDescription>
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
                {removeAction.confirmingId === member.id ? (
                  <Text size="xs" tone="muted">
                    This ends their sessions{session?.groupsEnabled === true ? ", removes them from every group (notes they shared with a group stay there)" : ""}{session?.agentNotesEnabled === true ? " and deletes their private agent notes (notes shared with the organisation stay)" : ""}. If they joined with the invite link, replace the link too, or they can join again.
                  </Text>
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </Table>
      ) : null}

      {!loading && !loadError && isAdmin ? (
        <InviteLinkPanel apiDeps={apiDeps} defaultDomain={domainOf(members.find((member) => member.id === session?.userId)?.email)} />
      ) : null}
    </Stack>
  );
}

// The Groups screen (docs/plans/plan-memory-groups.md G1, D8): list, create, rename, delete and a members editor, admin-only
// to change (a member sees only the groups they belong to). Shown only when the server reports `groupsEnabled`
// (it is false only for a server built without the group routes); the server stays the enforcer for every route. No note content is ever shown here, and
// group names live only in this UI, never in a metric or a log.
import { useCallback, useEffect, useState, type FormEvent } from "react";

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
  Select,
  Stack,
  Table,
  TableCell,
  TableCellHead,
  TableHead,
  TableRow,
  Text,
} from "@knowhow/ui";

import type { GroupDto, GroupMemberDto, GroupResponse, ListGroupMembersResponse, ListGroupsResponse, ListMembersResponse, MemberDto, SessionResponse } from "@knowhow/accounts/http-contract";

import { apiDelete, apiGet, apiPatch, apiPost, getSession, type ApiClientDeps } from "../../api/client";
import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";
import { useConfirmAction } from "../../lib/use-confirm-action.js";

const CONFLICT_COPY: Record<string, string> = {
  name_taken: "A group with that name already exists.",
  member_cap: "That member is already in the maximum number of groups.",
  user_not_active: "Only active members can be added to a group.",
  directory_readonly: "This group is managed by your directory and cannot be changed here.",
};

function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, {
    describeStatus: (status, body) => (status === 409 ? CONFLICT_COPY[body?.error ?? ""] ?? "That conflicts with the current state. Reload and try again." : status === 404 ? "That group no longer exists. Reload the list." : undefined),
  });
}

export interface GroupsScreenProps {
  apiDeps?: ApiClientDeps;
}

export function GroupsScreen({ apiDeps = {} }: GroupsScreenProps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [groups, setGroups] = useState<GroupDto[]>([]);
  const [members, setMembers] = useState<MemberDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [groupMembers, setGroupMembers] = useState<GroupMemberDto[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [pickUserId, setPickUserId] = useState("");

  const isAdmin = session?.role === "admin";

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const sessionResponse = await getSession(apiDeps);
      const groupsResponse = await apiGet<ListGroupsResponse>("/groups", apiDeps);
      setSession(sessionResponse);
      setGroups(groupsResponse.groups);
      if (sessionResponse.role === "admin") setMembers((await apiGet<ListMembersResponse>("/members", apiDeps)).members);
    } catch (cause) {
      setLoadError(describeApiError(cause));
    } finally {
      setLoading(false);
    }
    // apiDeps is a test-only seam, stable for the component's lifetime (see MembersScreen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const deleteAction = useConfirmAction<string>(
    (id) =>
      apiDelete<void>(`/groups/${id}`, apiDeps).then(() => {
        setGroups((prev) => prev.filter((g) => g.id !== id));
        if (openGroupId === id) setOpenGroupId(null);
      }),
    { describeError: describeApiError },
  );

  async function createGroup(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setActionError(null);
    try {
      const { group } = await apiPost<GroupResponse, { name: string }>("/groups", { name: newName }, apiDeps);
      setGroups((prev) => [...prev, group].sort((a, b) => a.name.localeCompare(b.name)));
      setNewName("");
    } catch (cause) {
      setActionError(describeApiError(cause));
    }
  }

  async function saveRename(): Promise<void> {
    if (renaming === null) return;
    setActionError(null);
    try {
      const { group } = await apiPatch<GroupResponse, { name: string }>(`/groups/${renaming.id}`, { name: renaming.name }, apiDeps);
      setGroups((prev) => prev.map((g) => (g.id === group.id ? group : g)).sort((a, b) => a.name.localeCompare(b.name)));
      setRenaming(null);
    } catch (cause) {
      setActionError(describeApiError(cause));
    }
  }

  async function openMembers(id: string): Promise<void> {
    setOpenGroupId(id);
    setGroupMembers(null);
    setMembersError(null);
    setPickUserId("");
    try {
      setGroupMembers((await apiGet<ListGroupMembersResponse>(`/groups/${id}/members`, apiDeps)).members);
    } catch (cause) {
      setMembersError(describeApiError(cause));
    }
  }

  async function addMember(): Promise<void> {
    if (openGroupId === null || pickUserId === "") return;
    setMembersError(null);
    try {
      await apiPost<unknown, { userId: string }>(`/groups/${openGroupId}/members`, { userId: pickUserId }, apiDeps);
      await openMembers(openGroupId);
      setGroups((await apiGet<ListGroupsResponse>("/groups", apiDeps)).groups);
    } catch (cause) {
      setMembersError(describeApiError(cause));
    }
  }

  const removeMemberAction = useConfirmAction<string>(
    (userId) =>
      apiDelete<void>(`/groups/${openGroupId}/members/${userId}`, apiDeps).then(() => {
        setGroupMembers((prev) => (prev ?? []).filter((m) => m.userId !== userId));
        setGroups((prev) => prev.map((g) => (g.id === openGroupId ? { ...g, memberCount: Math.max(0, g.memberCount - 1) } : g)));
      }),
    { describeError: describeApiError },
  );

  const open = groups.find((g) => g.id === openGroupId);
  const addable = members.filter((m) => m.status === "active" && !(groupMembers ?? []).some((gm) => gm.userId === m.id));

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <Stack gap="xs" align="start">
        <Heading size="xl" as="h1">
          Groups
        </Heading>
        <Text tone="muted" size="sm">
          A group lets a member share an agent note with some colleagues instead of the whole organisation. Everyone in the group, including people who join later, can read its notes. Removing someone takes effect on their next request.
        </Text>
      </Stack>

      {loading ? <Text tone="muted">Loading groups…</Text> : null}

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

      {actionError ? (
        <Alert tone="danger" role="alert">
          <Text>{actionError}</Text>
        </Alert>
      ) : null}

      {!loading && !loadError && isAdmin ? (
        <form onSubmit={createGroup} noValidate>
          <Stack gap="xs">
            <Field>
              <FieldLabel id="new-group-name-label">New group name</FieldLabel>
              <Input id="new-group-name" aria-labelledby="new-group-name-label" type="text" maxLength={80} value={newName} onChange={(event) => setNewName(event.target.value)} />
            </Field>
            <Button type="submit" intent="primary" disabled={newName.trim() === ""}>
              Create group
            </Button>
          </Stack>
        </form>
      ) : null}

      {!loading && !loadError && groups.length === 0 ? (
        <EmptyState>
          <EmptyStateTitle>No groups yet</EmptyStateTitle>
          <EmptyStateDescription>{isAdmin ? "Create a group above, then add the members who should share notes." : "You are not in any group. An admin can add you to one."}</EmptyStateDescription>
        </EmptyState>
      ) : null}

      {!loading && !loadError && groups.length > 0 ? (
        <Table>
          <TableHead>
            <TableRow>
              <TableCellHead>Name</TableCellHead>
              <TableCellHead>Members</TableCellHead>
              <TableCellHead align="end">Actions</TableCellHead>
            </TableRow>
          </TableHead>
          {groups.map((group) => (
            <TableRow key={group.id}>
              <TableCell>
                {renaming?.id === group.id ? (
                  <Input aria-label={`New name for ${group.name}`} type="text" maxLength={80} value={renaming.name} onChange={(event) => setRenaming({ id: group.id, name: event.target.value })} />
                ) : (
                  group.name
                )}{" "}
                {group.source === "directory" ? <Badge tone="neutral">Directory</Badge> : null}
              </TableCell>
              <TableCell>{group.memberCount}</TableCell>
              <TableCell align="end">
                <Stack gap="2xs" align="end">
                  {isAdmin ? (
                    <Button intent="secondary" onClick={() => openMembers(group.id)} aria-label={`Members of ${group.name}`}>
                      Members
                    </Button>
                  ) : null}
                  {isAdmin && group.source === "local" ? (
                    renaming?.id === group.id ? (
                      <Stack gap="2xs">
                        <Button intent="primary" onClick={() => saveRename()} disabled={renaming.name.trim() === ""}>
                          Save name
                        </Button>
                        <Button intent="ghost" onClick={() => setRenaming(null)}>
                          Cancel
                        </Button>
                      </Stack>
                    ) : (
                      <Button intent="ghost" onClick={() => setRenaming({ id: group.id, name: group.name })} aria-label={`Rename ${group.name}`}>
                        Rename
                      </Button>
                    )
                  ) : null}
                  {isAdmin && group.source === "local" ? <ConfirmActionCell action={deleteAction} id={group.id} activeLabel="Delete" confirmLabel="Confirm delete" /> : null}
                  {deleteAction.confirmingId === group.id ? (
                    <Text size="xs" tone="muted">
                      Everyone loses access to this group's notes at once. The notes are not erased: they become private to the member who wrote them.
                    </Text>
                  ) : null}
                </Stack>
              </TableCell>
            </TableRow>
          ))}
        </Table>
      ) : null}

      {open && isAdmin ? (
        <Stack gap="sm" role="region" aria-label={`Members of ${open.name}`}>
          <Heading size="lg" as="h2">
            Members of {open.name}
          </Heading>
          {membersError ? (
            <Alert tone="danger" role="alert">
              <Text>{membersError}</Text>
            </Alert>
          ) : null}
          {groupMembers === null && membersError === null ? <Text tone="muted">Loading members…</Text> : null}
          {groupMembers !== null && groupMembers.length === 0 ? (
            <EmptyState>
              <EmptyStateTitle>This group has no members</EmptyStateTitle>
              <EmptyStateDescription>Notes shared with it are readable by nobody except their author until you add someone.</EmptyStateDescription>
            </EmptyState>
          ) : null}
          {groupMembers !== null && groupMembers.length > 0 ? (
            <Table>
              <TableHead>
                <TableRow>
                  <TableCellHead>Email</TableCellHead>
                  <TableCellHead align="end">Actions</TableCellHead>
                </TableRow>
              </TableHead>
              {groupMembers.map((m) => (
                <TableRow key={m.userId}>
                  <TableCell>{m.email}</TableCell>
                  <TableCell align="end">
                    {m.source === "local" ? <ConfirmActionCell action={removeMemberAction} id={m.userId} activeLabel="Remove" confirmLabel="Confirm remove" /> : <Badge tone="neutral">Directory</Badge>}
                  </TableCell>
                </TableRow>
              ))}
            </Table>
          ) : null}
          {open.source === "local" && groupMembers !== null ? (
            <Stack gap="xs">
              <Select aria-label="Member to add" value={pickUserId} onChange={(event) => setPickUserId(event.target.value)}>
                <option value="">Choose a member…</option>
                {addable.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.email}
                  </option>
                ))}
              </Select>
              <Button intent="primary" onClick={() => addMember()} disabled={pickUserId === ""}>
                Add member
              </Button>
            </Stack>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

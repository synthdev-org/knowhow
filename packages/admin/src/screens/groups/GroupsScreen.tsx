// The Groups screen (docs/plans/plan-memory-groups.md G1, D8): list, create, rename, delete and a members editor, admin-only
// to change (a member sees only the groups they belong to). Always shown (groups are always wired);
// the server stays the enforcer for every route. No note content is ever shown here, and
// group names live only in this UI, never in a metric or a log.
import type { FormEvent } from "react";

import { Alert, Button, EmptyState, EmptyStateDescription, EmptyStateTitle, Field, FieldLabel, Heading, Input, Stack, Text } from "@knowhow/ui";

import type { ApiClientDeps } from "../../api/client";
import { GroupMembersPanel } from "./GroupMembersPanel.js";
import { GroupsTable } from "./GroupsTable.js";
import { useGroupList } from "./useGroupList.js";
import { useGroupMembers } from "./useGroupMembers.js";

export interface GroupsScreenProps {
  apiDeps?: ApiClientDeps;
}

interface NewGroupFormProps {
  newName: string;
  setNewName: (name: string) => void;
  createGroup: (event: FormEvent<HTMLFormElement>) => Promise<void>;
}

function NewGroupForm({ newName, setNewName, createGroup }: NewGroupFormProps) {
  return (
    <form
      onSubmit={(event) => {
        void createGroup(event);
      }}
      noValidate
    >
      <Stack gap="xs">
        <Field>
          <FieldLabel id="new-group-name-label">New group name</FieldLabel>
          <Input
            id="new-group-name"
            aria-labelledby="new-group-name-label"
            type="text"
            maxLength={80}
            value={newName}
            onChange={(event) => {
              setNewName(event.target.value);
            }}
          />
        </Field>
        <Button type="submit" intent="primary" disabled={newName.trim() === ""}>
          Create group
        </Button>
      </Stack>
    </form>
  );
}

function ErrorAlert({ message, onRetry }: { message: string | null; onRetry?: () => void }) {
  if (!message) return null;
  return (
    <Alert tone="danger" role="alert">
      {onRetry ? (
        <Stack gap="2xs">
          <Text>{message}</Text>
          <Button intent="secondary" onClick={onRetry}>
            Retry
          </Button>
        </Stack>
      ) : (
        <Text>{message}</Text>
      )}
    </Alert>
  );
}

function EmptyGroups({ isAdmin }: { isAdmin: boolean }) {
  return (
    <EmptyState>
      <EmptyStateTitle>No groups yet</EmptyStateTitle>
      <EmptyStateDescription>{isAdmin ? "Create a group above, then add the members who should share notes." : "You are not in any group. An admin can add you to one."}</EmptyStateDescription>
    </EmptyState>
  );
}

function GroupsAlerts({ loading, loadError, actionError, onRetry }: { loading: boolean; loadError: string | null; actionError: string | null; onRetry: () => void }) {
  return (
    <>
      {loading ? <Text tone="muted">Loading groups…</Text> : null}
      <ErrorAlert message={loadError} onRetry={onRetry} />
      <ErrorAlert message={actionError} />
    </>
  );
}

function GroupsHeader() {
  return (
    <Stack gap="xs" align="start">
      <Heading size="xl" as="h1">
        Groups
      </Heading>
      <Text tone="muted" size="sm">
        A group lets a member share an agent note with some colleagues instead of the whole organisation. Everyone in the group, including people who join later, can read its notes. Removing someone takes effect on their next request.
      </Text>
    </Stack>
  );
}

type GroupList = ReturnType<typeof useGroupList>;
type GroupMembersState = ReturnType<typeof useGroupMembers>;

function OpenGroupPanel({ list, m }: { list: GroupList; m: GroupMembersState }) {
  const open = list.groups.find((g) => g.id === m.openGroupId);
  if (!open || !list.isAdmin) return null;
  const inGroup = m.groupMembers ?? [];
  const addable = list.members.filter((u) => u.status === "active" && !inGroup.some((gm) => gm.userId === u.id));
  return (
    <GroupMembersPanel
      group={open}
      groupMembers={m.groupMembers}
      membersError={m.membersError}
      addable={addable}
      pickUserId={m.pickUserId}
      setPickUserId={m.setPickUserId}
      addMember={m.addMember}
      removeMemberAction={m.removeMemberAction}
    />
  );
}

export function GroupsScreen({ apiDeps = {} }: GroupsScreenProps) {
  const list = useGroupList(apiDeps);
  const { groups, isAdmin, loading, loadError, setNewName } = list;
  const m = useGroupMembers(apiDeps, list.setGroups);
  const ready = !loading && !loadError;

  return (
    <Stack gap="lg" className="max-w-3xl mx-auto py-lg px-sm">
      <GroupsHeader />

      <GroupsAlerts
        loading={loading}
        loadError={loadError}
        actionError={list.actionError}
        onRetry={() => {
          void list.load();
        }}
      />

      {ready && isAdmin ? <NewGroupForm newName={list.newName} setNewName={setNewName} createGroup={list.createGroup} /> : null}

      {ready && groups.length === 0 ? <EmptyGroups isAdmin={isAdmin} /> : null}

      {ready && groups.length > 0 ? (
        <GroupsTable
          groups={groups}
          isAdmin={isAdmin}
          renaming={list.renaming}
          setRenaming={list.setRenaming}
          saveRename={list.saveRename}
          deleteAction={list.deleteAction}
          openMembers={m.openMembers}
        />
      ) : null}

      <OpenGroupPanel list={list} m={m} />
    </Stack>
  );
}

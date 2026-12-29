import { Badge, Button, Input, Stack, Table, TableCell, TableCellHead, TableHead, TableRow, Text } from "@knowhow/ui";

import type { GroupDto } from "@knowhow/accounts/http-contract";

import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import type { ConfirmAction } from "../../lib/use-confirm-action.js";
import type { Renaming } from "./useGroupList.js";

export interface GroupsTableProps {
  groups: GroupDto[];
  isAdmin: boolean;
  renaming: Renaming | null;
  setRenaming: (value: Renaming | null) => void;
  saveRename: () => Promise<void>;
  deleteAction: ConfirmAction<string>;
  openMembers: (id: string) => Promise<void>;
}

type RowProps = Omit<GroupsTableProps, "groups"> & { group: GroupDto };

function RenameControls({ group, renaming, setRenaming, saveRename }: Pick<RowProps, "group" | "renaming" | "setRenaming" | "saveRename">) {
  if (renaming?.id !== group.id) {
    return (
      <Button
        intent="ghost"
        onClick={() => {
          setRenaming({ id: group.id, name: group.name });
        }}
        aria-label={`Rename ${group.name}`}
      >
        Rename
      </Button>
    );
  }
  return (
    <Stack gap="2xs">
      <Button
        intent="primary"
        onClick={() => {
          void saveRename();
        }}
        disabled={renaming.name.trim() === ""}
      >
        Save name
      </Button>
      <Button
        intent="ghost"
        onClick={() => {
          setRenaming(null);
        }}
      >
        Cancel
      </Button>
    </Stack>
  );
}

function MembersButton({ group, openMembers }: Pick<RowProps, "group" | "openMembers">) {
  return (
    <Button
      intent="secondary"
      onClick={() => {
        void openMembers(group.id);
      }}
      aria-label={`Members of ${group.name}`}
    >
      Members
    </Button>
  );
}

function DeleteWarning() {
  return (
    <Text size="xs" tone="muted">
      Everyone loses access to this group's notes at once. The notes are not erased: they become private to the member who wrote them.
    </Text>
  );
}

function GroupActions(props: RowProps) {
  const { group, isAdmin, deleteAction, openMembers } = props;
  const editable = isAdmin && group.source === "local";
  return (
    <Stack gap="2xs" align="end">
      {isAdmin ? <MembersButton group={group} openMembers={openMembers} /> : null}
      {editable ? <RenameControls group={group} renaming={props.renaming} setRenaming={props.setRenaming} saveRename={props.saveRename} /> : null}
      {editable ? <ConfirmActionCell action={deleteAction} id={group.id} activeLabel="Delete" confirmLabel="Confirm delete" /> : null}
      {deleteAction.confirmingId === group.id ? <DeleteWarning /> : null}
    </Stack>
  );
}

function GroupRow(props: RowProps) {
  const { group, renaming, setRenaming } = props;
  return (
    <TableRow>
      <TableCell>
        {renaming?.id === group.id ? (
          <Input
            aria-label={`New name for ${group.name}`}
            type="text"
            maxLength={80}
            value={renaming.name}
            onChange={(event) => {
              setRenaming({ id: group.id, name: event.target.value });
            }}
          />
        ) : (
          group.name
        )}{" "}
        {group.source === "directory" ? <Badge tone="neutral">Directory</Badge> : null}
      </TableCell>
      <TableCell>{group.memberCount}</TableCell>
      <TableCell align="end">
        <GroupActions {...props} />
      </TableCell>
    </TableRow>
  );
}

export function GroupsTable({ groups, ...rest }: GroupsTableProps) {
  return (
    <Table>
      <TableHead>
        <TableRow>
          <TableCellHead>Name</TableCellHead>
          <TableCellHead>Members</TableCellHead>
          <TableCellHead align="end">Actions</TableCellHead>
        </TableRow>
      </TableHead>
      {groups.map((group) => (
        <GroupRow key={group.id} group={group} {...rest} />
      ))}
    </Table>
  );
}

import { Alert, Badge, Button, EmptyState, EmptyStateDescription, EmptyStateTitle, Heading, Select, Stack, Table, TableCell, TableCellHead, TableHead, TableRow, Text } from "@knowhow/ui";

import type { GroupDto, GroupMemberDto, MemberDto } from "@knowhow/accounts/http-contract";

import { ConfirmActionCell } from "../../lib/confirm-action-cell.js";
import type { ConfirmAction } from "../../lib/use-confirm-action.js";

export interface GroupMembersPanelProps {
  group: GroupDto;
  groupMembers: GroupMemberDto[] | null;
  membersError: string | null;
  addable: MemberDto[];
  pickUserId: string;
  setPickUserId: (id: string) => void;
  addMember: () => Promise<void>;
  removeMemberAction: ConfirmAction<string>;
}

function MembersList({ groupMembers, removeMemberAction }: Pick<GroupMembersPanelProps, "removeMemberAction"> & { groupMembers: GroupMemberDto[] }) {
  if (groupMembers.length === 0) {
    return (
      <EmptyState>
        <EmptyStateTitle>This group has no members</EmptyStateTitle>
        <EmptyStateDescription>Notes shared with it are readable by nobody except their author until you add someone.</EmptyStateDescription>
      </EmptyState>
    );
  }
  return (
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
  );
}

function AddMemberForm({ addable, pickUserId, setPickUserId, addMember }: Pick<GroupMembersPanelProps, "addable" | "pickUserId" | "setPickUserId" | "addMember">) {
  return (
    <Stack gap="xs">
      <Select
        aria-label="Member to add"
        value={pickUserId}
        onChange={(event) => {
          setPickUserId(event.target.value);
        }}
      >
        <option value="">Choose a member…</option>
        {addable.map((m) => (
          <option key={m.id} value={m.id}>
            {m.email}
          </option>
        ))}
      </Select>
      <Button
        intent="primary"
        onClick={() => {
          void addMember();
        }}
        disabled={pickUserId === ""}
      >
        Add member
      </Button>
    </Stack>
  );
}

export function GroupMembersPanel(props: GroupMembersPanelProps) {
  const { group, groupMembers, membersError, removeMemberAction } = props;
  return (
    <Stack gap="sm" role="region" aria-label={`Members of ${group.name}`}>
      <Heading size="lg" as="h2">
        Members of {group.name}
      </Heading>
      {membersError ? (
        <Alert tone="danger" role="alert">
          <Text>{membersError}</Text>
        </Alert>
      ) : null}
      {groupMembers === null && membersError === null ? <Text tone="muted">Loading members…</Text> : null}
      {groupMembers !== null ? <MembersList groupMembers={groupMembers} removeMemberAction={removeMemberAction} /> : null}
      {group.source === "local" && groupMembers !== null ? <AddMemberForm {...props} /> : null}
    </Stack>
  );
}

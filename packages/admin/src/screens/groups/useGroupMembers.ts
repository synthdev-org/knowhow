import { useState, type Dispatch, type SetStateAction } from "react";

import type { GroupDto, GroupMemberDto, ListGroupMembersResponse, ListGroupsResponse } from "@knowhow/accounts/http-contract";

import { apiDelete, apiGet, apiPost, type ApiClientDeps } from "../../api/client";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { describeApiError } from "./describe-group-error.js";

/** The members editor for one open group; keeps the group list's member counts in step. */
export function useGroupMembers(apiDeps: ApiClientDeps, setGroups: Dispatch<SetStateAction<GroupDto[]>>) {
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [groupMembers, setGroupMembers] = useState<GroupMemberDto[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [pickUserId, setPickUserId] = useState("");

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
      apiDelete(`/groups/${openGroupId}/members/${userId}`, apiDeps).then(() => {
        setGroupMembers((prev) => (prev ?? []).filter((m) => m.userId !== userId));
        setGroups((prev) => prev.map((g) => (g.id === openGroupId ? { ...g, memberCount: Math.max(0, g.memberCount - 1) } : g)));
      }),
    { describeError: describeApiError },
  );

  return { openGroupId, groupMembers, membersError, pickUserId, setPickUserId, openMembers, addMember, removeMemberAction };
}

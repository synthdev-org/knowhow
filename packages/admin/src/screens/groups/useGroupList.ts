import { useCallback, useEffect, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";

import type { GroupDto, GroupResponse, ListGroupsResponse, ListMembersResponse, MemberDto, SessionResponse } from "@knowhow/accounts/http-contract";

import { apiDelete, apiGet, apiPatch, apiPost, getSession, type ApiClientDeps } from "../../api/client";
import { useConfirmAction } from "../../lib/use-confirm-action.js";
import { describeApiError } from "./describe-group-error.js";

const byName = (a: GroupDto, b: GroupDto): number => a.name.localeCompare(b.name);

export interface Renaming {
  id: string;
  name: string;
}

/** Group list state plus create / rename / delete; the members editor lives in useGroupMembers. */
export function useGroupList(apiDeps: ApiClientDeps) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [groups, setGroups] = useState<GroupDto[]>([]);
  const [members, setMembers] = useState<MemberDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<Renaming | null>(null);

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
    void load();
  }, [load]);

  const deleteAction = useConfirmAction<string>(
    (id) =>
      apiDelete(`/groups/${id}`, apiDeps).then(() => {
        setGroups((prev) => prev.filter((g) => g.id !== id));
      }),
    { describeError: describeApiError },
  );

  async function createGroup(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setActionError(null);
    try {
      const { group } = await apiPost<GroupResponse, { name: string }>("/groups", { name: newName }, apiDeps);
      setGroups((prev) => [...prev, group].sort(byName));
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
      setGroups((prev) => prev.map((g) => (g.id === group.id ? group : g)).sort(byName));
      setRenaming(null);
    } catch (cause) {
      setActionError(describeApiError(cause));
    }
  }

  return {
    isAdmin: session?.role === "admin",
    groups,
    setGroups: setGroups as Dispatch<SetStateAction<GroupDto[]>>,
    members,
    loading,
    loadError,
    actionError,
    newName,
    setNewName,
    renaming,
    setRenaming,
    load,
    createGroup,
    saveRename,
    deleteAction,
  };
}

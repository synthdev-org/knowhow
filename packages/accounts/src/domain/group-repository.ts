// Port for accounts-owned group tables (architecture rule 3/11: only accounts/ reads or writes accounts."group" and
// accounts.group_member). Plain DTOs only (rule 10). Every method is tenant-scoped; the tenant comes from the session.
import type { Group, GroupMemberEntry, GroupSummary } from "./group.js";

export type AddGroupMemberOutcome = "added" | "exists";

export interface DirectorySnapshotResult {
  added: number;
  removed: number;
  refreshed: number;
  /** Groups skipped: the name belongs to another group, or the member cap is reached. */
  ignored: number;
}

export interface GroupRepository {
  /** Throws {@link GroupConflictError} (`name_taken`) when the name is in use (case-insensitive) in the tenant. */
  create(input: { tenantId: string; name: string; createdBy: string }): Promise<Group>;
  /** Null when the group does not exist in the tenant. Throws `name_taken` / `directory_readonly`. */
  rename(tenantId: string, groupId: string, name: string): Promise<Group | null>;
  findById(tenantId: string, groupId: string): Promise<Group | null>;
  /** Membership rows first, then the group row, in one transaction. False when absent. Throws `directory_readonly`. */
  delete(tenantId: string, groupId: string): Promise<boolean>;
  listAll(tenantId: string): Promise<GroupSummary[]>;
  listForUser(tenantId: string, userId: string): Promise<GroupSummary[]>;
  listMembers(tenantId: string, groupId: string): Promise<GroupMemberEntry[]>;
  /**
   * Idempotent. Throws {@link GroupNotFoundError} (group absent), {@link GroupConflictError} (`user_not_active`: the user is not an
   * active member of this tenant; `member_cap`: the user is already in `maxGroupsPerMember` groups; `directory_readonly`).
   */
  addMember(input: { tenantId: string; groupId: string; userId: string; addedBy: string; maxGroupsPerMember: number }): Promise<AddGroupMemberOutcome>;
  /** True when a membership row was removed. Throws `directory_readonly` for a directory-sourced group. */
  removeMember(tenantId: string, groupId: string, userId: string): Promise<boolean>;
  /** Deletes every membership of one user (tenant removal). Idempotent; returns the number of rows removed. */
  deleteMembershipsForUser(tenantId: string, userId: string): Promise<number>;
  /**
   * LIVE memberships of existing groups for one user, deduplicated and sorted (stable cursor hash). Never truncated.
   * Directory-sourced rows older than `directoryMaxStalenessMs` are ignored (G5; 0 or absent disables the check).
   */
  listGroupIdsForUser(tenantId: string, userId: string, opts?: { directoryMaxStalenessMs?: number }): Promise<string[]>;
  /**
   * Replaces ONE active user's `source = 'directory'` memberships with the snapshot, in one transaction (G5). Directory groups are
   * matched by `externalId` and created when new; a name already used by another group is ignored (never merged or renamed). `local`
   * rows are never read or written. A user who is not an active member of the tenant gets nothing (returns all zeros).
   */
  applyDirectorySnapshot(input: { tenantId: string; userId: string; groups: readonly { externalId: string; name: string }[]; maxGroupsPerMember: number }): Promise<DirectorySnapshotResult>;
}

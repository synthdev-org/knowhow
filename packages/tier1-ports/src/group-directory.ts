// Optional directory port of an SSO plugin (docs/specs/spec-shared-memory.md "Phase G decisions" G-D10; plan-memory-groups.md G5).
// Plain DTOs only. The plugin reads a directory (SCIM, an IdP group claim, LDAP); the HOST writes `accounts` (the plugin never does).
// The host calls it once after a successful SSO sign-in and applies the answer to `source = 'directory'` rows only.
// Fail closed: a throw, a timeout (3000 ms), `ok: false` or a malformed answer changes nothing and never ADDS a membership;
// memberships already held lapse after KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS (default 24).

export interface DirectoryGroup {
  /** The directory's stable id for the group (1-200 chars). The host matches groups by it, never by name. */
  externalId: string;
  /** Display label only (1-80 chars after trimming). It is never an identity. */
  name: string;
}

export type DirectoryMembershipResult =
  | { ok: true; /** FULL snapshot of the user's directory groups now (at most 200); an empty list removes every directory membership. */ groups: DirectoryGroup[] }
  | { ok: false; reason: "unavailable" };

export interface GroupDirectoryPort {
  listUserGroups(input: { tenantId: string; userId: string; email: string }): Promise<DirectoryMembershipResult>;
}

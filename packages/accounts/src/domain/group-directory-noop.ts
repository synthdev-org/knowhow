// The fail-closed default directory port, used whenever no SSO plugin (or a plugin without `directory`) is loaded.
// It answers "unavailable", so a sync changes nothing. Never throws, no I/O.
import type { GroupDirectoryPort } from "@knowhow/tier1-ports";

export const NoOpGroupDirectoryPort: GroupDirectoryPort = {
  listUserGroups: () => Promise.resolve({ ok: false, reason: "unavailable" }),
};

// Shared access-level option list for every admin screen's "issue/register
// with an access level" select (ApiKeysScreen, OAuthClientsScreen). The PRD's
// UX section states OAuthClientsScreen reuses "the same constant the API
// Keys screen already uses" — extracted here (code-review finding: it was
// instead byte-for-byte duplicated) so a future access tier addition,
// reorder, or rename only needs to change in one place.

import type { AccessLevelDto } from "@knowhow/accounts/http-contract";

export const ACCESS_LEVELS: AccessLevelDto[] = ["public", "internal", "restricted", "confidential"];

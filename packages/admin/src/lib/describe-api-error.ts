// Shared user-facing error copy for admin screens' API failures. Extracted
// (code review finding — connectors/health WP7) from six near-identical
// copies across ApiKeysScreen/ConnectorsScreen/DashboardScreen/
// ConflictsScreen/LicenseScreen/MembersScreen — a wording fix or new status
// code previously had to be applied to every copy by hand, and one already
// had (MembersScreen's own 409 "last admin" case). That one extra case is
// why this takes an optional `describeStatus` override: a screen with its
// own status-code copy provides one, everyone else gets the shared default.

import { ApiHttpError, ApiNetworkError, type ErrorResponse } from "../api/client.js";

export interface DescribeApiErrorOptions {
  /** Called first for an `ApiHttpError`, before the shared defaults below.
   *  Return a string to use it verbatim; return `undefined` to fall through
   *  to the shared default for that status. */
  describeStatus?: (status: number, body: ErrorResponse | undefined) => string | undefined;
}

export function describeApiError(cause: unknown, options: DescribeApiErrorOptions = {}): string {
  if (cause instanceof ApiHttpError) {
    const custom = options.describeStatus?.(cause.status, cause.body);
    if (custom !== undefined) {
      return custom;
    }
    switch (cause.status) {
      case 401:
        return "Your session has expired. Log in again.";
      case 403:
        return "You don't have permission to do that.";
      case 429:
        return "Too many attempts. Wait a moment and try again.";
      case 503:
        return "The server is temporarily unavailable. Try again shortly.";
      default:
        return cause.body?.error ?? `Request failed (${cause.status}).`;
    }
  }
  if (cause instanceof ApiNetworkError) {
    return "Network error. Check your connection and try again.";
  }
  return "Something went wrong. Try again.";
}

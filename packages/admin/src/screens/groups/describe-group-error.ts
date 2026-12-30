import { describeApiError as describeApiErrorDefault } from "../../lib/describe-api-error.js";

const CONFLICT_COPY: Partial<Record<string, string>> = {
  name_taken: "A group with that name already exists.",
  member_cap: "That member is already in the maximum number of groups.",
  user_not_active: "Only active members can be added to a group.",
  directory_readonly: "This group is managed by your directory and cannot be changed here.",
};

const CONFLICT_FALLBACK = "That conflicts with the current state. Reload and try again.";

function describeStatus(status: number, body: { error?: string } | undefined): string | undefined {
  if (status === 409) return CONFLICT_COPY[body?.error ?? ""] ?? CONFLICT_FALLBACK;
  if (status === 404) return "That group no longer exists. Reload the list.";
  return undefined;
}

export function describeApiError(cause: unknown): string {
  return describeApiErrorDefault(cause, { describeStatus });
}

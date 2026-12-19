import { createHash } from "node:crypto";

import { lengthPrefixed } from "@knowhow/framing";

/** `documents.source` of every profile document. Indexing hard-overrides LLM enrichment off for it. */
export const PROFILE_SOURCE = "conventions";

/** Stable `source_id` of a container's one profile document (R12, plan A2). */
export function profileSourceId(repo: string, branch: string): string {
  return `${PROFILE_SOURCE}:${repo}:${branch}`;
}

/** sha256 hex over uniquely-decodable framed fields (plan A11). */
export function fingerprint(...fields: string[]): string {
  const hash = createHash("sha256");
  for (const field of fields) hash.update(lengthPrefixed(Buffer.from(field, "utf8")));
  return hash.digest("hex");
}

/** Recovers repo and branch from a `conventions:<repo>:<branch>` id (git forbids ":" in a branch, so the last colon splits). */
export function parseProfileId(profileId: string): { repo: string; branch: string } {
  const rest = profileId.startsWith(`${PROFILE_SOURCE}:`) ? profileId.slice(PROFILE_SOURCE.length + 1) : profileId;
  const i = rest.lastIndexOf(":");
  return i < 0 ? { repo: rest, branch: "" } : { repo: rest.slice(0, i), branch: rest.slice(i + 1) };
}

// Conventions-profile pointers (docs/plans/plan-codebase-conventions.md Phase 5, R23). A search-owned, thin port (rule 3):
// the composition root satisfies it with indexing's `ContainerProfileLookup` (structurally), so search/ names no indexing
// adapter and `CandidateHit`/`ScoredResult` stay untouched. The call is a remote call (rule 12): an error or a slow lookup
// degrades to "no pointer" and is reported through `onFailure`; it never fails or slows the search beyond `timeoutMs`.
import { withTimeout } from "@knowhow/timeouts";

import type { AccessLevel } from "../domain/query-context.js";
import type { Ref } from "../domain/ranking-policy.js";

export interface CodeHitRef {
  type: "chunk" | "proposition";
  id: string;
}

export interface ProfilePointerLookupPort {
  lookup(request: { tenantId: string; accessLevel: AccessLevel; refs: CodeHitRef[] }): Promise<{ ref: Ref; profileDocumentId: string }[]>;
}

export const DEFAULT_PROFILE_POINTER_TIMEOUT_MS = 300;

export type ProfilePointerFailure = "error" | "timeout";

/** `Ref` key -> profile document id, for the refs the caller may follow to a profile. */
export type ProfilePointers = Record<string, string>;

export async function lookupProfilePointers(
  port: ProfilePointerLookupPort | undefined,
  tenantId: string,
  accessLevel: AccessLevel,
  refs: readonly Ref[],
  options: { timeoutMs?: number; onFailure?: (reason: ProfilePointerFailure, error: unknown) => void } = {},
): Promise<ProfilePointers | undefined> {
  // Summaries and communities span documents: no pointer.
  const codeRefs = refs.filter((ref): ref is CodeHitRef => ref.type === "chunk" || ref.type === "proposition");
  if (port === undefined || codeRefs.length === 0) return undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROFILE_POINTER_TIMEOUT_MS;
  try {
    const found = await withTimeout(port.lookup({ tenantId, accessLevel, refs: codeRefs }), timeoutMs, "conventions profile lookup");
    if (found.length === 0) return undefined;
    return Object.fromEntries(found.map((pointer) => [`${pointer.ref.type}:${pointer.ref.id}`, pointer.profileDocumentId]));
  } catch (error) {
    try {
      options.onFailure?.(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "error", error);
    } catch {
      // telemetry is best-effort
    }
    return undefined;
  }
}

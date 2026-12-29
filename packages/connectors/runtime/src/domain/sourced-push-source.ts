/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Per-source registry entry for `IngestSourcedPushEvent` / `DeliverPushEvents`
// (spec-agent-notes.md D1-D3). Set at the composition root only: the runtime
// never imports the producing module (here `agent-notes`), it just receives
// this plain description. A source that is not registered can neither enqueue
// through `IngestSourcedPushEvent` nor carry a scopes override.

/** Default rows claimed per sourced container per drain tick (plan A14). */
export const DEFAULT_SOURCED_DRAIN_CAP = 20;
/** Default per-row `documentIngest` budget for sourced rows. */
export const DEFAULT_SOURCED_ROW_TIMEOUT_MS = 30_000;

export interface SourcedPushSource {
  readonly source: string;
  /** The one reserved container ref this source writes to. */
  readonly containerRef: string;
  /** Allow-list predicate for a per-event scopes override. Checked at ingest
   *  and again at delivery; a failing row is parked, never defaulted. */
  readonly scopesAllowed: (scopes: readonly string[]) => boolean;
  /** Validator for a pushed `(visibility, ownerSubject)`. Checked at ingest and again at delivery;
   *  when registered, an upsert failing it (or lacking visibility) is rejected / parked, never
   *  defaulted to org. Omitted = this source pushes no visibility (legacy, org). */
  readonly visibilityAllowed?: (visibility: string, ownerSubject: string | null, sourceId: string, sharedBy?: string | null, groupId?: string | null) => boolean;
  /** plan-memory-groups.md D5: live check that the group exists and the owner is a current member. Called at ingest and again at
   *  delivery for a `group` row. Must fail closed (any error is a rejection). Omitted on a source that pushes `group` = every group row parks. */
  readonly groupAllowed?: (tenantId: string, ownerSubject: string, groupId: string) => Promise<boolean>;
  readonly drainCap?: number;
  readonly rowTimeoutMs?: number;
}

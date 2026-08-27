// deriveConnectorStatus — pure predicate implementing docs/specs/spec-
// connector-health.md Decision 5's exact "needs attention" rule for
// pull-connector containers, plus the "Never synced" state named in that
// same PRD's UX & Design → Flows section: "tenant has connectors configured
// but none have ever synced (cursor IS NULL, no last_incremental_at) → row
// shows an explicit 'Never synced' state, not blank cells or a
// false-positive 'needs attention' flag (never-synced ≠ quarantined ≠
// errored)."
//
// Precedence (checked in this order, first match wins):
//   1. quarantined   — Decision 5: `quarantined = true`. Checked before
//      never_synced: `retry-policy.ts`'s `decideOutcomeForError` quarantines
//      unconditionally on an `auth`/`permanent` error even on a container's
//      very first sync attempt, before any cursor/timestamp is ever
//      persisted — so never_synced and quarantined ARE simultaneously
//      possible, and Decision 5's own priority (a container needing
//      attention must never be masked as a neutral state) requires
//      quarantined to win that tie.
//   2. recent_error  — Decision 5: `last_error IS NOT NULL` (failed but not
//      yet quarantined — a lesser severity than quarantined, per Decision 6's
//      Badge tone mapping: neutral, not danger). Same reasoning as above: a
//      first-attempt transient failure can set `last_error` before any
//      cursor/timestamp exists.
//   3. never_synced  — cursor IS NULL and no timestamp has ever been
//      recorded (lastIncrementalAt/lastSweepAt both null), and neither
//      needs-attention condition above applies.
//   4. healthy       — none of the above.

export type ConnectorHealthStatus = "healthy" | "recent_error" | "quarantined" | "never_synced";

export interface ConnectorHealthStatusInput {
  readonly cursor: string | null;
  readonly lastIncrementalAt: string | null;
  readonly lastSweepAt: string | null;
  readonly quarantined: boolean;
  readonly lastError: string | null;
}

export function deriveConnectorStatus(state: ConnectorHealthStatusInput): ConnectorHealthStatus {
  if (state.quarantined) {
    return "quarantined";
  }
  if (state.lastError !== null) {
    return "recent_error";
  }
  const neverSynced = state.cursor === null && state.lastIncrementalAt === null && state.lastSweepAt === null;
  if (neverSynced) {
    return "never_synced";
  }
  return "healthy";
}

// The one place that says how an agent saves a durable learning and who can read it. Change the visibility
// wording HERE when spec-shared-memory.md (proposed) ships private/org visibility; today notes are visible to
// the whole tenant, so the sentence must not claim otherwise.
export const SAVE_GUIDANCE =
  "To save a durable learning for future sessions: knowhow-axi remember <key> --title ... --body ... (curated conclusion only, never secrets or logs). Visibility today: every note is visible to the whole tenant; private or org-only notes are not available yet.";

/** Stop-hook nudge shown to the agent once per session; reuses the same visibility sentence. */
export const SAVE_NUDGE_REASON = `If this session produced a durable, non-obvious learning worth keeping, save it now. Otherwise just stop. ${SAVE_GUIDANCE}`;

/**
 * Opt-in capture Stop-hook text (plan-memory-auto-capture CAP-2.1). Points only at `propose` (a local queue, no network).
 * It must never name or hint at `proposals accept`: accepting is a human act, and a test pins that.
 */
export const CAPTURE_REASON =
  "If this session produced durable, non-obvious learnings, queue at most 3 for the member to review: knowhow-axi propose --title ... --body ... (one conclusion per call, a few sentences). " +
  "No secrets, no raw command or tool output, no personal data, no copied text. Nothing leaves this machine until the member reviews it. Otherwise just stop.";

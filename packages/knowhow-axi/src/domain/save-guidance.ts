// The one place that says how an agent saves a durable learning and who can read it. Change the visibility
// wording HERE when spec-shared-memory.md (proposed) ships private/org visibility; today notes are visible to
// the whole tenant, so the sentence must not claim otherwise.
export const SAVE_GUIDANCE =
  "To save a durable learning for future sessions: knowhow-axi remember <key> --title ... --body ... (curated conclusion only, never secrets or logs). Visibility today: every note is visible to the whole tenant; private or org-only notes are not available yet.";

/** Stop-hook nudge shown to the agent once per session; reuses the same visibility sentence. */
export const SAVE_NUDGE_REASON = `If this session produced a durable, non-obvious learning worth keeping, save it now. Otherwise just stop. ${SAVE_GUIDANCE}`;

/* eslint-disable @typescript-eslint/require-await -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The reserved-ref branch of DeliverPushEvents' resolveContextDefaults (spec-agent-notes.md D2, R12, A15).
// `containerRef` carries no source, so the reserved `agent-notes` ref is dispatched here, BEFORE the webhook lookup
// (webhook container creation rejects that ref, so a webhook container can never shadow it). The defaults come from
// the agent-notes barrel: base scope `note:_`, never `global`/`project:`, `internal`, tier 3. Per-row scopes are the
// runtime's per-source override, not this function's concern. Beliefs (P5-D1) share the `note:_` defaults so ranking weights apply. Unconditional: queued notes must drain with the flag off.
import { AGENT_BELIEFS_CONTAINER_REF, AGENT_NOTES_CONTAINER_REF, agentNotesContextDefaults } from "@knowhow/agent-notes";
import type { ContextDefaults } from "@knowhow/indexing";

// eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
export function withAgentNotesContextDefaults(webhookDefaults: (containerRef: string) => Promise<ContextDefaults>): (containerRef: string) => Promise<ContextDefaults> {
  return async (containerRef) => (containerRef === AGENT_NOTES_CONTAINER_REF || containerRef === AGENT_BELIEFS_CONTAINER_REF ? agentNotesContextDefaults() : webhookDefaults(containerRef));
}

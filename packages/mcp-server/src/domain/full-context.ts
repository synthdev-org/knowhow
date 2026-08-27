// Shared `full_context`/`compactFactContextEnabled` resolution
// (docs/plans/plan-axi-mcp-adaptation.md Phase 2; spec-axi.md R2.3) —
// search-tool.ts, related-tool.ts, and resources.ts's `knowhow://graph/{ref}`
// handler each need the SAME `useCompact` boolean derived from the SAME two
// deps fields (code-review finding: this was copy-pasted verbatim across all
// three instead of sharing one helper, despite this module already
// extracting an analogous `resolveResponseFormat` in tool-registrations.ts
// for the same reason). Pulled out once here so a future change to R2.3's
// full_context-always-wins precedence rule has exactly one call site.

export interface FullContextDeps {
  compactFactContextEnabled: boolean;
  onFullContextRequested?: () => void;
}

/**
 * `full_context: true` always wins over `compactFactContextEnabled`, never
 * the other way around — flag-off + `full_context: true` must still be full
 * (the flag being off already means full output regardless of what the
 * caller asks for). `onFullContextRequested` fires whenever the caller
 * explicitly asks for full context, regardless of the flag's own state.
 */
export function resolveUseCompact(deps: FullContextDeps, fullContext: boolean | undefined): boolean {
  if (fullContext === true) {
    deps.onFullContextRequested?.();
  }
  return deps.compactFactContextEnabled && fullContext !== true;
}

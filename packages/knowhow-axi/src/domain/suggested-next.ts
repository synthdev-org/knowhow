// Contextual next-step suggestions, rendered as CLI text
// (docs/plans/plan-deliver-axi-cli.md Phase 2; docs/specs/spec-knowhow-axi.md
// R9.1/R9.2). Mirrors `packages/mcp-server/src/domain/suggested-next.ts`'s
// exact hint semantics — a "fetch" hint iff a result's content was
// truncated, a "related" hint iff `related_entities` is present — computed
// client-side from those two booleans rather than trusting the server's own
// `suggested_next` JSON array, per G2. The two conditions are independent,
// not mutually exclusive: a result can produce neither, either, or both
// lines.
//
// Unlike `mcp-server/`'s version, this renders CLI-appropriate text lines
// ("Run 'knowhow-axi fetch <ref>' for full content") rather than a
// structured `{ action, ref, reason }` array — there is no downstream JSON
// consumer here, only a terminal.
//
// R9.2 (mirroring `spec-axi.md`'s R5.4): a `fetch`-shaped single-object
// result is already self-contained and must omit suggestions entirely, not
// render an empty array/string. `mcp-server/`'s own version leaves this to
// its caller simply never invoking the helper for a detail view; here it is
// made structural instead — `resultKind: "fetch-detail"` always yields
// `undefined` regardless of the other params — so the omission is provable
// by a domain-level unit test rather than depending on every future call
// site remembering not to call this function for a fetch result.

export type SuggestedNextResultKind = "search-result" | "fetch-detail";

export interface SuggestedNextParams {
  resultKind: SuggestedNextResultKind;
  ref: string;
  contentTruncated: boolean;
  hasRelatedEntities: boolean;
}

/**
 * Builds one result's suggested-next-step lines. Returns `undefined` (not
 * `[]`) for `resultKind: "fetch-detail"` — R9.2. For `resultKind:
 * "search-result"`, returns a `"fetch"` line iff `contentTruncated` (R9.1)
 * and a `"related"` line iff `hasRelatedEntities` (R9.1); an array (possibly
 * empty, if neither condition holds for that particular result).
 */
export function suggestedNextLines(params: SuggestedNextParams): string[] | undefined {
  if (params.resultKind === "fetch-detail") {
    return undefined;
  }

  const lines: string[] = [];
  if (params.contentTruncated) {
    lines.push(`Run 'knowhow-axi fetch ${params.ref}' for full content`);
  }
  if (params.hasRelatedEntities) {
    lines.push(`Run 'knowhow-axi related ${params.ref}' to see connections`);
  }
  return lines;
}

// Identifier scheme (spec-mcp-server.md "Identifier scheme"): every
// cross-boundary ref is a prefixed opaque string — `doc:`/`chunk:`/`prop:`/
// `summary:`/`entity:`. `search/app`'s ports already accept/parse these prefixed
// strings directly (`GetRef`/`GetRelated` both take the raw string and
// throw `InvalidRefError` for a bad prefix or an `entity:` ref passed to
// `GetRef` — see @knowhow/search's `parseDetailRef`/`parseEntitySelector`),
// so mcp-server never re-parses an incoming ref itself. What mcp-server DOES
// own is the reverse direction: rendering a `{type, id}` pair that crosses
// BACK from `indexing/` (via search/'s DTOs) into the wire-level prefixed
// string a caller expects in a JSON response (plan-phase-4.md "A. IndexQuery":
// "the chunk:<uuid> string rendering is mcp-server/'s presentation concern,
// never indexing's").
const REF_PREFIX_BY_TYPE: Record<string, string> = {
  document: "doc",
  chunk: "chunk",
  proposition: "prop",
  summary: "summary",
};

/**
 * Renders a `{type, id}` ref pair (as returned by `search/app`'s DTOs, which
 * mirror `indexing/`'s closed ref-type union) into its wire-level prefixed
 * string. Throws only on an unrecognized `type` — a defensive guard, never
 * expected to trigger given `type` is a closed union upstream.
 */
export function renderRef(ref: { type: string; id: string }): string {
  const prefix = REF_PREFIX_BY_TYPE[ref.type];
  if (prefix === undefined) {
    throw new Error(`mcp-server: unrecognized ref type "${ref.type}" has no wire-prefix mapping`);
  }
  return `${prefix}:${ref.id}`;
}

/** Entities render as `entity:<uuid>` — the one ref type never inferred from `REF_PREFIX_BY_TYPE`, since entities never cross via `GetRef`'s ref-type union (they resolve only via `GetRelated`). */
export function renderEntityRef(id: string): string {
  return `entity:${id}`;
}

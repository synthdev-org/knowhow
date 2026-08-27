// Ambient session setup snippet (docs/specs/spec-knowhow-axi.md R7.1;
// docs/plans/plan-deliver-axi-cli.md Phase 4). A pure function producing the
// ready-to-paste `CLAUDE.md`/`AGENTS.md` block `app/setup-command.ts` prints
// or appends — mirrors the AXI README's own documented pattern ("Add to your
// `CLAUDE.md`... Use `gh-axi` for GitHub"): instructs an agent reading a
// project's `CLAUDE.md`/`AGENTS.md` to prefer `knowhow-axi` over raw MCP tool
// calls for knowledge-base lookups.
//
// Reuses `help-text.ts`'s own `REF_PREFIX_RULE` constant rather than
// hand-copying the ref-prefix disambiguation text a second time — one
// wording, one place it can drift out of sync.
import { REF_PREFIX_RULE } from "./help-text.js";

export const SETUP_SNIPPET =
  "## Knowledge base lookups (knowhow-axi)\n\n" +
  "Prefer the `knowhow-axi` CLI over raw `knowhow_search`/`knowhow_fetch`/`knowhow_related` MCP\n" +
  "tool calls for knowledge-base lookups — it renders the same data in a smaller, more\n" +
  "token-efficient encoding.\n\n" +
  '- `knowhow-axi search "<query>"` — search the indexed knowledge base.\n' +
  "- `knowhow-axi fetch <ref>` — fetch full detail for a `doc:`/`chunk:`/`prop:` ref.\n" +
  "- `knowhow-axi related <entity_ref>` — find entities related to a given entity.\n\n" +
  `${REF_PREFIX_RULE}\n\n` +
  "Run `knowhow-axi <command> --help` for flags and more examples.";

/** Pure — always returns the same stable snippet text (`SETUP_SNIPPET`). */
export function setupSnippet(): string {
  return SETUP_SNIPPET;
}

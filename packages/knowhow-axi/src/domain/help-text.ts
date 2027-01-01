/* eslint-disable @typescript-eslint/no-unnecessary-template-expression, xss/no-mixed-html -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Top-level and per-subcommand `--help` text (docs/specs/spec-knowhow-axi.md
// R10.1/R10.2; docs/plans/plan-deliver-axi-cli.md Phase 3). Pure string
// constants/functions — no I/O, no adapter/vendor-SDK import — so this lives
// in `domain/` per architecture rule 2, mirroring this package's other pure
// "content this CLI prints" files (`render-format.ts`).
//
// R10.1: `knowhow-axi --help` and every `knowhow-axi <subcommand> --help`
// each contain >= 2 concrete example invocations plus the ref-prefix
// disambiguation rule — the `doc:`/`chunk:`/`prop:`/`entity:` scheme
// `packages/mcp-server/src/adapters/http/tool-registrations.ts`'s
// `SEARCH_TOOL_DESCRIPTION`/`FETCH_TOOL_DESCRIPTION`/`RELATED_TOOL_DESCRIPTION`
// already document server-side, adapted here to shell invocation syntax.
// R10.2: every documented flag from Phases 1-2 (`--full`, `--full-context`,
// `--json`, `--mcp-url`, `--timeout-ms`) is listed in that SAME text — no
// separate docs site required to discover them.
export const REF_PREFIX_RULE =
  "Ref prefixes disambiguate what a ref points to: doc:<uuid> (a whole document), " +
  "chunk:<uuid> (one chunk of a document), prop:<uuid> (one extracted proposition), " +
  "entity:<uuid> (a graph entity — pass to 'related', never to 'fetch').";

const GLOBAL_FLAGS_BLOCK =
  "  --mcp-url <url>       mcp-server URL (or KNOWHOW_MCP_URL env var)\n" +
  "  --timeout-ms <ms>     Request timeout in ms, default 15000 (or KNOWHOW_AXI_TIMEOUT_MS env var)\n" +
  "  --json                Print the raw tool response as plain JSON instead of TOON\n" +
  "  --full                Show untruncated content and every field on each row\n" +
  "  --full-context        Show the full fact_context object instead of the narrowed default\n" +
  "  --help, -h            Show this help";

export const TOP_LEVEL_HELP =
  "knowhow-axi — a token-efficient CLI over knowhow's MCP search surface.\n\n" +
  "Usage:\n" +
  "  knowhow-axi <command> [args] [flags]\n\n" +
  "Commands:\n" +
  "  search <query>          Search the indexed knowledge base\n" +
  "  fetch <ref>              Fetch full detail for a doc:/chunk:/prop: ref\n" +
  "  related <entity_ref>     Find entities related to a given entity\n" +
  "  sources                  List what is indexed: projects, sources, document counts and freshness\n" +
  "  setup                    Print (or --write) a ready-to-paste CLAUDE.md/AGENTS.md snippet\n" +
  "  remember <key>           Save a curated note for the team (needs KNOWHOW_NOTES_KEY)\n" +
  "  forget <key>|--all --confirm  Delete one of your own notes, or all of them\n" +
  "  notes [<key>]            List your notes (--team for everyone's), or check one note's state\n" +
  "  propose --title T --body B  Queue a candidate note LOCALLY for your review (nothing is uploaded)\n" +
  "  proposals [list|show|edit|reject|accept <id>]  Review queued candidates one by one; accept saves a private note\n" +
  "  install|uninstall|status <agent>  One-command agent setup (claude-code, cursor, codex, opencode, all)\n" +
  "  hook session-start|user-prompt|stop|cursor-session-start  Agent hooks (fail-open): repo context, one prompt recall, opt-in save nudge\n\n" +
  `${REF_PREFIX_RULE}\n\n` +
  "Examples:\n" +
  '  knowhow-axi search "how does tenant isolation work"\n' +
  "  knowhow-axi fetch doc:3fa85f64-5717-4562-b3fc-2c963f66afa6\n" +
  "  knowhow-axi related entity:3fa85f64-5717-4562-b3fc-2c963f66afa6 --depth 2\n" +
  '  knowhow-axi remember payments/retry-policy --title "Retries stop after 5" --body "..." --repo acme/payments\n\n' +
  "Global flags:\n" +
  `${GLOBAL_FLAGS_BLOCK}\n\n` +
  "Run 'knowhow-axi <command> --help' for command-specific flags and examples.";

export const SEARCH_HELP =
  "knowhow-axi search — search the indexed knowledge base.\n\n" +
  "Usage:\n" +
  "  knowhow-axi search <query> [flags]\n\n" +
  `${REF_PREFIX_RULE}\n\n` +
  "Examples:\n" +
  '  knowhow-axi search "how does tenant isolation work"\n' +
  '  knowhow-axi search "webhook retry backoff" --json\n' +
  '  knowhow-axi search "retry policy" --repo acme/payments\n\n' +
  "Flags:\n" +
  `${GLOBAL_FLAGS_BLOCK}\n` +
  "  --repo <org/repo>     Prefer team notes written about this repository (maps to the note:<repo> scope)";

export const FETCH_HELP =
  "knowhow-axi fetch — fetch full detail for a doc:/chunk:/prop: ref (entity: refs are invalid here — use 'related').\n\n" +
  "Usage:\n" +
  "  knowhow-axi fetch <ref> [flags]\n\n" +
  `${REF_PREFIX_RULE}\n\n` +
  "Examples:\n" +
  "  knowhow-axi fetch doc:3fa85f64-5717-4562-b3fc-2c963f66afa6\n" +
  "  knowhow-axi fetch chunk:9c858901-8a57-4791-81fe-4c455b099bc9 --full\n\n" +
  "Flags:\n" +
  `${GLOBAL_FLAGS_BLOCK}`;

export const RELATED_HELP =
  "knowhow-axi related — graph traversal from an entity_ref (entity:<uuid> or a bare name).\n\n" +
  "Usage:\n" +
  "  knowhow-axi related <entity_ref> [flags]\n\n" +
  `${REF_PREFIX_RULE}\n\n` +
  "A bare (unprefixed) name is resolved by lookup and may fail with AMBIGUOUS_REFERENCE (exit 2)\n" +
  "if it matches entities of more than one type — pass --entity-type to disambiguate.\n\n" +
  "Examples:\n" +
  "  knowhow-axi related entity:3fa85f64-5717-4562-b3fc-2c963f66afa6 --depth 2\n" +
  '  knowhow-axi related "Acme Corp" --entity-type organization --rel-filter mentions\n\n' +
  "Flags:\n" +
  `${GLOBAL_FLAGS_BLOCK}\n` +
  "  --entity-type <type>  Disambiguate a bare entity name across entity types\n" +
  "  --depth <n>           Traversal depth, 1-5, default 1\n" +
  "  --rel-filter <rel>    Restrict to a relationship type (repeatable)";

export const SOURCES_HELP =
  "knowhow-axi sources — list what is indexed for you, grouped by project, to tell a retrieval miss from a coverage gap.\n\n" +
  "Usage:\n" +
  "  knowhow-axi sources [flags]\n\n" +
  "Each source shows documents (how many you can read), last_indexed_at, last_sync_at, sync_state\n" +
  "(ok, failing, quarantined, never_synced, unknown, undeclared, or push for sources that receive content), enabled, llm_enrichment\n" +
  "and policy_tier. A source that has never synced is listed with 0 documents. Only sources you may read are\n" +
  "listed, and counts cover only documents you can read. truncated: true means the list was cut at the server cap.\n\n" +
  "Examples:\n" +
  "  knowhow-axi sources\n" +
  "  knowhow-axi sources --json\n\n" +
  "Flags:\n" +
  `${GLOBAL_FLAGS_BLOCK}`;

// R7.1 (docs/specs/spec-knowhow-axi.md) — `setup` never talks to
// `mcp-server/`, so unlike the three help texts above it does not carry
// `GLOBAL_FLAGS_BLOCK`/`REF_PREFIX_RULE` (`--mcp-url`/`--json`/etc. don't
// apply to a purely local operation) and is deliberately NOT part of R10.1/
// R10.2's own gated assertions in `help-text.test.ts` — those two
// requirements are scoped to Phases 1-2's commands specifically.
export const SETUP_HELP =
  "knowhow-axi setup — print (or append) a ready-to-paste CLAUDE.md/AGENTS.md snippet that\n" +
  "instructs an agent to prefer knowhow-axi over raw MCP tool calls for knowledge-base lookups.\n\n" +
  "Usage:\n" +
  "  knowhow-axi setup [flags]\n\n" +
  "Examples:\n" +
  "  knowhow-axi setup\n" +
  "  knowhow-axi setup --write CLAUDE.md\n\n" +
  "Flags:\n" +
  "  --write <file>        Append the snippet to <file> (idempotent). AGENTS.md and *.mdc (Cursor rule) files get a managed block instead, replaced in place on re-run\n" +
  "  --help, -h            Show this help";

const NOTES_FLAGS_BLOCK =
  "  --notes-url <url>     Notes service URL (or KNOWHOW_NOTES_URL); plaintext http:// only to localhost\n" +
  "  --timeout-ms <ms>     Request timeout in ms, default 15000 (or KNOWHOW_AXI_TIMEOUT_MS env var)\n" +
  "  --json                Print plain JSON instead of TOON\n" +
  "  --help, -h            Show this help\n\n" +
  "The write key comes from the KNOWHOW_NOTES_KEY env var (issue one on the Agent keys page). It is never the\n" +
  "search key KNOWHOW_API_KEY, and it is never printed. Errors are printed on stdout with retryable/retry_after_s.";

export const REMEMBER_HELP =
  "knowhow-axi remember — save one curated conclusion for the team. Never pass raw logs, transcripts or secrets:\n" +
  "a note may be shared with teammates (org visibility) and cannot be fully recalled from backups. When the server has private-by-default on, a new note is private to you. Keys are yours alone and\n" +
  "namespaced by you (use payments/retry-policy); the same key replaces your earlier note.\n\n" +
  "Usage:\n" +
  "  knowhow-axi remember <key> --title <title> (--body <text> | --body-file <file> | -) [flags]\n\n" +
  "Examples:\n" +
  '  knowhow-axi remember payments/retry-policy --title "Retries stop after 5 attempts" --body "The worker gives up after 5; see backoff.ts" --repo acme/payments --path src/backoff.ts\n' +
  '  echo "Use the staging DB for migrations first" | knowhow-axi remember ops/migrations --title "Migrate on staging first" -\n' +
  '  knowhow-axi remember payments/retry-note --title "Retry policy is wrong" --body "..." --repo acme/payments --disputes <authorUuid>/payments/retry-policy\n\n' +
  "Flags:\n" +
  "  --title <text>        Required, one line, up to 200 chars\n" +
  "  --body <text>         Note text (or --body-file <file>, or - to read stdin); empty is refused\n" +
  "  --repo <org/repo>     The repository the note is about\n" +
  "  --tag <tag>           Tag, repeatable\n" +
  "  --path <file[#symbol]> Code the note is about, repeatable (needs --repo)\n" +
  "  --commit <sha>        Commit the note was written at (auto-filled from git when --repo is given)\n" +
  "  --no-commit           Do not auto-fill the commit\n" +
  "  --disputes <ref>      Mark a teammate's note you believe is wrong, as <authorUuid>/<key>, repeatable\n" +
  "  --no-similar          Skip the check for similar notes (uses KNOWHOW_MCP_URL / KNOWHOW_API_KEY)\n" +
  "  --ttl-days <n>        Expire the note after n days (whole number, at least 1); unset follows the server default\n" +
  "  --mcp-url <url>       mcp-server URL for the similar-note check (or KNOWHOW_MCP_URL env var)\n" +
  `${NOTES_FLAGS_BLOCK}`;

// eslint-disable-next-line xss/no-mixed-html -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
export const FORGET_HELP =
  "knowhow-axi forget — delete one of your own notes by key. Repeating it is safe (exit 0 even if it was already gone).\n\n" +
  "Usage:\n" +
  "  knowhow-axi forget <key> [flags]\n" +
  "  knowhow-axi forget --all --confirm [flags]\n\n" +
  "--all deletes every note you own (never anyone else's) and needs --confirm. It is accepted, not instant: deletion\n" +
  "finishes as the queue drains. If the output says remaining, repeat the same command.\n\n" +
  "Examples:\n" +
  "  knowhow-axi forget payments/retry-policy\n" +
  "  knowhow-axi forget ops/migrations --json\n" +
  "  knowhow-axi forget --all --confirm\n\n" +
  "Flags:\n" +
  "  --all                 Forget all of your own notes (with --confirm)\n" +
  "  --confirm             Required with --all\n" +
  `${NOTES_FLAGS_BLOCK}`;

export const NOTES_HELP =
  "knowhow-axi notes — list your notes, list the team's org-visible notes, or check one of your notes (indexed, pending, parked, absent).\n\n" +
  "Usage:\n" +
  "  knowhow-axi notes [<key>] [flags]\n\n" +
  "Examples:\n" +
  "  knowhow-axi notes\n" +
  "  knowhow-axi notes --team --limit 50\n" +
  "  knowhow-axi notes payments/retry-policy\n\n" +
  "Flags:\n" +
  "  --team                List teammates' org-visible notes, never their private ones (text written by others is fenced as untrusted)\n" +
  "  --limit <n>           Page size, 1-100, default 20\n" +
  "  --cursor <cursor>     Next page, from the previous output\n" +
  `${NOTES_FLAGS_BLOCK}`;

const INSTALL_FLAGS_BLOCK =
  "  --mcp-url <url>       mcp-server URL (or KNOWHOW_MCP_URL env var)\n" +
  "  --skills-url <url>    Base URL of the server's skills listener (or KNOWHOW_SKILLS_URL env var)\n" +
  "  --skill-file <path>   Install the skill from a local SKILL.md instead of --skills-url\n" +
  "  --save-nudge          (install claude-code) also add the opt-in Stop hook that asks the agent to save learnings\n" +
  "  --capture             (install claude-code, codex) also add the opt-in Stop hook that asks the agent to queue learnings for YOUR review (nothing leaves this machine until you accept)\n" +
  "  --help, -h            Show this help";

const AGENT_NOTE = "Agents: claude-code (MCP, skill, SessionStart + UserPromptSubmit hooks, opt-in Stop save nudge), codex (MCP, hooks, AGENTS.md block), cursor (MCP, sessionStart hook), opencode (MCP, AGENTS.md block, first-prompt recall plugin), or all (every agent found on this machine). Edits are idempotent, back up each edited file as <file>.knowhow-backup, and touch only knowhow's own entries.";

export const INSTALL_HELP =
  "knowhow-axi install — set up knowhow for an agent in one command.\n\n" +
  "Usage:\n  knowhow-axi install <claude-code|cursor|codex|opencode|all> [flags]\n\n" +
  "Registers the knowhow MCP server (via `claude mcp add --scope user`; the header references $KNOWHOW_API_KEY, the key itself is never stored),\n" +
  "installs the skill into ~/.claude/skills/knowhow, and adds SessionStart and UserPromptSubmit hooks to ~/.claude/settings.json.\n" +
  "--save-nudge also adds a Stop hook that, once per session in a non-trivial session, asks the agent to save durable learnings with 'remember' (off by default).\n" +
  "--capture adds a Stop hook that asks the agent to queue up to 3 learnings with 'propose' (a local 0600 queue; only a person at a terminal can accept one; KNOWHOW_CAPTURE=0 disables it; off by default).\n" +
  "Transcripts are never retained; use 'knowhow-axi remember' for deliberate notes.\n" +
  `${AGENT_NOTE}\n\n` +
  "Examples:\n" +
  "  knowhow-axi install claude-code --mcp-url https://knowhow.example.com/mcp --skills-url https://knowhow.example.com:3690\n" +
  "  knowhow-axi install claude-code --skill-file ./apps/server/public/skills/knowhow/SKILL.md\n" +
  "  knowhow-axi install all --mcp-url https://knowhow.example.com/mcp\n\n" +
  "Flags:\n" +
  `${INSTALL_FLAGS_BLOCK}`;

export const UNINSTALL_HELP =
  "knowhow-axi uninstall — remove what 'install' added.\n\n" +
  "Usage:\n  knowhow-axi uninstall <agent>\n\n" +
  "Removes only the MCP entry named knowhow, knowhow's own SKILL.md and its hook entries (SessionStart, UserPromptSubmit, Stop).\n" +
  `${AGENT_NOTE}\n\n` +
  "Examples:\n  knowhow-axi uninstall claude-code\n  knowhow-axi status claude-code\n\n" +
  "Flags:\n" +
  `${INSTALL_FLAGS_BLOCK}`;

export const STATUS_HELP =
  "knowhow-axi status — show which parts of 'install' are in place.\n\n" +
  "Usage:\n  knowhow-axi status <agent>\n\n" +
  "Prints installed/missing for mcp, skill, hook, prompt-hook and save-nudge; always exits 0 unless the arguments are wrong.\n\n" +
  "Examples:\n  knowhow-axi status claude-code\n  knowhow-axi install claude-code --help\n\n" +
  "Flags:\n" +
  `${INSTALL_FLAGS_BLOCK}`;

export const HOOK_HELP =
  "knowhow-axi hook — Claude Code hook entry points (installed by 'install').\n\n" +
  "Usage:\n  knowhow-axi hook <session-start|user-prompt|stop|cursor-session-start>   (reads the hook JSON on stdin)\n\n" +
  "session-start: infers org/repo from the git remote of the session's cwd, runs a repo-scoped search and prints a compact,\n" +
  "untrusted-fenced context block. user-prompt: at most once per session, searches for the prompt text (skipped for slash\n" +
  "commands, short prompts and anything secret-shaped). stop: opt-in save nudge, once per session, never loops.\n" +
  "When KNOWHOW_NOTES_KEY and KNOWHOW_NOTES_URL are set, context blocks end with how to save a note. Fail-open: always exits 0 and prints nothing on any error, timeout, missing\n" +
  "config, unreachable server or empty result.\n\n" +
  "Examples:\n" +
  `  echo '{"cwd":"/work/payments"}' | knowhow-axi hook session-start\n` +
  "  knowhow-axi hook --help";

export const PROPOSE_HELP =
  "knowhow-axi propose — queue ONE candidate note on this machine for you to review later. Nothing is sent anywhere.\n" +
  "Secret-shaped text is dropped (exit 3, only the kind is named); text that reads like an instruction to an AI agent is dropped.\n\n" +
  "Usage:\n" +
  "  knowhow-axi propose --title <title> (--body <text> | -) [flags]\n\n" +
  "Examples:\n" +
  '  knowhow-axi propose --title "Retries stop after 5 attempts" --body "The worker gives up after 5; see backoff.ts" --repo acme/payments\n' +
  '  echo "Use the staging DB for migrations first" | knowhow-axi propose --title "Migrate on staging first" -\n\n' +
  "Flags:\n" +
  "  --repo <org/repo>     The repository the conclusion is about\n" +
  "  --session <id>        Session id; at most 5 proposals per session (10 per day, 20 in the queue, unreviewed ones expire after 14 days)\n" +
  "  --json                JSON output instead of TOON\n" +
  "  --help, -h            Show this help";

export const PROPOSALS_HELP =
  "knowhow-axi proposals — review the candidate notes queued on this machine, one at a time. Accepting saves a PRIVATE note\n" +
  "(key capture/<slug>) through the normal remember path. Accept only works for a person at a terminal who types the id;\n"+
  "it refuses to run from an agent or a pipe, and there is no accept-all or bypass flag.\n\n" +
  "Usage:\n" +
  "  knowhow-axi proposals [list]\n" +
  "  knowhow-axi proposals show|reject <id>\n" +
  "  knowhow-axi proposals edit <id> [--title <t>] [--body <text>]\n" +
  "  knowhow-axi proposals accept <id> [--ttl-days N] [--no-similar]\n\n" +
  "Examples:\n" +
  "  knowhow-axi proposals\n" +
  "  knowhow-axi proposals accept 3fa85f64   (a person at a terminal types the id to confirm; agents cannot accept)\n\n" +
  "Flags:\n" +
  "  --ttl-days <n>        Expire the saved note after n days\n" +
  "  --no-similar          Skip the similar-note check\n" +
  "  --notes-url <url>, --mcp-url <url>, --timeout-ms <n>  As for remember\n" +
  "  --json                JSON output instead of TOON\n" +
  "  --help, -h            Show this help";

export type HelpSubcommand = "search" | "fetch" | "related" | "sources" | "setup" | "remember" | "propose" | "proposals" | "forget" | "notes" | "install" | "uninstall" | "status" | "hook";

const HELP_BY_SUBCOMMAND: Readonly<Record<HelpSubcommand, string>> = Object.freeze({
  search: SEARCH_HELP,
  fetch: FETCH_HELP,
  related: RELATED_HELP,
  sources: SOURCES_HELP,
  setup: SETUP_HELP,
  remember: REMEMBER_HELP,
  propose: PROPOSE_HELP,
  proposals: PROPOSALS_HELP,
  forget: FORGET_HELP,
  notes: NOTES_HELP,
  install: INSTALL_HELP,
  uninstall: UNINSTALL_HELP,
  status: STATUS_HELP,
  hook: HOOK_HELP,
});

/** Pure lookup — the one place a subcommand name becomes its own `--help` text. */
export function helpTextFor(subcommand: HelpSubcommand): string {
  return HELP_BY_SUBCOMMAND[subcommand];
}

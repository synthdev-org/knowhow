# knowhow-axi CLI — Technical PRD

**Status:** Decided, implemented · **Owner:** Andy Beak · **Last updated:** 2026-08-18

This PRD defines *requirements only*. Migration/implementation sequencing belongs to a future
delivery plan (`docs/plans/plan-*.md`, produced by `/plan-create` once this PRD is accepted) —
"Phases / Units" below names logical build units and their dependencies/risk for that future plan
to sequence, not implementation steps.

**Amended 2026-12-23** (`spec-agent-notes.md`, `docs/plans/plan-agent-notes.md` Phase 0): the CLI gains
three note commands (`remember`, `forget`, read-only `notes`) that talk to the separate `agent-notes/`
HTTP listener, and `search --repo`. R0.5 and the "no mutation" non-goal are narrowed, R6.1 gains the
note-command error contract, R6.5 states idempotency for the new writes, and the Security NFR now allows
a second credential sent to a second URL. The three read commands and `KNOWHOW_MCP_URL`/`KNOWHOW_API_KEY`
are unchanged. See "Agent notes commands (amended 2026-12-23)" below the requirements.

**Prior art:**
[AXI (`kunchenguid/axi`)](https://github.com/kunchenguid/axi) — the same MIT-licensed, external,
open-source framework `spec-axi.md` adapted for the MCP surface, this time adopted **literally**
(a real CLI, not a protocol adaptation). The direct structural precedent is
[`chrome-devtools-axi`](https://github.com/kunchenguid/chrome-devtools-axi), an AXI catalog entry
that wraps an existing MCP server (`chrome-devtools-mcp`) as a CLI — structurally identical to
what this PRD proposes: `knowhow-axi` wraps this repo's own `mcp-server/`. `spec-axi.md` (this
repo's MCP-surface adaptation, sequenced by `docs/plans/plan-axi-mcp-adaptation.md`) is a sibling,
not a prerequisite in the strict sense — see "Non-goals" and "Requirements" for exactly which
pieces of it this PRD depends on versus reimplements independently.

## Problem

the former roadmap (removed 2026-10-17) already names this gap, sourced from `spec-axi.md`'s own Non-goals: a second,
parallel agent-facing surface — a distributable client binary an agent invokes via shell —
alongside `mcp-server/`, not an amendment to it. Concretely, two things are true even once
`plan-axi-mcp-adaptation.md`'s four phases land:

1. **A shell-capable agent host still pays MCP protocol overhead** relative to a purpose-built
   CLI over the same backend. AXI's own published GitHub benchmark (`bench-github/published-
   results/STUDY.md`, summarized in the README) measured `GitHub MCP` at 87% success / $0.148 /
   34.2s / 6 turns versus `gh-axi` (wrapping the same underlying `gh` capability set) at 100% /
   $0.050 / 15.7s / 3 turns — less than half the cost, roughly half the turns, for a materially
   higher success rate. This is a benchmarked property of the MCP-vs-CLI comparison in general,
   not a knowhow-specific measurement (see Goals/G1 for how this PRD treats that gap).
2. **MCP structurally cannot deliver four of AXI's ten principles at all**, which is exactly why
   `spec-axi.md`'s own Non-goals excluded them: ambient session integration (principle 7, no
   "install into a session" mechanism over MCP), content-first / no-args default view (principle
   8, MCP tools are always explicitly invoked with arguments), and — more subtly — full credit
   for consistent help (principle 10, an MCP tool's `description` field is a much thinner surface
   than a real per-subcommand `--help`). A CLI is the only surface that can actually deliver
   these for knowhow.

**End user:** the calling agent — the same framing `spec-axi.md` used, and for the same reason:
every requirement below traces to whether it lets the agent complete a knowledge-base lookup in
fewer tokens, fewer round trips, or fewer turns, not to internal convenience for knowhow's own
maintainers. This is additive, not a replacement: any agent host that only speaks MCP (not
shell-capable, or that prefers protocol-level tool discovery) is completely unaffected and keeps
using `mcp-server/` exactly as today — nothing about `mcp-server/`'s existing contract changes as
a result of this PRD.

## Goals

- **G1 — Ship the ten AXI principles genuinely, not MCP-adapted approximations.** Success is
  principle conformance (every concrete, checkable behavior named in Requirements below), not a
  measured cost/turn-reduction number.
  - *Contrast, decided during this PRD's interview:* AXI's own README numbers (Problem, above)
    suggest the *shape* of benefit a knowhow-specific comparison would likely show, but this PRD
    deliberately does not commit to reproducing them for v1 — no benchmark harness is built now.
    If usage data later suggests the win isn't materializing, standing up a golden-set-style
    harness (the same discipline `spec-axi.md`'s own G1 and
    `tools/golden-set-mcp-payload-eval.ts` already use) is the natural follow-up, not scoped here.
- **G2 — Zero coupling to `mcp-server/`'s own AXI-adaptation flags.** The CLI's principle
  guarantees (minimal schema, truncation, token-efficient output) hold regardless of
  `MCP_COMPACT_FACT_CONTEXT_ENABLED`/`TOON_ENCODING_ENABLED`'s state on whatever `mcp-server/`
  instance it's pointed at — it does its own rendering client-side rather than depending on
  server-operator configuration it doesn't control.
  - *Success metric (decided, testable without production traffic):* unit tests prove the CLI's
    own rendering (field-narrowing/truncation/TOON-encoding) produces the same shape whether the
    backing `mcp-server/` call returned the compact or the full wire shape.
- **G3 — No Node.js runtime dependency on the target machine.** The shipped artifact is a single
  bundled executable, not a script requiring a separately-installed Node.js.
  - *Success metric (decided):* the built binary runs on a clean machine/container with no
    Node.js on `PATH`, verified as a CI acceptance gate (see Testing).

## Non-goals

- **Ingestion/mutation of any kind through the MCP surface** *(amended 2026-12-23: the three read
  commands stay read-only; the note commands `remember`/`forget` are the one deliberate exception, and
  they never touch `mcp-server/`, see "Agent notes commands")*. Mirrors `spec-mcp-server.md`'s own "No ingestion tool"
  non-goal exactly — this CLI is read-only, wrapping the same three capabilities as the three MCP
  tools and nothing else.
- **A content-first, no-args default view (AXI principle 8).** Blocked on a real, verified gap:
  `mcp-server/`'s `knowhow://documents`/`knowhow://stats` resources are still hard-stubbed
  (`packages/mcp-server/src/app/resources.ts`'s `handleDocumentsResource`/`handleStatsResource`
  unconditionally throw `NotImplementedUntilPhase6Error`), even though the `Inventory` port they'd
  need already exists and is consumed elsewhere (`wiki/`'s `ReconcileStructure`, per
  `spec-modules.md`'s `wiki/` dependency entry) — nobody has gone back and wired those two
  resources up since wiki/ adopted the port. Wiring them is `mcp-server/`'s own small, separate
  fix, tracked as a prerequisite in "Required amendments to other specs" below, not built as part
  of this PRD.
- **Ambient ecosystem ambitions.** No hosted registry, no "AXI catalog" listing beyond this one
  entry, no tooling for building other AXIs — this PRD ships exactly one AXI, for knowhow.
- **Any change to `mcp-server/`, `search/app`, or any existing module's business logic.** This is
  a new, additive client package with no in-process dependency edge from any existing module onto
  it — nothing in `spec-modules.md`'s dependency graph changes; `knowhow-axi` relates to
  `mcp-server/` the same way any other external MCP host does (over the network, authenticated,
  no special access).
- **A formal cost/turn-reduction benchmark harness for v1** (see G1) — deliberately deferred.
- **An interactive login/auth flow** (e.g. a `knowhow-axi login` command). Credential supply is
  non-interactive only for v1 (env var/config file) — AXI principle 6's "no interactive prompts,"
  applied to setup as much as to normal operation.
- **A separate open-source ecosystem play** (accepting community-contributed AXIs, a plugin
  system). Out of scope structurally — this is one product's one CLI.

## Scope, in priority order

| Priority | Item |
|---|---|
| Must | Core capability — `search`/`fetch`/`related` subcommands wrapping the three MCP tools 1:1 (foundation everything else sits on) |
| Must | Token-efficient output — client-owned TOON encoding of the CLI's own final output (Req. 1) |
| Must | Minimal default schemas — client-owned fact-context field narrowing, independent of server flags (Req. 2) |
| Must | Content truncation with a `--full` escape hatch (Req. 3) |
| Must | Definitive empty states (Req. 5) |
| Must | Structured errors, exit codes, no interactive prompts, fail loud on unknown flags (Req. 6) |
| Should | Pre-computed aggregates already on the wire, surfaced without a second call (Req. 4) |
| Should | Contextual next-step suggestions after each output (Req. 9) |
| Could | Ambient session context — a one-shot setup command (Req. 7) |
| Could | Rich, example-bearing per-subcommand `--help` (Req. 10) |
| Won't (v1) | Content-first no-args default view (Req. 8) — blocked, see Non-goals |

Cut under time pressure, in this order (least end-user impact first, weighted the same way
`spec-axi.md`'s own cut order was): rich help text first (a baseline `--help` still exists from
whatever CLI framework this uses — the AXI-quality enhancement, not `--help` itself, is what's
cut), then the ambient-session setup command (an agent still works fine with manual
`CLAUDE.md`/`AGENTS.md` instructions, just without the one-shot convenience), then next-step
suggestions, then aggregate passthrough (which has its own upstream dependency — see Open items) —
never below the Musts, which are the point of this PRD.

## Requirements

Each item is numbered by which of AXI's ten principles it implements; principle 8 has no R8
(Won't, v1 — see Non-goals). Every principle's guarantee is computed **client-side**, over
whatever plain data `mcp-server/` returns, per G2 — never dependent on that server's own
`response_format`/`full_context`/compact-context flags being set any particular way.

### Core capability (foundation)

- **R0.1** `knowhow-axi search <query>` maps 1:1 onto `knowhow_search`.
- **R0.2** `knowhow-axi fetch <ref>` maps 1:1 onto `knowhow_fetch`.
- **R0.3** `knowhow-axi related <entity_ref>` maps 1:1 onto `knowhow_related`.
- **R0.4** Every subcommand reads the target `mcp-server/` URL from `--mcp-url` or a
  `KNOWHOW_MCP_URL` env var, and a credential from `KNOWHOW_API_KEY` (or a configured OAuth
  client credential) — never prompted interactively (ties to R6.3).
- **R0.5** *(amended 2026-12-23, `spec-agent-notes.md`)* The commands `search`, `fetch`, `related` and
  `notes` perform no mutation. Exactly two subcommands write, `remember` and `forget`, and they write
  only to the `agent-notes/` listener (`KNOWHOW_NOTES_URL`), never to `mcp-server/`; this still mirrors
  `spec-mcp-server.md`'s "No ingestion tool" non-goal, which is unchanged.

### 1. Token-efficient output

- **R1.1** Every subcommand's stdout is TOON-encoded by default; a `--json` flag switches to
  plain JSON, for scripting or piping into another tool.
- **R1.2** TOON encoding happens entirely client-side, over whatever plain-JSON response
  `mcp-server/` returns — independent of that server's `response_format`/`TOON_ENCODING_ENABLED`
  state (G2).
- **R1.3** Uses the same `@toon-format/toon` library and exact-version-pin discipline
  `plan-axi-mcp-adaptation.md`'s Phase 3 already vetted (MIT-licensed, zero runtime dependencies,
  actively maintained) — not a second, independently-chosen encoder for the same format.
- **R1.4** TOON encoding round-trips losslessly for every field shape the CLI renders (arrays,
  nested objects, nullable fields, ISO date-time strings, and content containing TOON's own
  delimiter/quote/newline characters) — proven before this ships, mirroring `spec-axi.md`'s own
  R1.4 for the server-side encoder, not assumed transitively just because the library is shared.

### 2. Minimal default schemas

- **R2.1** Each subcommand's default output narrows `fact_context` to the same 4-field compact
  shape `spec-axi.md`'s R2.1 defined (`trust_tier`, `sensitivity`, `epistemic_status`, `scopes`),
  computed client-side regardless of whether `mcp-server/` returned the compact or full shape.
- **R2.2** A `--full-context` flag restores the full `fact_context` shape (the client-side mirror
  of `spec-axi.md`'s R2.3 escape hatch).
- **R2.3** `search`/`related` list rows show a minimal field set by default (`ref`, a short
  content preview, `score`); `--full` or `--json` shows everything returned.

### 3. Content truncation

- **R3.1** Same 500-character preview default and surrogate-pair-safe slicing
  `plan-axi-mcp-adaptation.md`'s Phase 1 established for `mcp-server/`'s own
  `content-preview.ts` — matching behavior, not a divergent threshold (see Open items for whether
  this is a shared primitive or an independently-maintained equivalent).
- **R3.2** A `--full` flag on any subcommand bypasses truncation for that call's content field(s).
- **R3.3** Truncation is shown appropriately to the *format*: `--json` mode exposes the literal
  `content_truncated`/`content_full_length` fields; the default TOON/terminal view instead shows a
  trailing truncation indicator plus the full length inline (e.g. `"...(500/2400 chars)"`) — a
  genuine, deliberate format difference from `spec-mcp-server.md`'s wire shape, not a literal
  passthrough, since a terminal-facing default should read naturally rather than mirror a JSON
  API's field set.

### 4. Pre-computed aggregates

- **R4.1** `search` surfaces `has_more` without a second round trip, once
  `plan-axi-mcp-adaptation.md`'s Phase 1 ships it on `knowhow_search`'s wire output — a named
  upstream dependency (see Open items). Until that field exists on the wire, the CLI computes
  nothing itself and simply omits it — it never fabricates a count or a has-more guess.
- **R4.2** No new expensive aggregate is computed by the CLI itself — the same "cheap-only" rule
  `spec-axi.md`'s own Non-goals already applied to `has_more`; the CLI only ever surfaces what
  `mcp-server/` already returns.

### 5. Definitive empty states

- **R5.1** Zero results renders an explicit "0 results" state, in both the default and `--json`
  modes — never bare/ambiguous empty output, and visibly distinct from an error state.

### 6. Structured errors, exit codes, no prompts

- **R6.1** Every `mcp-server/` `error_code` maps to its own distinct, fixed exit code — enumerated
  here so two implementations can't diverge, and so this table is itself the pass/fail contract a
  test asserts against:

  | Exit code | Meaning |
  |---|---|
  | `0` | Success |
  | `1` | `NOT_FOUND` |
  | `2` | `AMBIGUOUS_REFERENCE` |
  | `3` | `INVALID_ARGUMENT` |
  | `10` | Transport/network failure (`mcp-server/` unreachable or timed out — see NFR "Reliability" below) |
  | `11` | Auth failure (missing/invalid/expired credential) |
  | `64` | Usage error — unrecognized flag/subcommand, or a missing required argument (`64` matches the long-standing `sysexits.h` `EX_USAGE` convention many CLIs already follow, rather than an arbitrary pick) |

  **Capture proposal commands (amended 2026-12-29, `spec-shared-memory.md` "Capture proposals"):** `propose` and `proposals list|show|edit|reject|accept <id>` work on a local 0600 queue (`$XDG_STATE_HOME/knowhow-axi/proposals.json`); only `accept <id>` calls the network, and only after a person at a TTY types the id (refused from agents/pipes, no bypass flag), through the `remember` path with key `capture/<slug>-<id>`. No bulk accept; exit 3 when a candidate is dropped as secret-shaped or injection-like.

  **Note commands (amended 2026-12-23, `spec-agent-notes.md` D10):** `remember`, `forget` and `notes`
  map the `agent-notes/` listener's HTTP statuses and `error_code`s to exit codes by the mapping table in
  that spec; their structured error object (`{error_code, message, field?, retryable, retry_after_s?,
  suggested_next}`) is written to **stdout**, with a one-line stderr message as well, so an agent that reads
  only stdout still sees the failure. Empty stdin or an empty `--body` is exit `3` (field `body`); a missing
  `--body*` flag is exit `64`.

  Every non-zero exit is paired with a structured stderr message (the `error_code`, or `transport`/
  `auth`/`usage` for the codes above 3) — never a raw stack trace for a well-formed error.
- **R6.2** Codes `10`–`12` (transport/auth) are clearly distinguishable from codes `1`–`3`
  (tool-level errors, R6.1) by both their numeric range and their distinct stderr message shape —
  a caller scripting against this CLI can branch on "was it my request, or was the service
  unavailable" without parsing message text.
- **R6.3** No interactive prompts anywhere — a missing required argument or credential fails
  immediately (exit `64` for a missing argument, `11` for a missing/invalid credential) with a
  clear stderr message, never a "Would you like to...?" prompt.
- **R6.4** An unrecognized flag or subcommand fails loud — exit `64`, clear message — never
  silently ignored.
- **R6.5** Every operation is naturally idempotent (read-only, no mutations exist to make unsafe
  to retry) — trivially satisfied by R0.5, stated explicitly since AXI principle 6 names it as its
  own checkable behavior. *(Amended 2026-12-23: for `remember`/`forget` it holds because the server's
  `PUT /v1/notes/{key}` and `DELETE` are idempotent by key; a repeat exits 0.)*

### 7. Ambient session context

- **R7.1** A `knowhow-axi setup` command prints (or, with `--write`, appends) a ready-to-paste
  `CLAUDE.md`/`AGENTS.md` snippet instructing an agent to prefer `knowhow-axi` over raw MCP tool
  calls for knowledge-base lookups — mirrors the AXI README's own documented pattern ("Add to your
  `CLAUDE.md`... Use `gh-axi` for GitHub").
- **R7.2** *(amended 2026-12-25, built)* The lower-overhead secondary path is now `knowhow-axi
  install claude-code` (plus `uninstall`, `status`): registers the MCP server with `claude mcp add
  --scope user` (header `Authorization: Bearer ${KNOWHOW_API_KEY}`, so the key is never stored or
  put on a command line), installs the skill (`--skills-url`/`KNOWHOW_SKILLS_URL` base URL of the
  server's skills listener, or `--skill-file`) into `~/.claude/skills/knowhow`, and merges a
  `SessionStart` hook into `~/.claude/settings.json`. Idempotent; each edited file is first copied to
  `<file>.knowhow-backup` (once); other hooks and keys are preserved; `uninstall` removes only the
  `knowhow` MCP entry, knowhow's own `SKILL.md` and the exact hook command; invalid `settings.json`
  is refused untouched; a missing `claude` binary or skill source skips that step with a message.
  Only `claude-code` is supported.
- **R7.3** *(2026-12-25, built)* `knowhow-axi hook session-start` reads the hook JSON on stdin,
  derives `org/repo` from `git remote get-url origin` of `cwd`, runs a `note:<org/repo>`-scoped
  `knowhow_search` and prints a compact (at most 5 hits, one line each), untrusted-fenced block of
  repo-scoped hits (`scope_match` present and not `other`; `injection_suspected` hits dropped).
  Fail-open: always exits 0, never writes stderr, prints nothing on any error, a 3 s deadline, missing
  config, unreachable server, no repo or no hits; usage errors also exit 0. It retains nothing:
  transcripts are never auto-retained, notes stay deliberate (`remember`).
- **R7.4** *(2026-12-25, built)* Prompt recall and save guidance for Claude Code. `install claude-code` also
  merges a `UserPromptSubmit` hook (`knowhow-axi hook user-prompt`). It searches once per session
  (state: a counters-only file in the OS temp dir keyed by a hash of `session_id`, pruned after 24 h) with the
  prompt text as the query, skipped for slash commands, prompts under 20 chars, and any prompt the
  `@knowhow/secret-shapes` tripwire matches (sent text is capped at the 500-char query limit), scoped to
  `note:<org/repo>` when inferable; output is the session-start block shape, at most 2400 characters.
  When `KNOWHOW_NOTES_URL` and `KNOWHOW_NOTES_KEY` are set, every block ends with the constant `SAVE_GUIDANCE`
  (`src/domain/save-guidance.ts`), which states the current visibility truthfully: notes are tenant-visible
  (`spec-shared-memory.md` is proposed, private/org is not built); change it there when that ships. No
  transcript upload. `install claude-code --save-nudge` (opt-in) adds a `Stop` hook (`hook stop`): once per
  session, only with notes configured and at least 3 prompts seen, it prints `{"decision":"block","reason":...}`;
  it prints nothing when `stop_hook_active` is true. `uninstall` removes all three hook entries; `status`
  reports `hook`, `prompt-hook`, `save-nudge`. Verified against the Claude Code hooks docs (UserPromptSubmit
  stdin `prompt`/`session_id`, plain stdout as context; Stop stdin `stop_hook_active`, `decision`/`reason`).
  Not verified in a live session. `install claude-code|codex --capture` (opt-in) adds a second Stop hook,
  `hook capture-stop` (2026-12-29): same guards and the same once-per-session flag, `KNOWHOW_CAPTURE=0` disables, message points at
  `propose` only; `status` reports `capture`; `hook session-start` appends a counts-only "N capture proposals waiting" line.
  A real Claude Code 2.1.352 Stop payload was captured; the hook reads only `session_id` and `stop_hook_active`.
- **R7.5** *(2026-12-25, built)* Other agents, behind the `AgentTarget` port (`app/agents/managed-files.ts`
  composes pieces onto each target). Codex: `~/.codex/hooks.json` (or `$CODEX_HOME`) gets the same
  SessionStart and UserPromptSubmit commands (stdin `session_id`/`cwd`/`prompt`, plain stdout becomes developer
  context, per Codex docs) and a managed block in `AGENTS.md`. Cursor: `~/.cursor/hooks.json`
  `{version:1, hooks:{sessionStart:[{command,timeout}]}}` running `hook cursor-session-start` (stdin
  `workspace_roots[0]` as cwd, stdout `{"additional_context"}`); `beforeSubmitPrompt` cannot add context, so no
  prompt recall. opencode: managed block in `~/.config/opencode/AGENTS.md` plus a generated plugin
  `~/.config/opencode/plugins/knowhow-axi.js` (`domain/opencode-plugin.ts`, marker on line 1; a same-named file
  without the marker is refused and never removed). opencode v2 plugin contract, verified on v2.5.1: a local
  `.js` file in `plugins/` loads, default export `{ id, setup(ctx) }`; `ctx.session.hook("prompt", fn)` receives
  `{sessionID, prompt:{text}}` and is awaited before the model request; `ctx.session.hook("context", fn)` receives
  the request and `event.system.push({type:"text",text})` reaches the provider request without being stored in
  history; `ctx.location.directory` is the project dir. The plugin spawns `knowhow-axi hook user-prompt` with
  Claude's stdin JSON (`session_id`, `cwd`, `prompt`; no new adapter needed), 4 s kill timeout, 3000-char cap,
  swallows every error, one recall per session; the CLI keeps its secret scan, once-per-session state and fencing. Managed blocks (`domain/managed-block.ts`) are delimited by `<!-- knowhow-axi:begin`/
  `end -->`, carry `AGENT_INSTRUCTIONS` (which embeds `SAVE_GUIDANCE`), and `setup --write` uses them for
  `AGENTS.md` and `*.mdc` files (a new `.mdc` gets `alwaysApply: true`). Uninstall removes only our entries/block.

  Per-agent support (no live agent session was run for any row; VERIFIED means checked against the installed
  binary or the vendor's own docs, not observed working):

  | Agent | Built | Basis | Not supported |
  |---|---|---|---|
  | Claude Code | SessionStart, UserPromptSubmit, opt-in Stop hooks; skill | VERIFIED against the hooks docs (stdin fields, plain stdout as context, `stop_hook_active`, `decision`/`reason`) and `claude` 2.1.352 flags; injection itself unobserved | transcript retention |
  | Codex | SessionStart, UserPromptSubmit hooks; `AGENTS.md` block | doc-only (learn.chatgpt.com hooks and AGENTS.md pages, codex-cli 0.180.0 installed; hooks need one-time `/hooks` trust) | Stop nudge (contract not examined) |
  | Cursor | `sessionStart` hook | doc-only (docs mirror plus installed app bundle, which agree on paths and the `sessionStart` response fields) | first-prompt recall (`beforeSubmitPrompt` cannot add context), Stop nudge (auto-submits, loop risk), user-level rules (UI only) |
  | opencode | `AGENTS.md` block, plugin file (first-prompt recall) | plugin: run on the real opencode 2.5.1 binary against a local stub provider (isolated XDG dirs); MCP/rules: doc-only | Stop nudge, transcript retention; JSONC config refused; opencode 1.x plugin API not supported |

  No path claims note privacy: every note is tenant-visible today.

### 9. Contextual next-step suggestions

- **R9.1** After a `search` result set, print a suggested next command — e.g. `Run 'knowhow-axi
  fetch <ref>' for full content` when a result was truncated, `Run 'knowhow-axi related <ref>' to
  see connections` when `related_entities` is present — the same structured-hint semantics
  `spec-axi.md`'s R5.1–R5.3 defined server-side, computed client-side from
  `content_truncated`/`related_entities` per G2, rendered as CLI-appropriate text rather than a
  JSON array.
- **R9.2** Suggestions are omitted entirely (not an empty list/line) on a single-object `fetch`
  result, mirroring `spec-axi.md`'s R5.4 — already self-contained.

### 10. Consistent help

- **R10.1** `knowhow-axi --help` and `knowhow-axi <subcommand> --help` each print at least 2
  concrete example invocations plus the ref-prefix disambiguation rule (`doc:`/`chunk:`/`prop:`/
  `entity:`), matching `spec-axi.md`'s R6.1 language, adapted to shell syntax.
- **R10.2** Every documented flag (`--full`, `--full-context`, `--json`, `--mcp-url`) is listed in
  that same per-subcommand help text — no separate docs site required to discover them.

## Non-Functional Requirements

**Performance:** Startup/invocation overhead target: comparable to a native CLI tool (sub-200ms
cold start for the bundled binary) — the concrete reason G3 requires a bundled single-file
executable rather than a plain Node script invoked via a shebang. *(Measured, Phase 5 spike: 45–92ms
across ~25 invocations of the SEA-bundled binary's `--help`, on official-nodejs.org Node with SEA
compiled in, two independent measurement passes — comfortably under target, no optimization such
as `useSnapshot` needed.)* No new latency budget on `mcp-server/`'s own request path; the CLI is
purely a new caller of an already-existing surface.

**Security:**
- Credential handling: `KNOWHOW_API_KEY` (or an OAuth client credential) is read from an env var
  or config file, never logged, never included in `--verbose`/`--debug` output, and sent only to
  the configured `mcp-server/` URL's `Authorization` header *(amended 2026-12-23: the note commands use
  a separate `KNOWHOW_NOTES_KEY`, an `agent_note_key` credential, sent only to the `KNOWHOW_NOTES_URL`
  `Authorization` header; the two keys and URLs are never mixed, and `KNOWHOW_NOTES_KEY` is never read
  from `KNOWHOW_API_KEY`; the loopback-only plaintext rule below applies to both URLs)* — reuses `identity/`'s existing
  bearer-token contract exactly; no new credential format is invented.
- Transport: refuses to send a credential over a plaintext `http://` `mcp-server/` URL unless an
  explicit `--allow-http` escape hatch is passed (fail-safe default, consistent with R6.4's
  fail-loud posture). *(Open item: whether this escape hatch is ever actually needed depends on
  `docs/ops/hosting.md`'s dogfood transport already being TLS-terminated by Tailscale itself — see
  Open items.)*
- No new auth/authz surface: the CLI never bypasses `identity/`'s existing
  request-edge gate at `mcp-server/` — every response is exactly what an equivalent authenticated
  MCP call would already return to any other caller.

**Reliability:** Every `mcp-server/` HTTP call is bounded by a request timeout — default 15000ms
(a named, exported, overridable constant, mirroring `search/app`'s own
`ANSWER_SYNTHESIS_TIMEOUT_MS`/`HYDE_TIMEOUT_MS` convention — the same "constant with an optional
override" shape, not a magic number inline), configurable via `--timeout-ms` or
`KNOWHOW_AXI_TIMEOUT_MS`. *(Assumption pending validation: 15s gives headroom above the server's
own 8s answer-synthesis-class budgets for a slower query, but hasn't been measured against a real
deployment.)* A timeout or any other network failure exits `10` with a clear stderr message (R6.1)
— never a silent hang or a raw stack trace. No retry-on-timeout for v1 — a single failed attempt
surfaces immediately rather than silently retrying a possibly-non-idempotent-feeling wait; this is
consistent with R6.5's idempotency (retrying is always *safe*) without this PRD mandating the CLI
itself retry automatically. The CLI has no dependency on the indexing/search pipeline's health
beyond whatever `mcp-server/` itself already reports; a `mcp-server/`-side degradation surfaces as
the same transport-error class (exit `10`) the CLI already handles, nothing new to build for it.

**Scale:** N/A — a single-user client process with no shared state and no scale concerns of its
own, beyond whatever `mcp-server/`'s existing request-edge already handles per
`spec-tenancy.md`.

**Privacy / Compliance:** No new category of data — every field the CLI displays is already
returned by an authenticated `mcp-server/` call today. The CLI persists nothing itself for v1 (no
local query-history cache or on-disk result store) — deliberately, to avoid a new at-rest
data-handling question this PRD hasn't resolved; a local history cache is a plausible future
principle-4-adjacent enhancement, explicitly not built now.

**Observability:** No dedicated telemetry pipeline — this is a client process running on
infrastructure knowhow doesn't operate, so there is nothing for knowhow to collect. A
`--verbose`/`--debug` flag surfaces the raw MCP request/response for local troubleshooting only,
never phoned home anywhere. `spec-axi.md`'s own Observability NFR (OTel counters for
`response_format`/`full_context` usage, server-side) already covers measuring how this CLI's
traffic behaves once it exists — `knowhow-axi` is just one more caller of that same counter,
nothing new to instrument here.

**Rollout & Release Safety:**
- New package, new artifact, zero existing callers — nothing to migrate, no kill switch needed.
  The same "purely additive" framing `plan-axi-mcp-adaptation.md`'s Phase 1 used for a single
  field applies here one level up: this whole PRD is additive to the system, not a change to any
  existing module's behavior.
- Versioned independently from `mcp-server/`'s own wire contract, but tracks it explicitly: a
  breaking `mcp-server/` change ships as a new tool name per `spec-mcp-server.md`'s "Versioning &
  compatibility" rule (e.g. `knowhow_search_v2`), and `knowhow-axi`'s own release notes must state
  which `mcp-server/` tool version(s) a given release targets.
- Requires a new ADR, matching the precedent every other non-module `packages/*` carve-out set
  (`docs/adr/0002`/`0003`/`0005` for `packages/marketing`/`ui`/`admin`, `docs/adr/0006` for
  `infra/`) — this PRD names the requirement; writing the ADR itself is a delivery-plan-stage step.

## UX & Design

**N/A** — there is no web/visual UI surface (a terminal CLI; no `packages/ui` component reuse
applies), mirroring `spec-axi.md`'s own "no human-facing UI surface" framing for its sibling MCP
PRD. Every genuine UX concern a CLI actually has — flows, empty/error states, help text, no-prompt
behavior — is captured as testable Requirements above (R5/R6/R9/R10) rather than a separate design
section, since the AXI principles themselves **are** the UX spec for this surface.

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owner of the new `knowhow-axi` package (once assigned) and, since it
  depends on `mcp-server/`'s wire contract as an external consumer, whoever owns
  `spec-mcp-server.md` — reviewed against `docs/rules/architecture.md` before implementation, the
  same pattern `spec-connector-health.md` set.
- **Design sign-off:** not applicable — no design surface (see UX & Design).
- **QA sign-off:** no dedicated QA role exists on this project; `docs/rules/rule-testing.md`'s
  pyramid plus this PRD's Testing / Key Scenarios section is the checkable substitute, gated by CI.
- **Legal sign-off:** not applicable to this PRD's data scope (no new user-data category), but
  flagged: a **public** package/binary release is a new kind of artifact this repo hasn't shipped
  before (every other deployable is server-side and never leaves knowhow's own infrastructure) —
  worth a quick sanity check (OSS license file, any EULA-adjacent terms) before first publish.
- **Acceptance criterion, feature-level:** an agent holding a valid knowhow API key, pointed at a
  running `mcp-server/` instance via `KNOWHOW_MCP_URL`, can run `knowhow-axi search`/`fetch`/
  `related` and get TOON-encoded, minimally-schemad, truncation-aware, next-step-annotated output
  with definitive empty states and structured non-zero exit codes on every error path — all
  without Node.js installed on the target machine, and without a single interactive prompt
  anywhere — the end-to-end proof this PRD's scope was built toward.

## Phases / Units

Logical build units for a future delivery plan to sequence — dependency and risk only, not
implementation steps.

1. **Core MCP-client transport + three subcommands** (R0, plus R6.2/R6.3/R6.4's transport-layer
   exit codes `10`/`11`/`12`/`64` — these are inherent to "make the network call and handle
   failure," not deferred to Unit 3, which instead owns mapping `mcp-server/`'s own structured
   tool-error responses to codes `1`–`3`) — foundation. **Risk: low** (a client of an
   already-frozen, already-tested contract).
   - **Unit acceptance criterion:** given a running `mcp-server/` instance and a valid credential,
     `knowhow-axi search <query>`/`fetch <ref>`/`related <entity_ref>` each successfully call the
     matching MCP tool and print its raw JSON response; a missing/invalid credential exits `11`, an
     unreachable/timed-out `mcp-server/` exits `10`, and an unrecognized flag exits `64` — never a
     mutation, never a prompt. (Codes `1`–`3`, mapping `mcp-server/`'s own tool-error responses, are
     Unit 3's acceptance criterion below, not this unit's.)
2. **CLI-owned AXI rendering layer** (R1/R2/R3/R5/R9 — TOON encoding, field-narrowing, truncation,
   empty states, next-step suggestions) — depends on Unit 1. **Risk: low-medium** (TOON library
   integration is new to this codebase's client side, though the library itself is already vetted
   server-side by `plan-axi-mcp-adaptation.md`'s Phase 3 spike).
   - **Unit acceptance criterion:** for a mixed fixture (some results truncated, some not, some
     with `related_entities`, `fact_context` returned in both the compact and full shape from
     `mcp-server/`), default output is TOON-encoded, field-narrowed per R2.1, truncated per R3.1
     with a `--full` escape hatch, shows a definitive "0 results" state on an empty result set, and
     carries correct next-step suggestions per R9.1 — identically regardless of the backing
     `mcp-server/` instance's own flag state (G2), and every TOON-encoded output round-trips
     losslessly back to the same logical data the equivalent `--json` call returned (R1
     fidelity — see Testing).
3. **Tool-level structured errors (codes `1`–`3`) + help text** (R6.1's `mcp-server/`
   `error_code` → exit-code mapping, plus R10) — depends on Unit 1 for the transport plumbing;
   independent of Unit 2. **Risk: low.**
   - **Unit acceptance criterion:** a fixture `mcp-server/` returning `NOT_FOUND`/
     `AMBIGUOUS_REFERENCE`/`INVALID_ARGUMENT` drives the CLI to exit `1`/`2`/`3` respectively, each
     asserted by a dedicated test, with a structured stderr message distinct from Unit 1's
     transport-failure messages (R6.2); `knowhow-axi --help` and every subcommand's `--help` each
     contain >= 2 example invocations plus the ref-prefix rule (R10.1).
4. **Ambient session setup command** (R7) — depends on Unit 1 only, independent of Units 2/3.
   **Risk: low**, Could-tier — first to cut under time pressure (see Scope).
   - **Unit acceptance criterion:** `knowhow-axi setup` prints a valid, ready-to-paste
     `CLAUDE.md`/`AGENTS.md` snippet to stdout; `knowhow-axi setup --write` appends that same
     snippet to the target file idempotently (running it twice does not duplicate the snippet).
5. **Single-file binary bundling + public publish pipeline** (G3) — depends on Units 1–3 producing
   a real CLI to bundle. **Risk: medium** — the bundling mechanism (Node `--experimental-sea` vs.
   `bun build --compile` vs. an alternative) is unvetted in this repo and needs its own
   delivery-plan-stage spike, the same treatment `plan-axi-mcp-adaptation.md`'s Phase 3 gave its
   own new-dependency pick before committing to it.
   - **Unit acceptance criterion:** the bundled binary, run on a machine/container with no
     Node.js on `PATH`, completes a real `search` round-trip against a running `mcp-server/`
     instance and exits with the correct R6.1 code on a deliberate auth failure — the E2E scenario
     in Testing below, passing for real, is what closes this unit (G3's own acceptance criterion,
     one level up).

**Assumption vs. decision:** Units 1–4's requirements are decided (this interview resolved every
open architectural call they depend on). Unit 5's exact bundling mechanism is an assumption
pending a packaging spike (see Open items) — a **decided constraint** (TypeScript, bundled to a
single executable, not a Rust/Go rewrite — see Decision log), but an **undecided mechanism** for
satisfying it.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, one E2E (the concrete
proof of G3).

**Unit (majority):**
- Given a result whose content exceeds the truncation threshold, when rendered, then the default
  view shows a truncated preview plus a suggested `fetch` hint; `--full` shows the untruncated
  content. *(Units 2)*
- Given zero results, when rendered, then an explicit "0 results" state is shown, distinguishable
  from an error. *(Unit 2)*
- Given an `mcp-server/` `NOT_FOUND`/`AMBIGUOUS_REFERENCE`/`INVALID_ARGUMENT` error code, when
  returned, then the CLI exits with that error's mapped, distinct non-zero code and a structured
  stderr message. *(Unit 3)*
- Given a missing required credential, when any subcommand runs, then it fails immediately with a
  clear stderr message and exit `11` — never a prompt. *(Unit 1)*
- Given an unrecognized flag, when any subcommand runs, then it fails loud with exit `64`, never
  silently ignored. *(Unit 1)*
- Given a result whose `fact_context` came back in *either* the compact or the full shape from
  `mcp-server/` (server flag state varies), when rendered, then default output is narrowed to the
  same 4 fields either way — the concrete proof of G2. *(Unit 2)*
- Given `--json`, when any subcommand runs, then output is valid JSON, not TOON. *(Unit 2)*
- Given a result with `related_entities`, when rendered, then a `related` next-step suggestion is
  shown; given a `fetch` (single-object) result, then no suggestions are shown at all, not an
  empty list. *(Unit 2)*
- Given a representative fixture covering every field shape `spec-mcp-server.md` defines (arrays,
  nested objects, nullable fields, ISO date-time strings) plus adversarial content containing
  TOON's own delimiter/quote/newline characters, when TOON-encoded, then decoding it back produces
  a structurally-equal object to the source data, with no extra or missing keys — the concrete
  proof of R1.4 and the specific risk Unit 2 is flagged for (TOON integration being new to this
  codebase's client side). *(Unit 2)*

**Integration (few):**
- One real transport-level test: a real `knowhow-axi` invocation (as a child process) against a
  real running `mcp-http-server` instance (`packages/mcp-server`'s own `createMcpServer`, with
  faked ports — the same boundary `mcp-http-server.integration.test.ts` already draws) — proving
  the CLI's own MCP client wiring, not re-testing `mcp-server/`'s business logic. *(Unit 1)*

**E2E (fewest):**
- One: the actual bundled single-file binary, invoked as a subprocess on a machine/container with
  no Node.js on `PATH`, against a real `mcp-server/` instance, asserting a successful `search`
  round-trip and a correct distinct exit code on a deliberate auth failure — the concrete proof of
  G3. *(Unit 5)*

## Required amendments to other specs

- **`docs/specs/spec-modules.md`:** no dependency-graph change (`knowhow-axi` has no in-process
  edge into any module — it relates to `mcp-server/` the same way any other external MCP host
  does, over the network), but its module-list preface, or a note alongside how ADRs
  0002/0003/0005 are referenced, should mention this package's existence for discoverability once
  built.
- **A new ADR** (numbered after `0006`) recording `knowhow-axi`'s non-module presentation/client-
  package carve-out — required per this repo's established convention (see Rollout & Release
  Safety above); not written by this PRD.
- **`packages/mcp-server/src/app/resources.ts`:** `knowhow://documents`/`knowhow://stats` need
  wiring to the now-existing `Inventory` port before AXI principle 8 (content-first) could ever be
  built on top of them — flagged as a prerequisite for a *future* PRD amendment, explicitly not
  this PRD's own scope (see Non-goals).
- **the former roadmap (removed 2026-10-17):** once this PRD is accepted, its "Separate `knowhow-axi` CLI" row should
  update from a Non-goal-sourced backlog entry to a link to this spec, matching how every other
  roadmap row graduates once specced.

## Agent notes commands (amended 2026-12-23, `spec-agent-notes.md`)

Normative detail is in `spec-agent-notes.md` ("CLI"); this section records only the contract this PRD's
requirements are amended to carry.

- **`remember <key> --title T --body B|--body-file F|-`** with optional `--repo R`, `--tag T` (repeatable),
  `--path P` (repeatable), `--commit SHA|--no-commit`, `--disputes REF` (repeatable) and `--no-similar`;
  writes a note through `PUT /v1/notes/{key}`. It fills `commit` from the checkout and prints a `similar`
  list from a CLI-side search (best-effort; a failed check never fails the write).
- **`forget <key>`** deletes the caller's own note (`DELETE /v1/notes/{key}`, exit 0 also when absent).
- **`notes [<key>] [--team] [--limit N]`** is read-only: a count aggregate, a definitive empty state,
  `has_more` and suggested next commands.
- **`search --repo R`** maps to the wire `query_context.scopes = ["note:<slug>"]` (see
  `spec-search.md`'s `note:` scope kind); without it every note ranks as `noteOther`.
- **Config:** `KNOWHOW_NOTES_URL` (or `--notes-url`) and `KNOWHOW_NOTES_KEY`, never `KNOWHOW_API_KEY`.
- **AXI behaviour:** no prompts, strict `parseArgs` (unknown flag exits 64), at least two examples per
  subcommand in help, TOON output with `--json`, bounded output with no body echo, lazy-imported to keep
  the cold start; a new fetch adapter reuses the no-redirect fetch and typed errors, and `domain/` must not
  import it. Other members' note text in output is fenced as data. The `setup-snippet` tells the agent when
  to call `remember`, to pass `--path` and `--repo`, and to check a note's anchors before relying on it.

## Open items for validation

- **Single-file binary bundling mechanism** (Node `--experimental-sea` vs. `bun build --compile`
  vs. an alternative) — unvetted in this repo, needs a delivery-plan-stage spike (see Phases/Units
  5).
- **Whether `content-preview` truncation logic (R3.1) should be extracted into a new shared leaf
  package** consumed by both `mcp-server/` and `knowhow-axi` (both need an identical
  `truncateContent(content, maxChars)` primitive), proactively, versus accepted as two small,
  independently-maintained copies and revisited only if they actually drift. This repo's own
  `crypto/`/`net-guards/`/`lazy-load/`/`framing/` precedent all extracted *reactively*, after a
  real drift was caught — accepting the duplication for v1 (with a code comment cross-referencing
  the sibling copy) is defensible on that precedent, but the delivery-plan author should make this
  call explicitly rather than by silent default.
- **Exact public package/binary name** — `knowhow-axi` assumed throughout this PRD, matching the
  AXI catalog's own `<domain>-axi` naming convention (unscoped, not `@knowhow/axi`, matching every
  catalog entry). Low-risk bikeshed, easy to change before first publish.
- **Plaintext-HTTP allowance for local/dogfood `mcp-server/` targets** (Security NFR) — needs
  confirming against `docs/ops/hosting.md`'s actual dogfood transport (Tailscale `tailscale
  serve`, likely already TLS-terminated at the tailnet layer, in which case the CLI's own
  plaintext-refusal default may never actually need the `--allow-http` escape hatch at all) before
  deciding whether that flag ships in v1.
- **R4's `has_more` passthrough has a real upstream dependency**: `plan-axi-mcp-adaptation.md`
  Phase 1 landing `has_more` on `knowhow_search`'s wire output first. If that plan is delayed or
  its shape changes, this PRD's Unit 2 scope for R4 shrinks accordingly — not a blocker to
  starting Units 1/3/4, just a sequencing note for whoever writes the delivery plan.

## Decision log

- **2026-08-17:** Initial draft. Interview established: the CLI wraps the existing `mcp-server/`
  MCP endpoint as a client (not a new bespoke API) — the same pattern `chrome-devtools-axi`
  already uses over `chrome-devtools-mcp`; lives inside this monorepo as a new non-module
  presentation-style package (not a separate repo), since the implementation stays TypeScript;
  implemented in TypeScript, bundled to a single-file executable (Node `--experimental-sea` or
  equivalent) rather than a Rust/Go rewrite, after weighing `docs/adr/0001`'s own
  TypeScript-over-Go reasoning (this is I/O-bound glue, the exact case that ADR already argues
  against a systems language for) against the unconfirmed availability of a maintained Rust TOON
  encoder; the CLI owns its own AXI-principle rendering entirely client-side rather than depending
  on `mcp-server/`'s own `response_format`/`full_context` flags, decoupling it from that server's
  operator-config state (G2); end user is the calling agent, authenticating non-interactively via
  an existing knowhow API key or OAuth client credential, never an interactive login flow; success
  is framed qualitatively (principle conformance) rather than a formal benchmark harness for v1;
  the published package/binary will be public even though this repo's own source stays private,
  matching every AXI catalog entry's own public-package convention; content-first default view
  (principle 8) is explicitly out of scope for v1, blocked on `mcp-server/`'s
  `knowhow://documents`/`knowhow://stats` resources still being hard-stubbed despite their backing
  `Inventory` port already existing.
- **2026-12-23 (`spec-agent-notes.md`, plan Phase 0):** R0.5, the "no mutation" non-goal, R6.1, R6.5 and the
  Security NFR amended for the `remember`/`forget`/`notes` commands and `search --repo`; new
  `KNOWHOW_NOTES_URL`/`KNOWHOW_NOTES_KEY` config. Read commands unchanged. `docs/adr/0007-*` carries the
  matching "MCP client only" amendment.
- **2026-12-25 (distribution, supersedes the "npm is the one channel" scoping):** G3's binary is now
  built natively for linux x64/arm64 and macOS x64/arm64 (`scripts/build-binary.ts`,
  `publish-knowhow-axi.yml`'s `build` matrix; macOS builds are ad-hoc re-signed after injection). The
  workflow attaches the binaries and a merged `SHA256SUMS` to a draft GitHub Release. `apps/server`'s
  skills listener serves `/install.sh` (POSIX sh): it detects OS/arch, downloads the matching asset
  from `KNOWHOW_AXI_BASE_URL` (server default: `SKILLS_AXI_BASE_URL`), requires https unless
  `KNOWHOW_AXI_ALLOW_INSECURE=1`, verifies the SHA-256 and installs nothing on a mismatch or a
  missing checksum line. This adds the integrity check and platform guard the earlier scoping found
  missing. The checksum shares an origin with the binary: it catches corruption, not a compromised
  release host (signing is not built). The npm package still ships one binary (linux-x64, built by
  the `gates` job), so its `os`/`cpu` stay `linux`/`x64`. Not yet run: the macOS and arm64 builds, and
  the publish workflow end to end.
- **2026-12-25:** `install`/`uninstall`/`status`/`hook session-start` added (R7.2/R7.3). MCP registration
  uses the supported `claude mcp` CLI rather than editing `~/.claude.json`. No transcript auto-retention
  (secrets risk); agent notes remain a deliberate act. Verified against the installed `claude` 2.1.352
  (`mcp add/get/remove` store the `${KNOWHOW_API_KEY}` reference literally) and the Claude Code hooks
  docs (`hooks.SessionStart[].hooks[]`, `cwd` on stdin, plain stdout added as context). Not verified:
  that Claude Code expands `${VAR}` in a `claude mcp add --header` value at connection time (documented
  for `.mcp.json` only), and the SEA binary with the new commands.
- **2026-12-25:** `install|uninstall|status` accept `cursor`, `codex`, `opencode` and `all` (every agent found
  locally). MCP registration only, behind one `AgentTarget` port (`src/app/agents/`, one file per agent):
  Cursor merges `mcpServers.knowhow` into `~/.cursor/mcp.json` (`${env:KNOWHOW_API_KEY}` header; format from
  the Cursor MCP docs, read through a rebranded mirror), opencode merges `mcp.servers.knowhow` into
  `~/.config/opencode/opencode.json` (`{env:KNOWHOW_API_KEY}`; shape matches what `opencode mcp add --global`
  v2.5.1 wrote), Codex runs `codex mcp add --url --bearer-token-env-var KNOWHOW_API_KEY` (codex-cli 0.180.0).
  No session hook or skill for these agents: their hook stdout/context semantics were not verified. Same
  safety rules as claude-code (idempotent, `.knowhow-backup` once, own entry only, non-JSON config refused).
  Not verified in a live session of any of the three; opencode JSONC configs are refused, not edited.
- **2026-12-25 (reach gap, R7.4/R7.5):** closes the "recall only at session start by repo name" gap.
  Added `hook user-prompt`/`hook stop`/`hook cursor-session-start`, `install claude-code --save-nudge`,
  hooks for Codex and Cursor, managed instruction blocks (Codex, opencode, `setup --write`). Choices: hook
  state is counters only in a per-user temp dir and fails closed (a failed state write skips the search, so
  an unwritable dir cannot cause a search per prompt); every prompt-derived query passes the secret-shape
  tripwire; the save line states tenant-wide visibility and is the single `SAVE_GUIDANCE` constant. Left out:
  transcript retention on Stop, history seeding, Cursor prompt recall. (opencode plugin added later 2026-12-25, see the opencode contract above.) Unverified: all hooks in
  a live session, the SEA binary with the new events, repo-wide lint and the module-graph check for the new
  `@knowhow/secret-shapes` devDependency, and the hand-edited `pnpm-lock.yaml` entry (run `pnpm install`).
- **2026-12-25 (Codex/Cursor gaps):** Codex contract, read from learn.chatgpt.com/docs/hooks and proven on codex-cli
  0.180.0 with a temp `CODEX_HOME` and a local fake Responses server: hooks.json is `{hooks:{Event:[{matcher?,hooks:[{type:"command",command,timeout}]}]}}`
  (as we write it); stdin has `session_id`, `cwd`, `transcript_path`, `prompt` (UserPromptSubmit); Stop stdin adds `turn_id`,
  `last_assistant_message` and `stop_hook_active` (false on the first stop, true on the continuation); Stop stdout must be JSON
  (plain text invalid), `{"decision":"block","reason"}` starts a continuation. So the Claude `hook stop` is reused unchanged
  and `install codex --save-nudge` adds it (off by default, once per session, still gated on `KNOWHOW_NOTES_*`).
  Trust: non-managed hooks are skipped until reviewed in `/hooks` (recorded by hash in config.toml via the app server;
  format undocumented), so install cannot pre-trust and prints/status repeats the `/hooks` instruction;
  `--dangerously-bypass-hook-trust` is per run and not suggested. Install and status warn (never edit) when
  `$CODEX_HOME/AGENTS.override.md` is non-empty. Cursor: docs.cursor.com redirects to docs.grok.com (Grok Build mirror);
  sessionStart input has `session_id` and base `workspace_roots`, output `additional_context`; third-party docs map Claude
  `SessionStart` to `sessionStart`, load `~/.claude/settings.json`, default on, "all matching hooks run" with no dedup. So `install`/`status`
  warn when Claude's SessionStart hook is present, and session-start recall takes a 10 s per-repo claim (`START_DEDUP_MS`,
  best effort). No Cursor Stop nudge (its `followup_message` auto-submits, loop_limit default 5).

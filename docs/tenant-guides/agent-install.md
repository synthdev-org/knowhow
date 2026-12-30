# Agent install: connecting your coding agent to knowhow in one command

This guide is for tenant members. It explains how `knowhow-axi install` connects a coding
agent (Claude Code, Cursor, Codex, opencode) to your knowhow server. Spec:
`docs/specs/spec-knowhow-axi.md` (R7.2, R7.3).

## What you need

- The `knowhow-axi` command-line tool. **No binary is published yet.** Build it from the repo
  (`pnpm --filter knowhow-axi build:binary`) or ask your operator for one. The server can serve
  a checksum-verifying `/install.sh` when your operator sets `SKILLS_AXI_BASE_URL`; this has not
  been run against a real release.
- Your server's MCP URL (it ends in `/mcp`) and a **search key** (`KNOWHOW_API_KEY`) from the
  admin app. This is not the `knk_` notes key from the agent-notes guide.

## Install

1. Put the key in your environment **before you start the agent**:

   ```
   export KNOWHOW_API_KEY=<your search key>
   ```

   The install never writes the key to a file, never puts it on a command line and never prints
   it. Agent configs hold only a reference to `KNOWHOW_API_KEY`. If the variable is not set when
   the agent starts, the agent cannot authenticate.
2. Run one of:

   ```
   knowhow-axi install claude-code --mcp-url https://<host>/mcp --skills-url https://<host>:<skills-port>
   knowhow-axi install cursor|codex|opencode --mcp-url https://<host>/mcp
   knowhow-axi install all --mcp-url https://<host>/mcp
   ```

   `--mcp-url` can be `KNOWHOW_MCP_URL`; `--skills-url` can be `KNOWHOW_SKILLS_URL`. Use
   `--skill-file <path>` to install the skill from a local `SKILL.md` instead. `all` installs into
   every agent it finds on this machine and reports when it finds none.
3. Check with `knowhow-axi status <agent|all>`. Remove with `knowhow-axi uninstall <agent|all>`.

## What each agent gets

| Agent | MCP server entry | Skill | Session hook |
|---|---|---|---|
| `claude-code` | yes (`claude mcp add --scope user`) | yes, `~/.claude/skills/knowhow` | yes, SessionStart and UserPromptSubmit in `~/.claude/settings.json`; Stop with `--save-nudge` or `--capture` |
| `cursor` | yes, `~/.cursor/mcp.json` | no | yes, `sessionStart` in `~/.cursor/hooks.json` (repo recall at session start only) |
| `codex` | yes (`codex mcp add`) | no | yes, SessionStart and UserPromptSubmit in `$CODEX_HOME/hooks.json` (default `~/.codex`); Stop with `--save-nudge` or `--capture`; instruction block in `~/.codex/AGENTS.md` |
| `opencode` | yes, `~/.config/opencode/opencode.json` | no | yes, a plugin `~/.config/opencode/plugins/knowhow-axi.js` (first-prompt recall, opencode 2.x); instruction block in `~/.config/opencode/AGENTS.md` |

A step is skipped, with a printed manual command, if the agent's program or the skill source is
missing. Cursor, Codex and opencode have no skill. opencode's recall is a generated plugin file; restart opencode (or `opencode service restart`) after
installing. It needs `knowhow-axi` on opencode's PATH and does nothing otherwise. Codex skips hooks until you trust them: after installing, start `codex` and run `/hooks` to review and
trust them (install cannot do this; untrusted hooks silently do not run). `install` warns if a Codex
`AGENTS.override.md` exists, because Codex then ignores `AGENTS.md` (it is never edited). Cursor's `beforeSubmitPrompt` cannot add context to the model, so Cursor gets no
first-prompt recall. Cursor can also load Claude Code's `~/.claude/settings.json` hooks ("Third-Party Imports", on by default,
no deduplication). If both are installed, `install` and `status` warn; a 10-second per-repository guard makes
the second recall a no-op (best effort, not atomic). Turning Third-Party Imports off removes the double run.

### Instruction files

`install codex` and `install opencode` add a delimited block (`<!-- knowhow-axi:begin ... -->` to
`<!-- knowhow-axi:end -->`) to their global `AGENTS.md`; the text outside the block is never touched, and
`uninstall` removes only the block (and the file, if the block was all of it). A Codex
`AGENTS.override.md` hides `AGENTS.md`. For a project, write the same block yourself:

    knowhow-axi setup --write AGENTS.md
    knowhow-axi setup --write .cursor/rules/knowhow.mdc   # new file gets alwaysApply: true

The block says when to search, how to read refs, and how to save with `remember`, including that notes are
visible to the whole tenant today. Cursor's user-level rules live in its settings UI, so they are not managed.

## What the install does and does not touch

- It is idempotent: run it again and it says `unchanged`.
- Before the first edit of a file it copies it to `<file>.knowhow-backup`.
- It changes only knowhow's own entries. Other servers, other hooks and other settings are kept.
  `uninstall` removes only those entries.
- A config file that is not plain JSON (for example JSON with comments) is refused and left alone.
- Symlinked config files (dotfile managers) are updated in place.
- Your transcripts are never saved. To share a conclusion, use `knowhow-axi remember`
  (see `agent-notes.md`).

## The Claude Code session hook

At session start the hook runs `knowhow-axi hook session-start`. It reads the working directory,
works out `org/repo` from the git `origin`, and searches your notes about that repository. It
adds at most 5 short lines, fenced and labelled as untrusted, to the agent's context. It always
exits 0 with no error output and gives up after 3 seconds, so a slow or unreachable server never
blocks your session; you simply get no extra context.

## Recall on your first prompt, and the save nudge (Claude Code)

`install claude-code` also adds a UserPromptSubmit hook, `knowhow-axi hook user-prompt`. On the first
real prompt of a session (not a slash command, at least 20 characters) it searches for the prompt text,
scoped to the repository when it can be inferred, and adds the same fenced, untrusted, size-capped block.
It runs at most once per session. The state is a small file under the OS temp directory named by a hash of
the session id; it holds counters only, never text, and files older than a day are deleted. Before any
search the prompt passes the secret-shape check; if it matches, nothing is sent. The query is cut to 500
characters.

When `KNOWHOW_NOTES_KEY` and `KNOWHOW_NOTES_URL` are set, the block ends with one line that says how to
save a learning with `knowhow-axi remember`. It also says what is true today: every note is visible to the
whole tenant. Private or org-only notes are proposed (`docs/specs/spec-shared-memory.md`) but not built.
Nothing is uploaded automatically.

`install claude-code --save-nudge` (off by default) adds a Stop hook, `knowhow-axi hook stop`. In a session
with at least 3 prompts, and only when notes are configured, it asks the agent once to save any durable
learning (`decision: block` with a reason, the documented Claude Code Stop contract). `install codex --save-nudge`
adds the same Stop hook to Codex (same contract, seen on codex-cli 0.180.0). It does nothing
when `stop_hook_active` is true, so it cannot loop. Cursor gets no Stop nudge: its stop hook auto-submits a follow-up message. `uninstall` removes it.

`install claude-code --capture` (also `codex`; off by default) adds a different Stop hook, `knowhow-axi hook capture-stop`, with the same
guards (once per session, 3 prompts, `stop_hook_active`, notes configured, shares the nudge's once-per-session flag so both never fire).
Its message asks the agent to run `knowhow-axi propose` for at most 3 learnings. Accepting stays yours: `knowhow-axi proposals accept <id>` in a terminal.

## What a hook sends, and what it never sends

- Sent to your knowhow server: for session start, a search for notes scoped to the repository name
  (`org/repo`). For Claude Code and Codex first-prompt recall, a search whose query is the prompt text,
  cut to 500 characters, only for prompts of 20 or more characters that are not slash commands.
- Never sent: a prompt that matches a secret pattern (the search is skipped without a message), the
  assistant's replies, transcripts, file contents, or your keys. Nothing is uploaded when a session ends.
- Capture proposals (`knowhow-axi propose`): nothing is sent until you run `knowhow-axi proposals accept <id>` in a terminal (you type the id to confirm; a plain agent or pipe is refused, but this is a safeguard, not a lock: an agent that controls a pseudo-terminal can list proposals and type the id itself, so treat the agent's shell access as the real boundary) for that one
  proposal. Candidates wait in a private file on your machine (`~/.local/state/knowhow-axi/proposals.json`, mode 0600) for up to
  14 days. Text that looks like a secret or like an instruction to an AI agent is dropped before it is written. Only the opt-in
  `knowhow-axi install claude-code --capture` (or `codex --capture`) hook creates proposals: at the end of a session of 3 or more prompts it
  asks the agent, once, to queue up to 3 learnings with `knowhow-axi propose`. The hook never reads the transcript or the agent's reply
  text; the agent writes the candidates itself. At session start, when proposals wait, one line gives the count (never their text).
  Turn it off with `KNOWHOW_CAPTURE=0` or `knowhow-axi uninstall`. An admin can also turn capture off for the whole organisation (Memory costing page, "Allow capture notes"); the server then refuses accepted proposals.
- Kept on your machine: a counters-only state file in a per-user temp directory (no text).
- Every hook gives up after 3 seconds and exits 0 with no error output.
- Private or org-only notes do not exist yet: anything you save with `remember` is visible to the
  whole tenant.

## Uninstall

`knowhow-axi uninstall <agent|all>` removes only knowhow's entries: the MCP entry, the skill, the hook
entries (including the `--save-nudge` Stop hook) and the managed `AGENTS.md` block. Other content stays;
the `.knowhow-backup` copy is kept.

## Not verified

- No live session of any agent has been run against these installs. In particular, whether each
  agent expands the `KNOWHOW_API_KEY` reference in its config at connection time is confirmed only
  for the file formats, not by a live connection. Cursor's format comes from a docs mirror plus the installed app, and no Cursor `sessionStart` hook has been seen injecting context; Codex hooks were run live on codex-cli 0.180.0 (temp `CODEX_HOME`, local fake model server): SessionStart, UserPromptSubmit and Stop fired and the Stop block continued the turn once; only with `--dangerously-bypass-hook-trust`, since trust was not granted. Real trust through `/hooks` and the real `knowhow-axi hook` commands inside Codex were not run. Cursor's `sessionStart` was not run: its hooks page redirects to a Grok Build docs mirror, so the contract is read from a mirror.
- The hooks have not been seen injecting context, or the Stop nudge continuing a turn, in a real Claude Code session. Only the documented contract and stdin fields were used.
- The built binary (single executable) with these commands has not been run; the tests ran from
  source.

## Memory groups (when the operator has them on)

The installed memory tools gain a `group` argument on `knowhow_remember` and `knowhow_share` (`visibility: "group"` plus a group id or name). Reinstalling is not needed: the argument appears in the tool list when the server has groups on.
`knowhow-axi notes` shows a group note's `group_id` and, while you are in the group, its `group_name`.

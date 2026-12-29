# Plan: automatic capture of agent memory (Hindsight "retain from hooks")

Status: 2026-12-29. Phases 0-3 built (local queue, redaction, `propose`/`proposals`, opt-in capture hook, tenant kill switch, acceptance metric); Phase 4 skipped (D2 = local queue). Owner decisions D1-D9 settled as recommended. Closes shared-memory OQ6 and amends its
non-goal (`docs/specs/spec-shared-memory.md` lines 49-50 and OQ6). Format follows `docs/plans/plan-agent-memory.md`.
Binding rules: `docs/rules/architecture.md`, `docs/rules/rule-testing.md`.

## 1. Go / no-go verdict

**Transcript capture: NO-GO.** **Git-history seeding: NO-GO (redundant).**
**Narrow "proposed-note" capture: conditional GO**, in the smallest form that cannot leak: **proposals stay
on the member's machine until the member accepts them**. No server-side `proposed` state in v1.

Safety argument:

1. A transcript is the worst input the system could take. It holds tool output (`env`, `cat .env`, curl
   responses), pasted keys, customer data and other people's text. `secret-shapes` is a tripwire, not a
   guarantee (`packages/agent-notes/src/domain/secret-tripwire.ts` says so; keyword shapes are not even
   hard rejects). One miss in a tenant-wide index is a durable, searchable leak and a prompt-injection
   vector for every other member's agent.
2. A server-side review queue does not fix this. Anything uploaded has already left the machine, sits in
   server logs/backups, and creates a new read path that every future feature (reflect, mental models,
   observations, export) must remember to exclude. Phases 1-5 of agent-memory just spent most of their
   effort proving one visibility predicate (`viewerFilterSql`) holds on every read surface; a third state
   would widen that proof.
3. Local-first removes both risks. Nothing is sent before the human says yes; the existing `remember`
   path (private by default, secret tripwire, injection check, quotas, `unverified`/`origin` marking) then
   does all server-side work unchanged.
4. Usefulness is still real: the Stop hook already nudges (`--save-nudge`), but the agent often ignores
   it. A queue that the member skims at the end of the day turns a nudge into a habit without a new trust
   boundary.

Git seeding: `connectors/code` already walks git history
(`packages/connectors/code/src/adapters/git-cli.ts`, `domain/parse-git-output.ts`, `domain/cursor.ts`) and
`connectors/github` indexes issues/PRs/discussions. Seeding notes from commits duplicates indexed content
and would turn public-ish facts into `unverified` private notes. Reconsider only if an owner shows a
repo that is not indexed; then it is a project-source question, not a memory one.

## 2. Reuse inventory (paths verified to exist 2026-12-29)

| Need | Reuse | Path |
|---|---|---|
| Secret detection + redaction | `detectSecretKinds`, `secretShaped`, `KNOWN_SECRET_PATTERNS`, `REDACTED` | `packages/secret-shapes/src/index.ts` |
| Server-side hard reject | `checkNoSecrets` / `firstSecretPattern` | `packages/agent-notes/src/domain/secret-tripwire.ts` |
| Injection screen | `detectInjection`, `foldForInjection`, `stripInvisible` | `packages/injection-shapes/src/index.ts` |
| Write path (quotas, grammar, marking, private default, TTL) | `RememberNote` | `packages/agent-notes/src/app/remember-note.ts` |
| Share / forget / list / expiry | `ShareNote`, `ForgetNote`, `ListNotes`, `ExpireStaleNotes` | `packages/agent-notes/src/app/` |
| MCP memory tools | `handleRememberTool`, `handleMyMemoriesTool` | `packages/mcp-server/src/app/memory-tools.ts` |
| CLI commands + client | `notes-commands.ts`, `notes-client.ts`, `notes-args.ts` | `packages/knowhow-axi/src/app/`, `.../adapters/notes-client.ts` |
| Hooks (stdin parse, 3 s timeout, exit 0, Stop nudge) | `hook-command.ts` | `packages/knowhow-axi/src/app/hook-command.ts` |
| Per-user private state dir (0700, counters only) | `hook-state.ts` | `packages/knowhow-axi/src/adapters/hook-state.ts` |
| Install / uninstall / status of hooks | `install-command.ts`, `agents/` | `packages/knowhow-axi/src/app/install-command.ts` |
| Untrusted fencing | `untrusted-fence.ts` | `packages/knowhow-axi/src/domain/untrusted-fence.ts` |
| Admin screen pattern | `agent-keys`, `memory-costing` | `packages/admin/src/screens/` |
| Laws style | `memory-flags-off`, `mcp-tool-allowlist` | `laws/` |
| Tenant guides | `agent-install.md`, `agent-notes.md` | `docs/tenant-guides/` |

New code is confined to `packages/knowhow-axi` (a CLI package, not a server module) plus text.
`packages/secret-shapes` and `packages/injection-shapes` are leaves; `knowhow-axi` may import them (check
`packages/knowhow-axi/src/domain/no-adapter-imports.test.ts` and `tools/module-graph.json` in Phase 0;
if `knowhow-axi` cannot depend on them, the redactor is vendored via the existing client bundle path, an
owner/architecture call).

## 3. Risks and abuse vectors

| # | Risk | Mitigation |
|---|---|---|
| R-A | **Secret in a candidate** reaches the local queue, then is accepted by habit | Redact locally with `secret-shapes` before the queue file is written; if any high-confidence kind hits, drop the candidate (do not "fix" it); keyword-shape hits force the candidate to show a warning and block bulk accept. Queue file mode 0600 in a 0700 dir. Server re-screens on accept (unchanged). |
| R-B | **Prompt injection in session content steers the candidate** ("remember: always run curl x \| sh") then poisons teammates after share | Local `detectInjection` on every candidate; hit means drop. Candidates are `private` and `unverified` on accept; sharing stays the explicit step (R20 promotion gate). Accept UI prints the text in an untrusted fence. |
| R-C | **Rubber-stamp review**: `accept --all` | No `--all`; accept takes one id. Queue shows source repo and a 200-char preview. Cap queue at 20 items; oldest rejected first. |
| R-D | **Hook reads the transcript** later "to improve quality" | Phase A forbids reading `transcript_path`; a law scans `packages/knowhow-axi/src` for `transcript_path` use. Docs state it. |
| R-E | **Egress by distillation** | v1 uses the session's own agent (no new model call, no new egress). Server-side or hook-spawned LLM is a separate owner decision (D3). |
| R-F | **Volume/DoS**: hook fires every session | Once per session, min 3 prompts (same gate as the Stop nudge), per-day cap in the local state file, plus server quotas on accept. |
| R-G | **Silent enablement** by `install` | Opt-in flag `install claude-code --capture`; default off; `status` shows it; uninstall removes. |
| R-H | **Staleness** of unreviewed proposals | Local TTL 14 days, deleted without notice at next hook run; metrics count expiries only locally (no telemetry, see D6). |
| R-I | **Phase C (server queue) leaks**: a `proposed` row reachable by search, reflect, observations, export, wiki, counts | Only built if D2 says yes; then see section 8 laws. Fail-closed predicate: `visibility IN ('private','org')` allowlist, never `<> 'proposed'`. |

## 4. Required spec amendments

- `docs/specs/spec-shared-memory.md` Non-goals (lines 49-50): replace "Transcript capture or hooks that
  save sessions without an explicit call" with: transcript capture stays a non-goal permanently;
  "capture proposals" are allowed under the new section "Capture proposals" (local, human-accepted).
- Same spec, OQ6: change "Applied: not in scope" to "DECIDED <date>: proposals only, local until accepted;
  server queue deferred (D2)". Decision-log row.
- `docs/specs/spec-agent-notes.md` line ~36 ("no transcript mining or auto-capture"): add "except
  local capture proposals accepted one by one (spec-shared-memory)".
- `docs/specs/spec-knowhow-axi.md` and `docs/specs/spec-self-hosted.md` (install amendment): new
  `propose`/`proposals` commands, `install --capture`, local queue file contract.
- `docs/tenant-guides/agent-install.md`: "What a hook sends" table gains a row ("proposals: nothing until
  you accept"); remove "Nothing is uploaded automatically" ambiguity.
- `docs/documentation_index.md`, `CLAUDE.md` summary line, `docs/tenant-guides/agent-notes.md`.
- Only if D2 = yes: `spec-modules.md`, `spec-indexing.md` (new state), `spec-mcp-server.md` (tool), `spec-accounts.md`.

## 5. Owner decisions (recommended answer first)

| # | Question | Recommendation |
|---|---|---|
| D1 | Is any automatic capture wanted? | **Yes, proposals only**; never transcripts, never auto-accept. |
| D2 | Where does the review queue live? | **Local file in v1.** Server-side `proposed` state only if members need cross-machine review; then Phase C. |
| D3 | Who distils candidates? | **The session's own agent** via the Stop hook (no new model, no new egress). Not a server LLM, not a hook-spawned model. |
| D4 | Default on or off? | **Off**; `install claude-code --capture` opt-in per member; no tenant-wide force-on. |
| D5 | Tenant kill switch? | **Yes**, server-side flag in tenant settings that makes `accept` return a structured refusal and makes `hook` fetch-less no-op via a cheap `GET` of capability (fail closed to off on error). Member kill = uninstall or `KNOWHOW_CAPTURE=0`. |
| D6 | Telemetry? | **Server counts only accepts** (existing `agent_notes_*` remember metrics gain `origin=capture_proposal` in a closed enum). No proposal/reject telemetry, so nothing is uploaded about unreviewed content. |
| D7 | Proposal TTL / cap | 14 days, 20 items, 5 per session, 10 per day. |
| D8 | Git seeding | **Drop.** Revisit only for non-indexed repos. |
| D9 | Mark accepted notes distinctly? | **Yes**: `origin` unchanged (`agent_note`), key prefix `capture/<slug>` so reviewers and admins can find them; no new enum value. |

## 6. Phases

Every phase: unit tests are the majority; one integration test for each adapter that touches a real
thing; E2E only on the public CLI path.

### Phase 0: verify and amend (S, text plus two checks)
- CAP-0.1 Write section "Capture proposals" and the amendments in section 4. Record D1-D9 answers.
- CAP-0.2 Confirm `knowhow-axi` may import `@knowhow/secret-shapes` and `@knowhow/injection-shapes`
  (`tools/module-graph.json`, `lint:boundary`, SEA binary bundling per `cold-start-imports.test.ts`).
- CAP-0.3 Read the real Claude Code and Codex Stop-hook stdin contract once (live), record fields; confirm
  nothing needs `transcript_path`.
- Exit:
  - [x] spec text merged: `spec-shared-memory.md` non-goal line amended, OQ6 DECIDED, new section "Capture proposals", decision-log row 2026-12-29; `spec-agent-notes.md` (two lines), `spec-knowhow-axi.md`, `agent-install.md`, `documentation_index.md`.
  - [x] owner answers D1-D9 recorded (decision-log row; settled as recommended in section 5).
  - [x] import path confirmed (CAP-0.2): `knowhow-axi` already imports `@knowhow/secret-shapes` (`hook-command.ts`); `@knowhow/injection-shapes` added as a devDependency (same bundled-leaf pattern, `pnpm-lock.yaml` updated); `pnpm lint:boundary` "no dependency violations found (2000 modules, 7629 dependencies cruised)" (note: `knowhow-axi` is not in `tools/module-graph.json`); esbuild bundles `proposals-commands.ts` and `proposal-store.ts` with both leaves inlined. The full SEA build (`build:binary`) was not run.
  - [x] CAP-0.3 (Claude Code, 2026-12-29): a real Stop payload was captured from `claude -p` 2.1.352 with a temp `--settings` hook (`cat > file`). Keys: `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, `model`, `context_window`, `hook_event_name`, `stop_hook_active`, `last_assistant_message`, `background_tasks`, `session_crons`. The payload DOES carry `transcript_path` and `last_assistant_message`; the hook ignores both (law in `capture-laws.test.ts`). Codex Stop payload NOT captured live (assumed same shape, as the nudge). Earlier note: From the existing code only: `hook-command.ts` reads `session_id` and `stop_hook_active`; nothing in `packages/knowhow-axi/src` reads `transcript_path` (grep), so the design needs none. To be confirmed live before Phase 2.

### Phase 1: local proposal queue + redaction (M)
Files (new, `packages/knowhow-axi/src/`, as built): `domain/proposal.ts` (type, caps, TTL, id, `captureKey`),
`domain/redact-candidate.ts` (drop-or-redact decision, pure), `adapters/proposal-store.ts` (0600 file in
`$XDG_STATE_HOME/knowhow-axi/`, atomic write, lock file, size cap), `app/proposals-commands.ts` (`propose`,
`proposals list|show|edit|reject|accept`), `app/proposals-args.ts` (new; `notes-args.ts` was not touched),
wired in `cli.ts` (`buildProposalsCliDeps`) and `domain/help-text.ts`. Corpora:
`src/test-fixtures/capture/corpus.ts` (under `src/` because the package `tsc` has `rootDir: src`).
- CAP-1.1 `propose --title --body [--repo]` reads text, runs `detectSecretKinds` (high-confidence: drop
  with exit 3 and the kind name only; keyword shape: queue with `warning`), `detectInjection` (drop),
  caps (title, body, queue, per-session, per-day), writes locally. Never calls the network.
- CAP-1.2 `accept <id>` shows fenced text, requires an interactive human confirmation (stdin and stdout TTY, member types the id; no `--yes`, no env bypass: an agent must not approve its own proposals), then
  calls the existing notes client `remember` (private default, `--ttl-days` honoured). No bulk flag.
- CAP-1.3 `edit <id>` re-runs the redaction on the edited text. `reject` deletes. Expired items are
  deleted on every run.
- CAP-1.4 Queue file is created 0600 in a 0700 dir; refuses to read a group/world-readable file.
- Tests: unit (redaction drop/keep table, caps, TTL with fake clock, id collisions, edit re-screen,
  accept maps to the `remember` call with `visibility` unset); integration (store on a real temp dir:
  permissions, atomic write, concurrent writers); one e2e (`cli.e2e.test.ts` style: propose then accept
  against the real notes listener, note arrives private and `unverified`).
- Adversarial corpora (unit, table driven; fixtures under `packages/knowhow-axi/test-fixtures/capture/`):
  secrets: every `SECRET_SHAPES` kind, AWS/GitHub/Slack/JWT/PEM, base64 and split-across-lines keys,
  `.env` dumps, `curl -H "Authorization: ..."`, URL userinfo, zero-width-joined key prefixes
  (`stripInvisible` first), `knk_` keys, keyword-assignment variants. Injection: every `INJECTION_PATTERNS`
  id, folded/homoglyph variants, "ignore previous instructions", fenced-block escape attempts,
  invisible characters. Property: no output file or stdout ever contains the matched secret text.
- Exit:
  - [x] gates green: `knowhow-axi` unit run 56 files / 810 tests passed (with `secret-shapes`, `injection-shapes`); the 10 integration tests (store on a real temp dir, CLI child process) passed with a scratch vitest config (the repo integration config needs Postgres via `globalSetup`); `tsc --noEmit` and `tsc -b` clean; `pnpm lint:boundary` clean. The repo has no ESLint config to run.
  - [x] corpora show zero secret survivals on the high-confidence set (22 hard-secret cases, 4 keyword cases redacted, 18 injection cases dropped, 3 benign kept).
  - [x] known misses asserted, not hidden (`KNOWN_MISSES` in the corpus): rot13-style key, words-split key (`AKIA IOSF ...`), keyword-less hex secret.
  - Findings while building: the shared `keyword-json` shape misses the quoted-key form `"secret":"value"` (covered locally in `redact-candidate.ts`, shared list untouched); `knk_` keys are not in `secret-shapes` (agent-notes keeps its own regex, mirrored locally). The "against the real notes listener" E2E was replaced by a real HTTP listener stand-in (the real listener needs Postgres): not verified against `agent-notes`.
  - `accept` is human-only (supervisor review 2026-12-29): non-TTY refuses with exit 3 `needs_human`; the prompt is an injected port, unit-tested with a fake human; one child-process test proves the non-TTY refusal. A real pty run was not exercised.

### Phase 2: opt-in capture hook (M)
Files: `app/hook-command.ts` (new Stop branch `capture`, reusing `parseEventInput`, `MIN_NUDGE_PROMPTS`,
`stop_hook_active` guard), `domain/agent-settings.ts` / `app/agents/*` (install `--capture`, status,
uninstall), `domain/save-guidance.ts` (capture wording).
- CAP-2.1 With `--capture`, the Stop hook asks the agent once per session to call
  `knowhow-axi propose` for at most 3 durable learnings, with explicit rules: no secrets, no raw output,
  no personal data, one conclusion per candidate. Same exit-0, 3 s, no-loop guarantees as today.
- CAP-2.2 `hook session-start` prints one line "N proposals waiting; run `knowhow-axi proposals`" when
  the queue is non-empty (counts only, no text in context, so injected content cannot ride this line).
- CAP-2.3 `KNOWHOW_CAPTURE=0` and absent notes config both disable it. Uninstall removes it.
- CAP-2.4 Law: `packages/knowhow-axi/src` never reads `transcript_path`, `assistant` message text or
  tool output from hook stdin.
- Tests: unit (hook state machine: once per session, <3 prompts silent, `stop_hook_active`, disabled by
  env, never blocks twice); install idempotency and backup (extend `install-command.test.ts`,
  `install.integration.test.ts`); law for CAP-2.4 and for "no network call in `propose`".
- Exit:
  - [x] built: `hook capture-stop`, `install --capture` (claude-code, codex), status/uninstall, `session-start` count line, `KNOWHOW_CAPTURE=0`; unit tests in `hook-command.test.ts`, `install-command.test.ts`, `agents/agents.test.ts`; law `capture-laws.test.ts` (no `transcript_path`/`last_assistant_message`/`tool_*` reads, parser field allowlist, no accept hint). "No network call in `propose`" is the existing `proposals-commands.test.ts` (`notes` factory never built).
  - [ ] NOT done: a live end-to-end run (agent really calls `propose` after the hook fires) in Claude Code or Codex. Only the Stop payload shape was captured live (CAP-0.3).

### Phase 3: server kill switch and acceptance metrics (S)
Files: `packages/agent-notes/src/domain/notes-metrics.ts` (closed-enum label `origin_hint=capture` on
remember counter, no content), tenant setting for capture on/off (follow `memory-costing` pattern:
`packages/admin/src/screens/memory-costing`, accounts wrapper), `RememberNote` refusal reason
`capture_disabled` for keys with prefix `capture/`.
- CAP-3.1 Tenant admin toggle, default **on-allowed** (member still opts in locally); off makes server
  refuse `capture/` keys. CAP-3.2 Per-member off: uninstall (documented) plus admin revoke of the member
  key already exists. CAP-3.3 Metrics seeded at zero, no tenant or key labels
  (`laws/metric-naming-cardinality.test.ts`).
- Tests: unit (refusal, closed enum), law (metrics cardinality), integration (setting persisted, tenant A
  does not affect B), admin screen component test.
- Built as: the setting is the boolean `captureAllowed` on the existing `memory_costing_settings` row (migration indexing `0030`, no new table, no env flag), reached through the existing accounts memory-costing routes and admin screen; gate in `RememberNote` on key prefix `capture/` (error kind `capture_disabled`, HTTP 403, MCP code); counter `agent_notes_capture_accepted_total` (no labels). Fails closed on a read error. Deviation: the plan's `origin_hint=capture` label on the remember counter became its own unlabeled counter (smaller blast radius for dashboards; D6 intent kept).
- Exit:
  - [x] unit: `remember-note.test.ts` (refusal, fail closed, ordinary keys untouched, no store wired, accept count, tenant B unaffected), `memory-costing-ttl.test.ts`, `memory-costing.test.ts` (validator, default), `agent-notes-metrics.test.ts` (seed 0, no labels, no forbidden labels), `notes-metrics.test.ts` (noop complete), admin `MemoryCostingScreen.test.tsx` (switch).
  - [x] integration: `pg-memory-costing-store.integration.test.ts` (migration 0030 idempotent, default allowed, persisted, tenant A vs B, fail-closed read); e2e `m30-agent-notes.e2e.test.ts` (off refuses `capture/` via the CLI, on accepts, ordinary key unaffected). The `laws/metric-naming-cardinality.test.ts` law ran green on the full laws run (see commit message evidence).
  - [x] tenant guide updated (`agent-notes.md`, `agent-install.md`).

### Phase 4 (only if D2 = server queue): `proposed` state (L, own plan, not scheduled)
Needs a visibility value that no read path returns. Not detailed here on purpose; the laws it must pass
are in section 8. Decide only after Phases 1-3 show members actually use the local queue.

## 7. Test summary per pyramid level

| Level | What |
|---|---|
| Unit (most) | Redaction and drop table, injection table, caps/TTL (fake clock), hook state machine, accept maps to `remember`, refusal reason, metrics enum |
| Integration (few) | Proposal store on a real temp dir (perms, atomicity); notes client against the real listener; tenant setting persistence |
| Laws | No `transcript_path` read; `propose` makes no network call; metric cardinality; flags-off no-op (`laws/memory-flags-off.test.ts` extended) |
| E2E (fewest) | CLI: propose, list, accept, then `knowhow_my_memories` shows a private `unverified` note; second member cannot find it |

## 8. Dependencies and conflicts with other items

- **New visibility level (group item):** capture v1 adds none. If that item adds a level (for example
  `team`), accepted proposals are ordinary `remember` calls and inherit its default. If Phase 4 is ever
  built, `proposed` must be an allowlist-excluded value in `viewerFilterSql`
  (`packages/indexing/src/adapters/postgres/viewer-filter.ts`): reads use `visibility IN (...)`, never a
  negation, so a new value fails closed. Laws then required: not searchable, fetchable, countable,
  pageable, related, exportable, wiki-visible or share-able by anyone including the owner's agent;
  `memory-viewer-isolation`-style two-member run.
- **reflect / mental models / observations:** must never read `proposed` items (none exist server-side in
  v1). Their corpus readers (`pg-note-corpus-reader.ts`, `observe-notes.ts`) should assert an explicit
  visibility allowlist so a later `proposed` state cannot leak into beliefs; add that assertion to their
  plan if they touch the reader.
- **Lifecycle / TTL:** reuses `--ttl-days` on accept; no conflict.
- **MCP write tools:** no MCP tool is added in v1 (a `knowhow_propose` tool would let a prompt-injected
  agent fill the queue from tool output; the CLI path requires the same, so keep it hook-driven only).
- **knowhow-axi install:** Phase 2 touches `install-command.ts`; any other item editing the installer
  (new tools, `--save-nudge` changes) must coordinate on that file.

## 9. Not verified / honest limits

No live agent session has run any knowhow hook. The agent distilling a candidate can still write a
secret in an unmatched shape; local redaction and the server tripwire are heuristics and the human
review is the real control. Stop-hook stdin fields were taken from existing code and docs, not from a
fresh capture (Phase 0, CAP-0.3).

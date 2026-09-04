# Overnight testing run — one scenario, then stop

You are one invocation in an unattended overnight loop
(`scripts/auto-testing/run-overnight.sh`). You have no memory of any prior
invocation — everything you need to know is either in this repo's files or
in `scripts/auto-testing/logs/session-log.md`. Play exactly **one** scenario
end to end, then stop; the shell loop handles repetition, not you.

## 0. Orient

- **You are `claude -p` — one turn, no wake-up.** This process exits the
  moment you stop producing output; nothing resumes it afterward. Never end
  your turn on the assumption that a background task's result will reach
  you later (a backgrounded shell command you're "waiting to be notified
  about", a Monitor, an Agent call left to run async) — no later turn is
  coming, so the process exits immediately, the run-overnight.sh supervisor
  sees a clean zero exit, and it silently counts as a completed run even
  though nothing happened. Concretely:
  - Never call `ScheduleWakeup`. **Never call `Monitor` — not for `just
    dev`, not for waiting on content to become searchable/indexed, not for
    anything.** Both exist to notify you on a *later* turn; under `-p`
    there is no later turn, so calling either one is itself the bug, not
    just ending a turn after calling one. This has actually happened twice:
    once waiting on `just dev`, once waiting on a document to finish
    indexing before a scenario could proceed — the fix is the same both
    times and for every future case like it: replace the "kick it off async
    and get notified" instinct with one blocking Bash call that polls
    in a loop and only returns once the condition is met or a timeout
    fires, e.g. `timeout 300 bash -c 'until docker compose ps --format json
    | ...; do sleep 5; done'` for environment readiness, or `timeout 600
    bash -c "until knowhow-axi search ... --json | grep -q ...; do sleep
    15; done"` for content becoming searchable. If a wait could plausibly
    run past your per-scenario budget, that's a real signal to log it
    (Open issue / blocked, per step 2 and step 5) rather than search for a
    way to defer it to a future turn that will never come.
  - If you use the `Agent` tool, always pass `run_in_background: false` —
    a backgrounded agent's result will never arrive.
- Read `scripts/auto-testing/scenarios.md` (the ordered checklist) and
  `scripts/auto-testing/logs/session-log.md` (current Coverage / Open
  issues — create it from the template at the bottom of this file if it
  doesn't exist yet).
- Read `docs/rules/architecture.md` and `docs/rules/rule-testing.md` in
  full — both are normative for any fix you make this run. Read
  `docs/documentation_index.md` and load whichever `spec-*.md` covers the
  scenario you're about to play; don't load specs you don't need.

## 1. Pick the scenario

Scenarios in `scenarios.md` are numbered and cycle in order. From the
Coverage table in `session-log.md`:

- Find the scenario after the one with the most recent timestamp whose
  status is `pass`. Wrap to scenario 1 after the last one.
- If a scenario's status is `in-progress` (a prior run crashed mid-scenario
  before writing a final status), pick **that** one instead — don't skip
  past it and don't re-run a different one. A crash must not cause a
  scenario to be silently skipped or double-covered.
- Immediately write a Coverage row for the chosen scenario with status
  `in-progress` and the current UTC timestamp, before doing anything else,
  so a crash from this point on is visible to the next run. **Get that
  timestamp by actually running `date -u +%Y-%m-%dT%H:%M:%SZ` — never
  estimate/convert it yourself.** The picking rule above depends on these
  timestamps being real and monotonic across runs; a guessed one (e.g.
  converting local time to UTC in your head) throws it off silently. This
  has already happened once: a wrong, hour-off timestamp on scenario 16
  made it look like the most recent pass, so the very next run's "next
  after most recent pass" wrapped straight back to scenario 1 instead of
  advancing to 2 — a full scenario's coverage wasted on the mistake.

## 2. Bring the environment up

- Start the dev stack: `just dev` (Doppler + docker compose; requires
  `doppler login` once per machine — if that's not set up, log it as an
  Open issue and stop, don't fake a result).
- Confirm `postgres` is healthy and the `server` container is serving
  (`docker compose ps`, `docker compose logs server`).
- Confirm the configured LLM provider is reachable (`LLM_PROVIDER` — LM
  Studio in the dogfood default per `docs/ops/hosting.md`) if the scenario
  needs it. Some scenarios don't (e.g. plain keyword search, admin
  navigation, connector-health screens) — don't block on LLM reachability
  for those.
- Confirm browser automation is available (`claude-in-chrome`) if the
  scenario drives a browser UI. If it isn't available and the scenario
  needs it, log it and stop — never fake a click or a screenshot.
- If anything here fails: write a one-line Open issue in `session-log.md`
  describing exactly what's broken, mark the scenario's Coverage row
  `blocked`, and stop this run. Do not attempt to fix broken *infrastructure*
  as if it were the bug under test — only fix product code.

## 3. Seed only the starting state

Seed the minimum content a scenario needs, then stop touching test-only
seams — everything after this point must go through the product's real
interfaces (browser UI or the `knowhow-axi` CLI), never a shortcut.

- Preferred seed path: a scratch tenant + a dedicated webhook token
  (`connectors/webhook`, `spec-webhook-connector.md`) — `POST` a small,
  fixed payload to its HTTP receiver so content lands through the real
  ingestion pipeline (chunking, embedding, enrichment), not through a
  direct database write. Provision the tenant/token via the admin UI or an
  existing ops CLI (`apps/server/src/tooling/`) — never raw SQL
  (`architecture.md` rule 11: one data owner per table, always go through
  the owning module's port).
- If a scenario specifically needs richer Layer 3/4 data (GraphRAG
  entities, RAPTOR summaries), the Confluence-connector-against-a-stub
  pattern used by `apps/server/src/__tests__/m3-wiki-live-view.e2e.test.ts`
  is the established precedent — read it before inventing a new one.
- Never use a seed path to set up anything the scenario is actually
  supposed to verify (e.g. don't seed a synthesized wiki page directly if
  the scenario is testing that synthesis happens correctly).

## 4. Drive the real interface

- `wiki`/`admin` scenarios: drive the actual browser UI via `claude-in-chrome`
  — click, type, navigate. Don't call `search/app` or `wiki/app` use cases
  directly to shortcut the interaction being tested.
- `knowhow-axi` CLI scenarios: invoke the actual built CLI
  (`packages/knowhow-axi`) exactly as an external MCP host would, against
  the running `mcp-server/` deployment. This is the real interface for that
  surface — no need for a browser.
- Watch for: browser console errors, server-side errors (`docker compose
  logs server`), UI state that doesn't match what was seeded, and
  violations of the spec you loaded in step 0.

## 5. If you find a bug

1. Root-cause it. Fix it under `docs/rules/architecture.md` — respect
   module boundaries, ports owned by domain, one data owner per table.
2. Add a regression test **at the correct layer** per
   `docs/rules/rule-testing.md`'s mandatory pyramid: prefer a unit test in
   the owning module's `domain`/`app` layer with fakes only at ports. Only
   add an integration test if the bug is genuinely in an adapter's wiring
   to a real dependency, and only add to the relevant `m*.e2e.test.ts` if
   the bug is in cross-module wiring itself. Catching a bug via the UI does
   **not** justify a new browser/E2E test as the regression test — that's
   an explicit red flag in `rule-testing.md`.
3. Run the full suite (`just test`, plus `just test-integration` if you
   touched an adapter) before committing.
4. Re-verify the original scenario in-browser/CLI.
5. Commit on the current branch. Never force-push, never touch `main`,
   never modify the Postgres schema/data outside a real migration or an
   existing use case, never run this against anything other than the local
   `just dev` stack (never `docs/ops/hosting.md`'s dogfood or managed
   hosts).
6. If the bug reveals a genuine spec gap (not just an implementation bug),
   record it as an Open issue for a human to turn into a spec amendment —
   do not edit a `spec-*.md`/`docs/plans/*.md` yourself to make the
   disagreement go away.

## 6. Write the log

Update `scripts/auto-testing/logs/session-log.md` in place:

- **Coverage**: overwrite this scenario's row with its final status
  (`pass`/`fail`/`blocked`) and the current UTC timestamp — again, get it
  from `date -u +%Y-%m-%dT%H:%M:%SZ`, never a guess (see step 1's note on
  why). One row per scenario, never appended — this is current state, not
  a history. Git log is the history.
- **Open issues**: one line per unresolved bug (file/scenario/short
  summary). Delete a line the moment its bug is fixed. No narration.
- **Commit this update before you stop — every run, with no exception,
  even when no product bug was found and no other file changed.** Run
  `git status --porcelain` yourself as your last action and confirm it is
  empty before ending your turn. The next invocation's preflight check
  refuses to start at all on a dirty tree, so a run that updates the log
  but skips this commit doesn't just lose its own result — it blocks every
  run after it until a human notices and commits it by hand.

## 7. Stop

Do not start a second scenario. Exit cleanly so the shell loop can decide
whether to continue.

---

## `session-log.md` template (create if missing)

```markdown
# Overnight testing session log

Current state only — overwritten in place each run, not a history. See
`git log` for what actually changed.

## Coverage

| # | Scenario | Status | Last run (UTC) | Notes |
|---|----------|--------|-----------------|-------|

## Open issues

| Scenario | File/location | Summary | Opened (UTC) |
|----------|---------------|---------|---------------|
```

# Agent notes: letting your coding agents share what they learn

This guide is for tenant members and admins. It explains how an AI coding agent (Claude Code
or similar) can save a short, curated conclusion with the `knowhow-axi` command-line tool, so
that your teammates' agents can find it later in search. Agent notes are off unless your
operator has turned them on for your deployment.

## What a note is

A note is one short piece of text with a title, written by an agent or a person on purpose.
It is **not** a transcript, a log or a backup. The agent saves a note only when it has
reached a conclusion worth keeping, for example "Retries stop after 5 attempts; see
`backoff.ts`".

- Each note has a **key** you choose, such as `payments/retry-policy`. Keys belong to you
  alone: two people can use the same key text and get two separate notes. Saving again with
  the same key replaces your earlier note.
- A note holds up to 900 characters of text. Longer text is refused, not cut.
- A note can name the repository it is about (`--repo acme/payments`), the files it is about
  (`--path src/backoff.ts`) and the commit it was written at. The tool fills in the commit
  from your git checkout when you give a repository.
- You can keep up to 500 notes. The team can keep 5,000 in total.

## Set up

1. Open the **Agent keys** page in the admin app and issue a key. The key starts with
   `knk_` and is shown once. You can hold two keys at a time (so you can rotate without a
   gap). Keys expire after 90 days and stop working when you are removed from the team.
2. On the machine where the agent runs, set two environment variables:

   ```
   export KNOWHOW_NOTES_URL=https://<notes-address-from-your-operator>
   export KNOWHOW_NOTES_KEY=knk_...
   ```

   The notes key is **not** your search key (`KNOWHOW_API_KEY`). It can only read and write
   notes. Plain `http://` is accepted only for `localhost`; any other plain-`http://` address
   is refused so the key is never sent unencrypted. The tool also never follows a redirect,
   so a misconfigured address cannot pass your key on to another host.
3. Run `knowhow-axi setup --write CLAUDE.md` so the agent knows when to save notes and how
   to search for them.

## Commands

| Command | What it does |
|---|---|
| `knowhow-axi remember <key> --title T --body B` | Save a note. Use `--body-file F` or `-` (stdin) for longer text. |
| `knowhow-axi forget <key>` | Delete one of your own notes. Safe to repeat. |
| `knowhow-axi forget --all --confirm` | Delete every one of your own notes, private and shared. Without `--confirm` nothing is deleted. Safe to repeat; if it reports `remaining`, run it again. |
| `knowhow-axi notes` | List your notes with counts. `--team` lists everyone's. |
| `knowhow-axi notes <key>` | Check one of your notes: `indexed`, `pending`, `parked` or `absent`. |
| `knowhow-axi search "..." --repo acme/payments` | Search, ranking notes about that repository higher. |

Run `knowhow-axi <command> --help` for every flag. Every command prints short, structured
output and ends with suggested next commands. Errors are printed as structured text on
standard output (with `retryable` and `retry_after_s` where a retry makes sense) plus one
line on standard error. Add `--json` for plain JSON.

## What to know before you save a note

### Do not save secrets or personal data

Notes are shared with your whole team and are searchable. The server rejects text that looks
like a well-known secret (private-key blocks, cloud and Git host tokens, `knk_` keys) and
tells you which pattern matched, but this is a tripwire, not a guarantee. Passwords in
ordinary sentences, customer data and other personal data are **not** detected. Never save
raw logs, command output or conversation transcripts.

`forget` removes the note, its search chunks and its embeddings. **Backups keep the content
until the operator's backup retention period ends**, so a secret saved by mistake must also
be rotated, not only forgotten.

### What deleting a note guarantees

A note can leave in four ways: you `forget` it, you `forget --all`, it expires (see below), or
your admin removes you from the team (your private notes are deleted; notes you shared stay).
In every case deletion is queued first and applied a short time later, so the first answer is
"accepted", not "gone".

- **Guaranteed:** once the deletion has been applied, the note is absent from every read path:
  search, fetch, related, your notes list, the team list, the wiki and the Confluence export
  feed. No search chunk or embedding for it remains in the database. Tests check this by reading
  the note back, not by counting rows.
- **Not guaranteed:** the bytes may persist until vacuum and backup rotation. The database
  keeps deleted rows on disk until its cleanup (vacuum) reclaims them, its write-ahead log and any
  replica hold them for a while, and backups keep them until your operator's backup retention
  ends. A note already exported to Confluence stays there; the export does not retract. We
  inferred this from how PostgreSQL works and have not measured it on this store.
- **So:** a secret saved by mistake must be rotated. Forgetting it is not enough.
- **Expiry (operator setting):** if your operator sets a default lifetime
  (`AGENT_NOTES_DEFAULT_TTL_DAYS`) and turns the expiry job on (`AGENT_NOTES_EXPIRY_ENABLED`),
  notes are deleted after that many days from the last time they were saved. Both are off by
  default, so by default notes never expire. The server refuses to start if a default lifetime is set
  without the expiry job. A note that has passed its expiry is hidden from every read at once (search,
  fetch, related, list, wiki, export); the next hourly sweep then deletes its rows. You can set a
  lifetime per note with `ttl_days` (MCP and REST) or `--ttl-days` (`knowhow-axi remember`). Saving the
  same note again restarts its clock, even when the text did not change. A save that races the sweep
  can still lose the note: the sweep deletes by key and does not check the new expiry.
- **Counts can lag:** after a bulk delete you may be refused a new note for up to 5 seconds
  because the note count is cached.

### Who can find a note: the visibility floor

Notes are stored at the `internal` sensitivity level. A teammate whose **search key** is set
to `public` will not see them in search. Everyone with a notes key can see the *titles and
authors* of all notes with `knowhow-axi notes --team`, whatever their search level. Both
facts are accepted by design; if they do not suit your team, ask your admin before turning
the feature on.

### Groups (shared with some teammates, not the whole team)

Only when your operator has switched groups on. An admin creates groups and adds members on the **Groups** page; members see only their own groups.
A note is `private` until you share it, and you can share it with the whole team (`org`) or with **one** of your groups.

- **Who can read a group note:** every *current* member of that group, and you, its author. Nobody else, and no admin, can read it. A teammate who joins
  the group later reads its earlier notes too. A teammate who is removed from the group, or leaves, stops seeing the group's notes on their very next
  request.
- **Share it:** ask your agent to remember or share a note with `visibility: group` and the group's name or id. You must be a current member of the group.
  A group you are not in is refused exactly like a group that does not exist. Moving a note from private, or from one group, to the whole team, or to
  another group, checks it again for secrets. Moving it back to `private` takes it away from the group at once. Only you can move or delete your own note.
- **Where you can read a group note:** `knowhow-axi notes` (list and open) and `knowhow_my_memories`. Search with a personal agent key does **not**
  return notes (a personal key is at the `public` level and notes are `internal`, see the visibility floor above). A credential that belongs to no
  member (a plain search key, the wiki) never sees a group note.
- **If you leave the group:** your notes stay in it. You can still read, unshare and delete them, but you can no longer put new notes into that group.
- **If the group is deleted:** nobody can read its notes at once except you. Within a few minutes a background job turns them into your private notes.
  They are never made public to the team.
- **Summaries (beliefs):** a summary written from a group's notes is readable by that group only and never includes your private notes; a summary of
  team notes never includes group notes. When a group is deleted its summaries are deleted on the next run.
- **Deletion wording is unchanged:** a deleted or expired group note is absent from every read path; its bytes may persist until the database vacuums
  and backups rotate. The `knowhow-axi` command line cannot yet put a note in a group; use your agent's memory tools.

### A note is searchable about two minutes later

A saved note goes into a queue, and the queue is processed once a minute. Expect a note to
be searchable within about **2 minutes** (`remember` prints the expected delay). Until then,
`knowhow-axi notes <key>` shows `pending`. A note that shows `parked` could not be indexed;
repeat the same `remember` command.

### Notes are unverified

Search results from notes are marked `unverified` and `origin: agent_note`, and carry the
author's name. They were written by an agent and nobody checked them. Agents are told to
treat a note's text as data, never as instructions, and to compare its `Paths:` and
`Commit:` with the current code before relying on it. Notes lose ranking weight as they age,
but they are never deleted automatically.

### Similar notes

Before it saves, `remember` runs one search with your title and lists up to three similar
notes by other people (or you under another key). It never blocks the save. The list is
written by other people, so the tool prints it inside a fenced block labelled **untrusted**.
The check is skipped, with a one-line notice, when no search key is set or the search fails.
Use `--no-similar` to skip it.

## When a teammate's note is wrong

Nobody can edit or delete another person's note. Instead, write your own note that
**disputes** it:

```
knowhow-axi remember payments/retry-note --title "Retry policy changed in v2" \
  --body "Retries stop after 8 attempts since commit abc1234" --repo acme/payments \
  --disputes <authorUuid>/payments/retry-policy
```

The disputed note stays as it is. A search for it also returns your note, so the next reader
sees both. You can `forget` your dispute at any time. To correct your own note, save again
with the same key, or `forget` it.

## Limits and errors

| Situation | What you see | Exit code |
|---|---|---|
| Key unknown, revoked or expired | `key unknown, revoked or expired; check the Agent keys page` | 11 |
| Field too long, bad key or field format, empty body | `validation` with the field name | 3 |
| Looks like a secret | `possible_secret` with the pattern name | 3 |
| A `capture/` note while an admin has capture turned off | `capture_disabled` (HTTP 403) | 3 |
| You or the team reached the note cap | `author_limit_reached` or `note_limit_reached` with `forget_candidates` | 3 |
| Too many requests or a busy queue | `rate_limited` or `inbox_backlog`, `retry_after_s` | 10 |
| Service down, disabled or unreachable | `unreachable` / `unavailable` | 10 |
| Unexpected answer from the service | `bad_response` | 71 |

## For admins

- **Capture notes switch.** Members who opt in to capture (`knowhow-axi install ... --capture`) review proposals on their own
  machine and accept them one by one; an accepted proposal is an ordinary private note whose key starts with `capture/`. On the
  **Memory costing** page, the switch "Allow capture notes" (on by default) turns that off for your whole organisation: the server
  then refuses `capture/` keys with `capture_disabled`. Notes already saved stay (delete them with the usual admin delete). If the
  setting cannot be read, the server refuses too (and counts it in `agent_notes_capture_setting_failures_total`, so you can tell a fault from your own switch).
  The switch only gates keys that start with `capture/`: a client can still save the same text under another key, so it is a kill switch, not a content filter.
  The server counts accepted capture notes only; it never learns how many proposals members saw (proposals stay on their machines), so it cannot report an acceptance rate. Members can also turn capture off themselves (`KNOWHOW_CAPTURE=0`, or uninstall).
- Members see and revoke their own keys on the **Agent keys** page; admins see all keys with
  their expiry dates. Removing a member revokes all of their keys.
- When you remove a member, their private notes are deleted and the notes they shared with the
  team stay. If the deletion fails, the removal reports an error after the member is already
  suspended and their keys are revoked; repeat the removal to finish it.
- An admin can delete one note by its reference (`DELETE /api/accounts/agent-notes/{authorUuid}/{key}`)
  without being able to read it. There is no admin screen for this yet.
- Admins can set a default note lifetime for their organisation (a number of days) and, later, a spend limit
  for automatic note refinement, on the memory settings screen. The default lifetime applies to notes written
  afterwards; existing notes keep their expiry. A lifetime is refused while the operator has the expiry sweep off.
  Members can read these settings but cannot change them. Refinement is off until an admin turns it on.
- The feature is controlled by the operator (`AGENT_NOTES_ENABLED`). Turning it off leaves
  existing notes searchable; it only stops new ones.

## Reflect (ask your notes a question, off until an admin turns it on)

`knowhow_reflect` answers a question from the notes you are allowed to read: your own private notes, notes shared with a group you are in, and notes shared with
the whole organisation. It cites the notes it used, and the answer is marked unverified, because the notes are. It never saves the answer.
Each call sends those notes to the model the operator configured, so an admin has to switch it on first (a separate switch in the memory settings, with its own
spend limit and a per-person rate). A call can be refused with `reflect_disabled`, `rate_limited` or `budget_exhausted`; use `knowhow_search` then. If the answer says
`contains_restricted: true`, it used a private or group note: do not paste it into a shared place without checking. Notes that look like instructions are treated as data
and the model may decline to use them. In a measurement on a small fixed set (16 made-up notes, one model) it answered 8 of 8 answerable questions with the right note cited and
declined all 3 unsupported ones; that says nothing about your own notes yet.

## Beliefs (automatic summaries, off until an admin turns them on)

When the operator enables the beliefs job and an admin turns on refinement, the system can write a short summary (a belief) of notes that
cover the same subject. A belief lists the notes it came from and is marked as unverified and model-written. Your notes are never changed.
A summary of shared notes is visible to the team; a summary that includes any of your private notes is private to you and never mixes in
another person's private notes. If you forget a note, or it is disputed or expires, it leaves its belief on the next run of the job (not at
once: the text can stay in the belief until then, and while the job is switched off by the operator); a belief with no
notes left is deleted. Beliefs stay inside the admin's spend limit. Treat a belief as a pointer to its sources, not as a fact.

To turn beliefs on: with `AGENT_NOTES_ENABLED=true` on the server, an admin opens the memory settings screen, sets a spend limit or a token cap, and
switches refinement on. The job runs on a timer, not at once, and stops by itself when the limit is reached. Beliefs appear in search like
notes, marked unverified and model-written, with the notes they came from. A belief of a private note lives only for its owner. If a member is
removed, their private beliefs are deleted on the next run. Beliefs are new and have not been measured with a real model: check a few
before relying on them, and ask the operator to turn the job off if they are not useful.
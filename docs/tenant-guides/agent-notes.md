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

### Who can find a note: the visibility floor

Notes are stored at the `internal` sensitivity level. A teammate whose **search key** is set
to `public` will not see them in search. Everyone with a notes key can see the *titles and
authors* of all notes with `knowhow-axi notes --team`, whatever their search level. Both
facts are accepted by design; if they do not suit your team, ask your admin before turning
the feature on.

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
| You or the team reached the note cap | `author_limit_reached` or `note_limit_reached` with `forget_candidates` | 3 |
| Too many requests or a busy queue | `rate_limited` or `inbox_backlog`, `retry_after_s` | 10 |
| Service down, disabled or unreachable | `unreachable` / `unavailable` | 10 |
| Unexpected answer from the service | `bad_response` | 71 |

## For admins

- Members see and revoke their own keys on the **Agent keys** page; admins see all keys with
  their expiry dates. Removing a member revokes all of their keys.
- Notes written by a person who has left stay in place. Removing another person's note is not
  possible in this version; ask your operator.
- The feature is controlled by the operator (`AGENT_NOTES_ENABLED`). Turning it off leaves
  existing notes searchable; it only stops new ones.

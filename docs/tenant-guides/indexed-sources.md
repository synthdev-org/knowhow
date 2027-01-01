# Is it indexed? Listing your indexed sources

This guide is for tenant members and for agents that use knowhow. It explains how to see which
projects and sources are connected, how complete each one is, and how fresh. Use it to tell a search
that found nothing (a retrieval miss) from a source that was never indexed (a coverage gap).

## How to ask

- MCP tool: `knowhow_sources` (no arguments; `response_format: "toon"` is optional).
- Command line: `knowhow-axi sources` (add `--json` for the raw response).
- TypeScript client: `await client.sources()`. Python client: `client.sources()` or `await async_client.sources()`.

## What you get

Sources are grouped by project. Sources that no project owns are grouped under `project: null`; that
is every source while projects are switched off (`projects_enabled: false`). For each source:

| Field | Meaning |
| --- | --- |
| `source` | The kind of source, for example `code`, `confluence`, `slack`, `github`, `webhook`, `agent-notes`. |
| `label` | The repository, space, channel or feed name. |
| `enabled` | `false` when an administrator switched the project or source off. |
| `documents` | How many documents in this source pass your access filters. This can be higher than what a default search returns, because search also skips expired and superseded facts. |
| `last_indexed_at` | When the newest of those documents was indexed. |
| `last_sync_at` | When the connector last finished a sync. |
| `sync_state` | `ok`, `failing`, `quarantined`, `never_synced`, `unknown`, `undeclared`, or `push` (the source receives content instead of pulling it, like a webhook feed or agent notes). |
| `error_class` | A short class such as `transient` or `auth` when `sync_state` is `failing` or `quarantined`. It never contains the error text. |
| `llm_enrichment` | `on`, `off` or `mixed`: whether a language model enriched these documents. |
| `policy_tier` | Which indexing-policy level applies: `project`, `container` or `tenant_default`. |

## Reading the result

- A source with `sync_state: "never_synced"` and `documents: 0` is connected but has not indexed
  anything yet. Searching it finds nothing. Ask an administrator to check the connector.
- `unknown` means the source has documents but the connector has no sync record, so its health cannot
  be stated. Ask an administrator to check the connector.
- `undeclared` means documents exist but no connector or project declares them any more, for example
  after a project or source was deleted (deleting keeps the data). Ask an administrator to add the
  source again, or to purge the documents.
- `failing` means the last sync failed and will be retried. `quarantined` means the connector
  stopped retrying until an administrator clears it (see the connectors screen in the admin app).
  Documents already indexed stay searchable but may be out of date; compare `last_sync_at` with today.
- A source that is not in the list is either not connected or not visible to you (see below).
- `truncated: true` means the list is cut at 500 sources.

## Who sees what

You see only what you are allowed to read. The same access rules as search apply: documents above
your access level, and other members' private notes, are not counted, and a source in which you can
read nothing is not listed. The totals cover only what you can read, so the numbers can differ from
one member to another, and from what an administrator sees in the admin app.

## Limits

- No chunk counts. `documents` is the number of documents.
- No `syncing` state: the connector runtime does not record that a sync is in progress.
- Webhook feeds show `push`; their delivery health is in the admin app.
- The list is not paged and not filtered. It is capped at 500 sources.

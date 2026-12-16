# Notion Connector — PRD

**Status: proposed (2026-12-16); implemented, not verified against real Notion.** The recorded and live
contract tests and the "Done when" workspace checks are outstanding. Extends `spec-connectors.md`; adds
`connectors/notion/`, a pull `Connector`. No kernel or SPI change.

## Problem

Knowledge kept in Notion is not searchable in knowhow. The webhook connector could push it, but
needs a third-party automation per workspace and cannot backfill.

## Scope

In: pages and database rows under configured roots, read-only.

Out: webhooks, incremental sync, comments, file attachments, per-user permissions, OAuth, admin
UI for configuring roots, Notion MCP (user-authenticated and tool-shaped, not an enumeration).

## Configuration

`CONNECTORS_NOTION_ENABLED` and `CONNECTORS_NOTION_INSTANCES`, shaped like the other sources.

- `auth.api_token_ref`: an internal connection token with **Read content** only. Not a personal
  access token, which may be able to write (the one used to test this spec could create pages).
- `containers[]`: `key`, `root_id`, `root_type: page | data_source`, plus the usual
  `scopes`, `trust_tier` (default 2), `sensitivity` (default `internal`). Missing `root_id` or
  `root_type` fails at boot. Roots must not overlap: a page under two containers would take
  whichever scopes synced last.

Everything shared with the token under a root is visible to anyone in knowhow with that
sensitivity level. Notion's per-person permissions are not carried over. The tenant guide must
say so.

## Behaviour

**Enumeration is a tree walk, never search.** Notion states that
[search cannot give a complete inventory](https://developers.notion.com/reference/search-optimizations-and-limitations),
and the sweep deletes whatever an enumeration omits.

- `fetchAll` walks from the root. Page: read its markdown; follow `<page>` and `<database>` tags.
  Database: resolve its data sources. Data source: query all rows; each row is a page.
- **Links are not followed.** A "link to page" block renders as `<unknown alt="alias">` and a
  mention as `<mention-page>`; neither adds to the queue or fails the walk. The fake Notion used
  by the laws and tests must render links this way.
- The cursor holds the remaining queue and visited ids.
- `fetchChanges` returns no events. The runtime does not read `supportsIncremental`: it runs
  `fetchAll` on first sync and `fetchChanges` after, so updates arrive through the sweep.
  **Freshness and deletion lag both equal `sweep_interval`.**

**Document.** `sourceId`: page id. `format: markdown`. `assertedAt`: `last_edited_time`.
`title` and `sourceUrl`: from the page object. For database rows, `content` starts with one
`Name: value` line per non-empty property, since properties are not part of page markdown.

Signatures on Notion's expiring file URLs are removed from `content`, so an unchanged page stays
unchanged between sweeps.

**Known limit.** A page moved while a walk is running can be missed by that run. The sweep then
removes it from the index until the next one. Law N4 changes the model only between runs, so
"never deletes a live page" holds for pages that are not moved mid-walk.

**Errors.** An incomplete walk must throw, never return a short list.

| Case | Result |
|---|---|
| Root returns 404 or 403 | `permanent` / `auth` (quarantine; deletes skipped) |
| Child or `unknown_block_ids` entry returns 404 | skip: not shared or gone |
| Truncated page | fetch every `unknown_block_ids` entry; if the content still cannot be completed, throw |
| Data source query reports an incomplete result or hits 10,000 | continue by `created_time` windows, else throw |
| 429 | `rate_limited` with `Retry-After` |
| 5xx, timeout | `transient` |

The API version is pinned (`Notion-Version` header). The client spaces requests to stay under
[180 a minute](https://developers.notion.com/reference/request-limits) rather than relying on 429s.

## Limits

A full run restarts from the root if interrupted or throttled.

- `backfill_max_pages_per_hour` (default 60) counts SPI response pages. Fill each response up to
  `limit` (100) documents, giving about 6,000 documents per run by default. A larger root
  **never completes** unless the setting is raised.
- At about two requests per page (estimate), 1,000 pages take about 11 minutes and 10,000 about
  2 hours. Beyond that, incremental sync is needed (not in this scope).
- Every sweep re-delivers every page. Unless unchanged-document skipping
  (`INDEXING_SKIP_UNCHANGED`) is in enforce mode, each sweep pays for enrichment again. Required.

## Changes outside the module

- `apps/server`: config, one registration in `main.ts`, `package.json`; `docker-compose.yml` env.
- `tools/module-graph.json`.
- Add `notion` to `KNOWN_SOURCES` and `DedupSourceLabel` (`indexing/`),
  `INDEXING_POLICY_SOURCES` (`accounts/`) and `IndexingPolicyPanel` (`admin/`). This breaks the
  "no `indexing/` change" line of the extension test in `spec-connectors.md`.

## Observability

`connectors_sync_runs_total{source,outcome}`, `connectors_sweeps_total{source,result}`,
`connectors_sweep_deletes_total{source}` and `connectors_sweep_duration_ms{source,result}` come from
`connectors/runtime` and cover every source. `connectors_notion_skipped_total{reason}` counts what a
walk left out. A sweep that skips its deletes also logs the tenant and each container's outcome.

## Laws (guardrails)

[lexlegis](../../laws/) stateful property tests. Each law generates random action sequences and
checks an invariant after every step. They bound the features above: **where an implementation and
a law disagree, the implementation is wrong.** Changing or dropping a law is a change to this spec.

The model is a fake Notion behind the connector's injected `fetch`; the connector under test is
the real one. Actions: add, edit, rename, move, trash, unshare and link pages; nest them in
columns and databases; create cycles; inject faults; advance a fake clock.

| Law | Invariant | Guards |
|---|---|---|
| N1 completeness | A successful full run emits each live, shared page under the root exactly once. | Tree walk, databases, `unknown_block_ids` |
| N2 containment | No emitted page lies outside its root: a link never pulls a page in. | Configured roots, `scopes` and `sensitivity` |
| N3 no short success | Under any fault, a run throws the kind in the error table or is still complete. Only a child 404 omits a page. The token never appears in an error or log line. | Error handling |
| N4 sweep safety | Through the real runtime: a sweep never deletes a live page; after a clean sweep the index equals the live set at its latest content; `fetchChanges` emits nothing. | Updates and deletions |
| N5 bounded, repeatable run | The cursor survives a JSON round-trip; the same cursor gives the same response; cycles terminate; every non-terminal response holds exactly `limit` documents. | Cursor, backfill budget |
| N6 document fidelity | `sourceId` is stable across rename and move; `assertedAt` is `last_edited_time`; every non-empty row property appears in `content`. | Document mapping |
| N7 read-only and polite | No request can change Notion (only `GET` and data source query); no 60-second window holds more than 180. | Read-only scope, pacing |
| N8 credential isolation | With several tenants and instances sharing container keys, a request only ever carries the token of its own tenant's instance. | Multi-tenancy |

Files are `laws/notion-*.test.ts`, run by `just test-laws`. N4 needs its own harness or a
parameterised `laws/support/sync-harness.ts`, whose connector is currently built in. Existing laws
stay unchanged and passing.

Order of work: write each law with the feature it guards, see it fail against a deliberately
broken version (for N1, drop one nested page), then make it pass.

## Testing

- Unit (most): walk with cycles, nested databases and links, every row of the error table, property
  formatting, cursor round-trip.
- The runtime conformance suite.
- Laws N1–N8 above. They add to the unit tests and do not replace them.
- One recorded contract test, plus a live one gated on a token.

## Done when

A first sync of a test workspace indexes every page under the root; an edited page updates and a
trashed page disappears after one sweep; a forced mid-walk failure deletes nothing; laws N1–N8 pass in `just test-laws`.

## Open questions (settle before planning)

1. Can the edit time come from the parent's listing, avoiding one request per page?
2. Do truncated pages behave as documented? Not yet tested.

Checked against a real workspace (36 search results, version `2026-03-11`): child pages and
databases, including ones inside columns, appear as tags in page markdown; database tags carry a
data source URL and the query returns rows; row properties are absent from markdown.

The link rendering above was tested the same way, with temporary pages (since trashed). A page
link block is not listed in `unknown_block_ids`, and fetching it returns only an `<unknown>` tag,
not the target. Fetching a database link block and linked database views are untested; law N2
covers them.

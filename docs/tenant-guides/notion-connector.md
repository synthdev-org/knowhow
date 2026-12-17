# Connecting Notion to knowhow

This guide is for the person who runs a knowhow deployment and wants Notion pages and database rows
to be searchable. knowhow only reads from Notion. It never changes anything there.

## Before you connect: who can see the content

**Everything under a root that the token can read becomes visible to anyone in knowhow who has the
sensitivity level you give that container.** Notion's per-person permissions are not carried over. A
page that only a few people can open in Notion is readable by everyone with that level in knowhow.

So share only what that audience may read, and use a separate container with a stricter
`sensitivity` (or do not share the pages at all) for anything narrower.

## Set up

1. **Create an internal connection** (an internal integration) in your Notion workspace. Give it the
   **Read content** capability and nothing else. Do not use a personal access token: it may be able
   to write.
2. **Share each root with the connection.** Open the page or database in Notion and add the
   connection to it. Child pages are included. Content that is not shared with it is skipped.
3. **Copy the root id**: the 32-character id at the end of the page's URL. For a `data_source` root,
   copy the data source id from the database's data source settings, not the database id in the URL.
4. **Configure knowhow** with these environment variables:

   ```sh
   CONNECTORS_NOTION_ENABLED=true
   INDEXING_SKIP_UNCHANGED=true
   NOTION_API_TOKEN=<the token>
   CONNECTORS_NOTION_INSTANCES='[{
     "key": "acme-notion",
     "tenant_id": "<tenant UUID>",
     "auth": { "api_token_ref": "env:NOTION_API_TOKEN" },
     "defaults": { "sweep_interval": "24h" },
     "containers": [
       { "key": "handbook", "root_id": "<page id>", "root_type": "page", "scopes": ["global"] }
     ]
   }]'
   ```

`INDEXING_SKIP_UNCHANGED=true` is required: every sweep reads every page again, and without it each
sweep would pay for AI enrichment again. knowhow does not start if Notion is enabled without it.

| Field (per container) | Meaning |
|---|---|
| `key` | Your name for the root. Use each key once per tenant. |
| `root_id`, `root_type` | Where to start. `root_type` is `page` or `data_source`. |
| `scopes` | Required. The knowledge-base scopes of these documents. |
| `trust_tier` | 1, 2 or 3. Default 2. |
| `sensitivity` | `public`, `internal`, `restricted` or `confidential`. Default `internal`. |

**Roots must not overlap.** Do not configure a root that lies inside another root: a page under two
containers takes whichever scopes were synced last. knowhow only rejects the exact same id twice.

## What gets indexed

Pages under the root, including child pages and databases, and every database row. A row's
properties appear as `Name: value` lines at the top of its text.

Links are not followed: a "link to page" block or a mention does not pull the linked page in.
Comments and file attachments are not indexed.

## How fresh it is

There is no change feed. New, edited and deleted pages arrive with the next sweep, so **freshness
and deletion lag both equal `sweep_interval`** (default 24h). `sync_interval` does not make updates
arrive sooner.

A page moved while a sync is reading the tree can be missed by that run. If that run is a sweep, the
page is removed from knowhow until the next sweep finds it.

If you move a root page to the trash, the next sweep removes everything indexed from it. If a root
stops being shared with the connection, the sync is quarantined and nothing is deleted.

## Large workspaces: the backfill budget

`backfill_max_pages_per_hour` (under `defaults`, default 60) counts batches of up to 100 documents,
not Notion pages. The default gives about **6,000 documents per run**. A run that is interrupted or
throttled starts again from the root, so a larger root **never completes** unless you raise the
setting.

As an estimate, 1,000 pages take about 11 minutes to read and 10,000 about 2 hours.

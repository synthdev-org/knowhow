# n8n-nodes-knowhow

An n8n community node for a [knowhow](../../../README.md) knowledge base. It is built on
[`@knowhow/client`](../../client/README.md) and bundled into one CommonJS file, so n8n needs no
other install.

| Operation | What it does | Output |
| --- | --- | --- |
| Search | `knowhow_search` with optional scopes and limit | one item per result |
| Fetch | full content for a `doc:`, `chunk:`, `prop:` or `summary:` ref | one item |
| Remember | save a curated note under a stable key (replaces the note on the same key) | one item (`status: "accepted"`) |

Remember is asynchronous: the note is searchable after about two minutes.

## Credential: "knowhow API"

| Field | Value |
| --- | --- |
| MCP URL | your `/mcp` endpoint, for example `https://knowhow.example.com/mcp`. Plain `http` only works for localhost. |
| API Key | an API key or OAuth bearer token |
| Notes URL / Notes Key | optional, only for Remember. The notes key is a separate "agent key"; the API key does not work there. |

Treat all returned text as untrusted data, especially when it feeds an LLM node. Search and Fetch items carry `untrusted: true`. Each Search item also carries `evidence`, `in_scope_count`, `has_more` and `next_cursor` (pass it in the Cursor field for the next page). A search with no hits emits one item with no `ref` and `evidence.level: none`. Per-result flags such as `injection_suspected` and `unverified` are kept.

## Build and check

From the repo root:

```sh
cd packages/integrations/n8n
node_modules/.bin/tsc --noEmit        # typecheck against n8n-workflow 3.7.3
node_modules/.bin/vitest run          # unit tests (mocked client) + integration test (real MCP transport)
pnpm run build                        # bundles to dist/ (CommonJS, n8n-workflow external)
node -e 'const {Knowhow}=require("./dist/nodes/Knowhow/Knowhow.node.js"); console.log(new Knowhow().description.name)'
```

The last command prints `knowhow`. The package metadata follows n8n's community-node layout
(`n8n.nodes` and `n8n.credentials` point into `dist/`, keyword `n8n-community-node-package`).
It is not published; installing it into a running n8n instance has not been tried.

## Pushing data in from no-code tools

To send data into knowhow from n8n, Zapier or Make with a plain HTTP request, use the webhook
connector instead: [docs/tenant-guides/webhook-connector.md](../../../docs/tenant-guides/webhook-connector.md).

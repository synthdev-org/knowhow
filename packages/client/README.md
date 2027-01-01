# @knowhow/client

Typed TypeScript client for a knowhow deployment. It wraps the existing MCP endpoint
(`knowhow_search`, `knowhow_fetch`, `knowhow_related`, `knowhow_sources`, the `knowhow://projects` resource) and the
agent-notes REST listener. Node 20+, ESM only.

```ts
import { createClient, fromEnv } from "@knowhow/client";

const kh = createClient(fromEnv()); // KNOWHOW_MCP_URL, KNOWHOW_API_KEY, KNOWHOW_NOTES_URL, KNOWHOW_NOTES_KEY, KNOWHOW_AXI_TIMEOUT_MS
// or: createClient({ baseUrl: "https://host/mcp", apiKey: "..." })   (token: "<oauth jwt>" works the same)

const page = await kh.search({ query: "retry policy", query_context: { scopes: ["project:payments"] } });
for await (const hit of kh.searchAll({ query: "retry policy" })) console.log(hit.ref, hit.content);
const doc = await kh.fetch(`doc:${id}`); // typed as DocumentDetail from the ref prefix
const indexed = await kh.sources(); // which projects and sources are indexed, with counts and freshness
await kh.remember("payments/retry", { title: "Retry policy", body: "...", repo: "acme/payments" });
```

- `baseUrl` is the full MCP URL (ends in `/mcp`). Plain `http://` is only accepted for loopback.
- Wire field names stay snake_case (`query_context`, `has_more`, `next_cursor`).
- Every call takes `{ signal }`; `timeoutMs` defaults to 15000.
- Errors: `KnowhowAuthError` (401), `KnowhowScopeError` (403), `KnowhowRateLimitError` (429, `retryAfterS`),
  `KnowhowServerError` (5xx, JSON-RPC errors), `KnowhowToolError` (NOT_FOUND, AMBIGUOUS_REFERENCE,
  INVALID_ARGUMENT), `KnowhowNotesError`, `KnowhowTransportError`, `KnowhowConfigError`,
  `KnowhowResponseShapeError`. None carries a credential.
- Redirects are never followed. Notes need their own URL and `agent_note_key`; the MCP key is never sent there.
- `remember` is async on the server: a note is not searchable for about two minutes.

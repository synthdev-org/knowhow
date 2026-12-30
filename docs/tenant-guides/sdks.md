# SDKs and framework integrations

For developers calling a knowhow server from code. All packages wrap the existing MCP endpoint
(`/mcp`) and, for notes, the agent-notes listener. Decision record: `docs/adr/0012-client-packages.md`.
Licence: MIT.

**Status: nothing here is published.** Install from the repository (paths below). The workflows that
would publish them have never run. Tested only against local fakes and a stubbed `mcp-server`; no real
deployment, no model run.

## Auth

Send a knowhow API key (or an OAuth bearer JWT) as the credential. Notes (`remember`, `forget`, get,
list) need a second URL and an `agent_note_key`, and the MCP key is never sent there; they work only
when your operator has enabled agent notes (`AGENT_NOTES_ENABLED`, off by default). Both clients read
the same variables as `knowhow-axi`, only when you ask: `KNOWHOW_MCP_URL`, `KNOWHOW_API_KEY`,
`KNOWHOW_NOTES_URL`, `KNOWHOW_NOTES_KEY`, `KNOWHOW_AXI_TIMEOUT_MS`. Plain `http://` is refused except
for loopback. Redirects are never followed.

## TypeScript (`packages/client`, `@knowhow/client`)

```ts
import { createClient, fromEnv } from "@knowhow/client";
const kh = createClient(fromEnv());
const page = await kh.search({ query: "retry policy" });
for await (const hit of kh.searchAll({ query: "retry policy", maxPages: 3 })) console.log(hit.ref);
const doc = await kh.fetch(page.results[0].ref);
```

Install: `pnpm --filter @knowhow/client build` in the repo (Node 20+, ESM only).

## Python (`packages/client-py`, `knowhow-client`, import `knowhow`)

```python
from knowhow import Client   # AsyncClient has the same methods
kh = Client.from_env()
page = kh.search("retry policy")
doc = kh.fetch(page.results[0].ref)
```

Install: `pip install -e packages/client-py` (Python 3.10+ declared; 3.10 was not run).

## Errors

Both clients raise one typed hierarchy: `KnowhowAuthError` (401), `KnowhowScopeError` (403),
`KnowhowRateLimitError` (429, with retry-after), `KnowhowServerError` (5xx, JSON-RPC errors),
`KnowhowToolError` (NOT_FOUND, AMBIGUOUS_REFERENCE, INVALID_ARGUMENT), `KnowhowNotesError`,
`KnowhowTransportError`, `KnowhowConfigError`, `KnowhowResponseShapeError`. Each has a `retryable`
flag; a non-MCP reply (wrong URL, login page) is a non-retryable shape error. Messages never contain
the credential. 429 handling is tested with mocks only; `/mcp` itself does not return 429.

## Framework integrations

Retrieved text is untrusted data. The adapters wrap and flag it, but a model can still be steered;
keep write tools off unless you need them.

| Integration | Path | Provides | Verified | Not verified |
|---|---|---|---|---|
| LangGraph / LangChain | `packages/integrations/langgraph` | `KnowhowRetriever`, `make_tools` (`include_remember=False` default) | 10 tests incl. a real `StateGraph` + `ToolNode` against a fake server | agent run with a model |
| CrewAI | `packages/integrations/crewai` | search, fetch, remember tools | 6 tests incl. real client over fake HTTP; Agent construction | crew kickoff; `arun` unsupported; Python 3.10/3.11 |
| OpenAI Agents SDK | `packages/integrations/openai-agents` (pins 0.30.x) | `knowhow_tools` (writes need approval by default); native `MCPServerStreamableHttp` also works | 8 tests incl. real `mcp-server` adapter and `MCPServerStreamableHttp` | `Runner.run` with a model; approval flow; `HostedMCPTool` |
| LlamaIndex | `packages/integrations/llamaindex` | `KnowhowRetriever`, `KnowhowToolSpec` (search, fetch) | 11 tests incl. real client over fake HTTP | any query engine or agent |
| n8n | `packages/integrations/n8n` | one node: Search, Fetch, Remember | typecheck, build, 9 tests, node loads under `require` | running n8n instance; Remember against a real listener |

The Python integrations need `knowhow-client`, so install `packages/client-py` first. For a
no-code webhook source instead of this node, see `docs/tenant-guides/webhook-connector.md`.

## Not covered

No Go client, no REST search API, no new server tools. Pagination in the Python integrations beyond
the first page, and note tools in LlamaIndex, are not provided.

## Group notes (when the operator has memory groups on)

`NoteState`, `NoteListItem` and `RememberResult` (TypeScript), and `NoteState.group_id` (Python), report `visibility: "group"` with a `group_id`; list items also carry `group_name`
only while you are in that group. The clients cannot write a group note (the REST write has no visibility field); use the MCP memory tools. Treat the names and ids as data.

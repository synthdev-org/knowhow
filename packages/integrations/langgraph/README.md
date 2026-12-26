# knowhow-langgraph

A LangChain retriever and LangGraph-ready tools for a knowhow server, built on
[`knowhow-client`](../../client-py). Python 3.10+. Depends on `knowhow-client` and `langchain-core`
(`langgraph` is only needed to run the tools in a graph). It never calls a model.

```python
from knowhow import Client
from knowhow_langgraph import KnowhowRetriever, make_tools

with Client.from_env() as kh:   # KNOWHOW_MCP_URL, KNOWHOW_API_KEY, KNOWHOW_NOTES_URL, KNOWHOW_NOTES_KEY
    docs = KnowhowRetriever(client=kh, scopes=["project:payments"], limit=5).invoke("retry policy")
    tools = make_tools(kh, scopes=["project:payments"], repo="acme/payments")
    # knowhow_remember is opt-in: make_tools(..., include_remember=True)
    # tools -> ToolNode(tools) or langgraph.prebuilt.create_react_agent(model, tools)
```

- `KnowhowRetriever`: one `Document` per hit. `page_content` is the server preview (500 code points);
  `id` is the ref; `score`, `suggested_next`, `unverified`, `injection_suspected` etc. are in `metadata`.
  Async uses a worker thread over the sync client.
- `make_tools`: `knowhow_search`, `knowhow_fetch` (full text of a ref), and with `include_remember=True`
  `knowhow_remember` (off by default: an agent that reads untrusted text should not write to the shared KB; needs
  `notes_url`/`notes_key`; notes become searchable after async indexing, about 2 minutes).
  Client errors (auth, not found, rate limit) come back to the agent as tool messages.
- Retrieved text is untrusted data. Tool output is wrapped in an `UNTRUSTED DATA` envelope, the tool descriptions
  say so, and content of `injection_suspected` hits is withheld. The retriever prefixes flagged `page_content`
  with `[UNTRUSTED: ...]`; pass `drop_flagged=True` to drop those hits.

## Tests

```
uv venv .venv && uv pip install --python .venv/bin/python -e ../../client-py -e '.[dev]'
.venv/bin/python -m pytest
```

The tests run the real `ToolNode`/`StateGraph` and retriever against a local fake knowhow server. Verified with
`langchain-core` 1.9.6 and `langgraph` 1.3.6; the example above was run against that fake server
(`Client(mcp_url=..., api_key=...)` in place of `from_env()`).

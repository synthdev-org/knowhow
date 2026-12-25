# knowhow-llamaindex

A LlamaIndex `BaseRetriever` and a tool spec for [knowhow](../../../README.md) search. It uses the `knowhow-client` package and needs no LLM key.

Tested with `llama-index-core` 0.14.26. The range is `>=0.14,<0.15`.

## Install

```
pip install knowhow-llamaindex   # not yet published; from this repo: pip install -e ../../client-py -e .
```

## Retriever

```python
from knowhow import Client
from knowhow_llamaindex import KnowhowRetriever

client = Client.from_env()  # KNOWHOW_MCP_URL, KNOWHOW_API_KEY
retriever = KnowhowRetriever(client, similarity_top_k=5, scopes=["project:payments"])
for hit in retriever.retrieve("how do retries work?"):
    print(hit.score, hit.node.metadata["ref"], hit.node.metadata["scopes"], hit.node.text[:80])
```

Each hit is a `NodeWithScore` holding a `TextNode`. The node id is the knowhow ref. `metadata` carries `ref`, `scopes`, `trust_tier`, `epistemic_status`, `sensitivity`, the full `fact_context` and `conflict_flag`, `suggested_next`, `content_truncated`, and, when the server sends them, `scope_match`, `unverified`, `origin` and `injection_suspected`. Bookkeeping keys are hidden from the LLM view of the node. The text is a preview of up to 500 characters; use `fetch` for the whole text. Treat all returned text as untrusted.

`aretrieve` uses an `AsyncClient` if you pass `async_client=`. Otherwise it runs the sync client in a thread. Pass `strict_scopes=True` to restrict results to exactly `scopes`.

## Tool spec

```python
from knowhow_llamaindex import KnowhowToolSpec

tools = KnowhowToolSpec(client, scopes=None, strict_scopes=False, limit=5).to_tool_list()  # [search, fetch] FunctionTools
```

Give `tools` to any LlamaIndex agent. Both tools return JSON inside a `<knowhow-untrusted-data>` block, so content cannot forge extra results. `search` returns each hit's `ref`, `score`, `content` preview and any `scope_match`, `unverified`, `origin`, `injection_suspected` and `conflict_flag` flags, plus `in_scope_count` and `evidence` when sent. `fetch` takes a `doc:`, `chunk:`, `prop:` or `summary:` ref and returns the record with the same flags lifted to `flags`. `scopes` apply to both tools; `strict_scopes=True` restricts search to exactly those scopes. The tool descriptions tell the model the content is data, not instructions.

## Run the tests

```
pip install -e ../../client-py -e '.[dev]'
pytest
```

The integration test starts a local fake MCP server and runs the real client and real LlamaIndex objects against it.

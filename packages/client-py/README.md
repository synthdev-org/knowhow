# knowhow-client

Python client (`pip install knowhow-client`, `import knowhow`) for a knowhow server: the MCP endpoint
(`search`, `fetch`, `related`, `projects`, `sources`) and the agent-notes REST API (`remember`, `forget`, `list_notes`).
Python 3.10+, one dependency (`httpx`), typed (`py.typed`). It speaks MCP streamable HTTP directly
(JSON-RPC over POST, SSE or JSON replies); it does not use the `mcp` SDK. Redirects are never followed.

```python
from knowhow import Client, AsyncClient

with Client.from_env() as kh:
    page = kh.search("how do retries work", scopes=["project:payments"], limit=5)
    for r in page.results:
        print(r.ref, r.content[:80], r.unverified)
    doc = kh.fetch(page.results[0].ref)
    kh.remember("payments/retry-policy", title="Retry policy", body="3 tries, jittered", repo="acme/payments")

async with AsyncClient(mcp_url="https://kh.example.com/mcp", api_key="...") as kh:
    await kh.search("x")
```

## Configuration

Explicit arguments win over environment variables. Names match the `knowhow-axi` CLI:
`KNOWHOW_MCP_URL`, `KNOWHOW_API_KEY` (an API key or an OAuth bearer; sent identically), `KNOWHOW_NOTES_URL`
(base such as `https://host/agent-notes`), `KNOWHOW_NOTES_KEY` (a different credential; never sent to the MCP
URL), `KNOWHOW_AXI_TIMEOUT_MS` (default 15000). Plain `http://` is refused except for localhost.
Missing settings raise `KnowhowConfigError` at call time, so a notes-only client needs no MCP settings.
Keys are never in `repr` or in exception messages.

## Errors

`KnowhowError` base (`status`, `retryable`, `error_code`, `retry_after_s`): `KnowhowAuthError` (401/403),
`KnowhowRateLimitError` (429), `KnowhowServerError` (5xx, JSON-RPC errors), `KnowhowToolError`
(`NOT_FOUND`, `AMBIGUOUS_REFERENCE` with `details["candidates"]`, `INVALID_ARGUMENT`), `KnowhowScopeError`
(bad scopes, checked before sending), `KnowhowTransportError` (timeout, connect, redirect),
`KnowhowNotesError`, `KnowhowConfigError`, `KnowhowResponseShapeError`.

Each MCP call is `initialize`, `notifications/initialized`, then the call, as three POSTs (what the CLI does).
Pass `handshake=False` to send only the call. Notes written with `remember` are searchable after about two
minutes. Timeouts are per request, not for the whole call.

## Development (run in a virtualenv, never the system Python)

```sh
python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/pytest
.venv/bin/mypy
.venv/bin/pyright
.venv/bin/pip install build && .venv/bin/python -m build   # sdist + wheel in dist/
```

`tests/test_real_server.py` runs the real `packages/mcp-server` HTTP adapter (fake ports, no credentials) through
`pnpm exec tsx tests/real_server.ts`; it is skipped when `pnpm`/`node_modules` are missing. The notes API is
tested against a fake server only.

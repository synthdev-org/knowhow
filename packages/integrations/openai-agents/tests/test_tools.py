from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from agents.tool_context import ToolContext
from knowhow import AsyncClient, KnowhowToolError

from knowhow_openai_agents import knowhow_tools


async def call(tool: Any, args: dict[str, Any]) -> str:
    raw = json.dumps(args)
    ctx = ToolContext(None, tool_name=tool.name, tool_call_id="c1", tool_arguments=raw)
    return await tool.on_invoke_tool(ctx, raw)  # type: ignore[no-any-return]


class Fake:
    def __init__(self) -> None:
        self.calls: list[tuple[str, Any]] = []

    async def search(self, q: str, **kw: Any) -> dict[str, Any]:
        self.calls.append(("search", (q, kw)))
        return {"results": [], "has_more": False}

    async def fetch(self, ref: str) -> dict[str, Any]:
        raise KnowhowToolError("no such ref", error_code="NOT_FOUND")

    async def remember(self, key: str, **kw: Any) -> dict[str, Any]:
        self.calls.append(("remember", (key, kw)))
        return {"status": "accepted", "key": key}


def by_name(tools: list[Any]) -> dict[str, Any]:
    return {t.name: t for t in tools}


def test_notes_tools_only_when_asked() -> None:
    assert set(by_name(knowhow_tools(Fake()))) == {"knowhow_search", "knowhow_fetch", "knowhow_related"}  # type: ignore[arg-type]
    assert {"knowhow_remember", "knowhow_forget"} <= set(by_name(knowhow_tools(Fake(), notes=True)))  # type: ignore[arg-type]


async def test_search_passes_arguments_and_returns_json() -> None:
    f = Fake()
    t = by_name(knowhow_tools(f))  # type: ignore[arg-type]
    out = await call(t["knowhow_search"], {"query": "q", "scopes": ["project:a"], "limit": 3})
    assert json.loads(out) == {"results": [], "has_more": False}
    assert f.calls[0] == ("search", ("q", {"scopes": ["project:a"], "limit": 3, "cursor": None}))


async def test_knowhow_error_becomes_error_string() -> None:
    t = by_name(knowhow_tools(Fake()))  # type: ignore[arg-type]
    out = await call(t["knowhow_fetch"], {"ref": "doc:x"})
    assert out.startswith("error: ") and "no such ref" in out


async def test_remember_forwards_fields() -> None:
    f = Fake()
    t = by_name(knowhow_tools(f, notes=True))  # type: ignore[arg-type]
    await call(t["knowhow_remember"], {"key": "a/b", "title": "T", "body": "B", "tags": ["x"]})
    assert f.calls[0][1] == ("a/b", {"title": "T", "body": "B", "repo": None, "tags": ["x"]})


async def test_real_client_over_mock_transport_for_notes() -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(202, json={"status": "accepted", "key": "a/b"})

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    c = AsyncClient("http://localhost:1/mcp", "k", notes_url="http://localhost:2", notes_key="n", http=http)
    out = await call(by_name(knowhow_tools(c, notes=True))["knowhow_remember"],
                     {"key": "a/b", "title": "T", "body": "B"})
    assert json.loads(out)["status"] == "accepted"
    assert seen[0].method == "PUT" and seen[0].headers["authorization"] == "Bearer n"


def test_writes_need_approval_and_schemas_are_described() -> None:
    t = by_name(knowhow_tools(Fake(), notes=True))  # type: ignore[arg-type]
    assert t["knowhow_remember"].needs_approval and t["knowhow_forget"].needs_approval
    off = by_name(knowhow_tools(Fake(), notes=True, approve_writes=False))  # type: ignore[arg-type]
    assert not off["knowhow_forget"].needs_approval
    for name in ("knowhow_search", "knowhow_fetch", "knowhow_related"):
        assert "untrusted" in t[name].description.lower() and "injection_suspected" in t[name].description
    for tool in t.values():
        props = tool.params_json_schema["properties"]
        assert all(p.get("description") for p in props.values()), tool.name

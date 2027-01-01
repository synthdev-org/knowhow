from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import httpx
import pytest

from conftest import KEY, Mcp, amock, mock, sse, tool_error, tool_result
from knowhow import (
    AsyncClient, Client, KnowhowAuthError, KnowhowConfigError, KnowhowRateLimitError, KnowhowResponseShapeError,
    KnowhowScopeError, KnowhowServerError, KnowhowToolError, KnowhowTransportError,
)

URL = "https://kh.example.com/mcp"
SEARCH = {"results": [{"ref": "chunk:1", "content": "hi", "score": 0.5, "fact_context": None, "conflict_flag": None,
                       "content_truncated": False, "content_full_length": 2, "suggested_next": [
                           {"action": "fetch", "ref": "chunk:1", "reason": "r"}], "unverified": True,
                       "origin": "agent_note"}], "next_cursor": None, "has_more": False}


def client(handler: Mcp, **kw: object) -> Client:
    return Client(URL, KEY, http=mock(handler), **kw)  # type: ignore[arg-type]


def test_search_sends_handshake_headers_and_parses_sse() -> None:
    m = Mcp(lambda b, i: tool_result(SEARCH, i))
    r = client(m).search("q", scopes=["project:a"], limit=3, strict_scopes=True)
    assert [b["method"] for b in m.bodies] == ["initialize", "notifications/initialized", "tools/call"]
    h = m.seen[2].headers
    assert h["authorization"] == f"Bearer {KEY}" and h["accept"] == "application/json, text/event-stream"
    args = m.bodies[2]["params"]["arguments"]
    assert args == {"query": "q", "limit": 3, "query_context": {"scopes": ["project:a"], "scope_mode": "strict"}}
    assert r.results[0].origin == "agent_note" and r.results[0].suggested_next[0].action == "fetch"
    assert r.has_more is False and r.in_scope_count is None


def test_handshake_off_sends_only_the_call() -> None:
    m = Mcp(lambda b, i: tool_result(SEARCH, i))
    client(m, handshake=False).search("q")
    assert [b["method"] for b in m.bodies] == ["tools/call"]


def test_falls_back_to_text_content_and_accepts_plain_json() -> None:
    def on(b: dict[str, object], i: int) -> httpx.Response:
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": i, "result": {
            "content": [{"type": "text", "text": '{"results": [], "next_cursor": null, "has_more": false}'}]}})
    assert client(Mcp(on)).search("q").results == []


def test_skips_frames_for_other_ids() -> None:
    def on(b: dict[str, object], i: int) -> httpx.Response:
        body = ('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n'
                'event: message\ndata: {"jsonrpc":"2.0","id":%d,"result":{"structuredContent":{"results":[],'
                '"next_cursor":null,"has_more":false}}}\n\n' % i)
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body.encode())
    assert client(Mcp(on)).search("q").results == []


def test_fetch_kind_and_related() -> None:
    def on(b: dict[str, object], i: int) -> httpx.Response:
        if b["params"]["name"] == "knowhow_fetch":  # type: ignore[index]
            return tool_result({"ref": "doc:9", "title": None, "source": "s", "content": "full"}, i)
        return tool_result({"entity": {"ref": "entity:1", "name": "n", "type": "t"}, "related": [
            {"entity": {"ref": "entity:2", "name": "m", "type": "t"}, "rel": "uses", "weight": 1, "path_depth": 1,
             "fact_context": None}]}, i)
    c = client(Mcp(on))
    f = c.fetch("doc:9")
    assert (f.kind, f.content) == ("doc", "full")
    assert c.related("n", depth=2).related[0].rel == "uses"


def test_projects_resource() -> None:
    m = Mcp(lambda b, i: sse({"jsonrpc": "2.0", "id": i, "result": {"contents": [{"text": '{"status":"denied","reason":"insufficient_access_level"}'}]}}))
    p = client(m).projects()
    assert (p.status, p.reason, p.projects) == ("denied", "insufficient_access_level", [])
    assert m.bodies[2]["params"] == {"uri": "knowhow://projects"}


def test_sources_tool() -> None:
    wire = {"projects_enabled": True, "projects": [{"project": None, "enabled": True, "sources": []}],
            "totals": {"sources": 0, "documents": 0}, "truncated": False}
    m = Mcp(lambda b, i: tool_result(wire, i))
    r = client(m).sources()
    assert (r.projects_enabled, r.totals, r.truncated) == (True, {"sources": 0, "documents": 0}, False)
    assert m.bodies[2]["params"] == {"name": "knowhow_sources", "arguments": {}}


def test_sources_bad_shape() -> None:
    with pytest.raises(KnowhowResponseShapeError):
        client(Mcp(lambda b, i: tool_result({"projects": []}, i))).sources()


_GOOD_SOURCES = {"projects_enabled": False, "projects": [], "totals": {"sources": 0, "documents": 0}, "truncated": False}


@pytest.mark.parametrize("patch", [
    {"projects_enabled": None}, {"projects_enabled": "yes"}, {"projects_enabled": 1},
    {"projects": "x"}, {"projects": [1]}, {"projects": [None]}, {"totals": []}, {"truncated": "no"},
])
def test_sources_rejects_malformed_fields(patch: dict) -> None:  # type: ignore[type-arg]
    wire = {**_GOOD_SOURCES, **patch}
    with pytest.raises(KnowhowResponseShapeError):
        client(Mcp(lambda b, i: tool_result(wire, i))).sources()


def test_sources_rejects_missing_projects_enabled() -> None:
    wire = {k: v for k, v in _GOOD_SOURCES.items() if k != "projects_enabled"}
    with pytest.raises(KnowhowResponseShapeError):
        client(Mcp(lambda b, i: tool_result(wire, i))).sources()


def test_tool_errors() -> None:
    with pytest.raises(KnowhowToolError) as e:
        client(Mcp(lambda b, i: tool_error("AMBIGUOUS_REFERENCE", "many", i, candidates=[{"ref": "entity:1"}]))).related("x")
    assert e.value.error_code == "AMBIGUOUS_REFERENCE" and e.value.details["candidates"] == [{"ref": "entity:1"}]
    with pytest.raises(KnowhowScopeError):
        client(Mcp(lambda b, i: tool_error("INVALID_ARGUMENT", "bad scope tag", i))).search("q")


@pytest.mark.parametrize("scopes", [[" a"], [""], ["a\nb"], ["x"] * 21])
def test_invalid_scopes_rejected_before_any_request(scopes: list[str]) -> None:
    m = Mcp(lambda b, i: tool_result(SEARCH, i))
    with pytest.raises(KnowhowScopeError):
        client(m).search("q", scopes=scopes)
    assert m.seen == []


@pytest.mark.parametrize("status,body,exc", [
    (401, {"error": "unauthenticated"}, KnowhowAuthError),
    (403, {"error": "tenant_unusable"}, KnowhowAuthError),
    (404, {"error": "not_found"}, KnowhowConfigError),
    (429, {}, KnowhowRateLimitError),
    (500, {"error": "internal_error"}, KnowhowServerError),
])
def test_edge_status_mapping(status: int, body: dict[str, str], exc: type[Exception]) -> None:
    c = Client(URL, KEY, http=mock(lambda r: httpx.Response(status, json=body, headers={"retry-after": "7"})))
    with pytest.raises(exc) as e:
        c.search("q")
    assert KEY not in str(e.value) and KEY not in repr(c.config)
    if status == 429:
        assert e.value.retry_after_s == 7 and e.value.retryable  # type: ignore[attr-defined]
    if status == 401:
        assert str(e.value) == "unauthenticated"


def test_redirect_is_not_followed() -> None:
    seen: list[str] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(str(r.url))
        return httpx.Response(302, headers={"location": "http://evil.example/"})
    with pytest.raises(KnowhowTransportError, match="redirect"):
        Client(URL, KEY, http=httpx.Client(transport=httpx.MockTransport(h), follow_redirects=False)).search("q")
    assert seen == [URL]


def test_jsonrpc_error_and_bad_shapes() -> None:
    with pytest.raises(KnowhowServerError):
        client(Mcp(lambda b, i: sse({"jsonrpc": "2.0", "id": i, "error": {"code": -32603, "message": "boom"}}))).search("q")
    with pytest.raises(KnowhowResponseShapeError):
        client(Mcp(lambda b, i: sse({"jsonrpc": "2.0", "id": i, "result": {"content": []}}))).search("q")
    with pytest.raises(KnowhowResponseShapeError):
        client(Mcp(lambda b, i: httpx.Response(200, text="not json"))).search("q")


def test_timeout_maps_to_retryable_transport_error() -> None:
    def h(r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=r)
    with pytest.raises(KnowhowTransportError, match="timed out after 2000ms") as e:
        Client(URL, KEY, timeout_s=2, http=mock(h)).search("q")
    assert e.value.retryable


def test_search_all_follows_cursor() -> None:
    pages: Iterator[dict[str, Any]] = iter([{**SEARCH, "next_cursor": "c2", "has_more": True}, SEARCH])
    m = Mcp(lambda b, i: tool_result(next(pages), i))
    assert len(list(client(m).search_all("q"))) == 2
    assert m.bodies[-1]["params"]["arguments"]["cursor"] == "c2"


def test_missing_config_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    for v in ("KNOWHOW_MCP_URL", "KNOWHOW_API_KEY"):
        monkeypatch.delenv(v, raising=False)
    http = mock(lambda r: httpx.Response(200))
    with pytest.raises(KnowhowConfigError, match="KNOWHOW_MCP_URL"):
        Client(api_key=KEY, http=http).search("q")
    with pytest.raises(KnowhowConfigError, match="KNOWHOW_API_KEY"):
        Client(URL, http=http).search("q")


async def test_async_client_same_behaviour() -> None:
    m = Mcp(lambda b, i: tool_result(SEARCH, i))
    async with AsyncClient(URL, KEY, http=amock(m)) as c:
        r = await c.search("q")
        assert r.results[0].ref == "chunk:1"
        got = [x async for x in c.search_all("q")]
    assert len(got) == 1
    with pytest.raises(KnowhowAuthError):
        await AsyncClient(URL, KEY, http=amock(lambda r: httpx.Response(401, json={"error": "unauthenticated"}))).search("q")

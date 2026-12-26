from __future__ import annotations

import json
from typing import Any, Callable

import httpx

KEY = "k-secret-123"
NKEY = "n-secret-456"


def sse(msg: dict[str, Any]) -> httpx.Response:
    return httpx.Response(200, headers={"content-type": "text/event-stream"},
                          content=f"event: message\ndata: {json.dumps(msg)}\n\n".encode())


def tool_result(payload: dict[str, Any], rid: int, *, structured: bool = True) -> httpx.Response:
    res: dict[str, Any] = {"content": [{"type": "text", "text": json.dumps(payload)}]}
    if structured:
        res["structuredContent"] = payload
    return sse({"jsonrpc": "2.0", "id": rid, "result": res})


def tool_error(code: str, message: str, rid: int, **extra: Any) -> httpx.Response:
    body = json.dumps({"error_code": code, "message": message, **extra})
    return sse({"jsonrpc": "2.0", "id": rid, "result": {"isError": True, "content": [{"type": "text", "text": body}]}})


class Mcp:
    """Fake MCP endpoint: records bodies, answers initialize/notification, delegates tools/call to `on_call`."""

    def __init__(self, on_call: Callable[[dict[str, Any], int], httpx.Response]) -> None:
        """Keep the tool-call handler and start with empty request logs."""
        self.on_call = on_call
        self.seen: list[httpx.Request] = []
        self.bodies: list[dict[str, Any]] = []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.seen.append(req)
        body = json.loads(req.content)
        self.bodies.append(body)
        if body["method"] == "initialize":
            return sse({"jsonrpc": "2.0", "id": body["id"], "result": {"protocolVersion": "2025-03-26"}})
        if "id" not in body:
            return httpx.Response(202)
        return self.on_call(body, body["id"])


def mock(handler: Callable[[httpx.Request], httpx.Response]) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


def amock(handler: Callable[[httpx.Request], httpx.Response]) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))

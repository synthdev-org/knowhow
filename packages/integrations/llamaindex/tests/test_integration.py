"""Real knowhow Client (real HTTP, SSE replies) against a tiny local fake MCP server, driving real LlamaIndex objects."""
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from knowhow import AsyncClient, Client, KnowhowAuthError
from llama_index.core.tools import FunctionTool

from knowhow_llamaindex import KnowhowRetriever, KnowhowToolSpec

KEY = "test-key-not-real"
HIT = {"ref": "doc:1", "content": "deploys run on friday", "score": 0.7, "content_truncated": False,
       "content_full_length": 21, "suggested_next": [], "conflict_flag": None, "scope_match": "global",
       "fact_context": {"scopes": ["global"], "trust_tier": 1, "epistemic_status": "decided", "sensitivity": "internal"}}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a): ...

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.headers.get("Authorization") != f"Bearer {KEY}":
            return self._send(401, "application/json", json.dumps({"error": "unauthenticated"}))
        self.server.bodies.append(body)
        if "id" not in body:
            return self._send(202, "application/json", "")
        if body["method"] == "initialize":
            res = {"protocolVersion": "2025-03-26"}
        else:
            a, name = body["params"]["arguments"], body["params"]["name"]
            payload = {"results": [HIT], "next_cursor": None, "has_more": False} if name == "knowhow_search" \
                else {"ref": a["ref"], "title": None, "source": "x", "source_url": None, "content": "FULL TEXT",
                      "updated_at": "now", "conflict_flag": None}
            res = {"content": [{"type": "text", "text": json.dumps(payload)}], "structuredContent": payload}
        msg = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": res})
        self._send(200, "text/event-stream", f"event: message\ndata: {msg}\n\n")

    def _send(self, code, ctype, text):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.end_headers()
        self.wfile.write(text.encode())


@pytest.fixture
def server():
    s = HTTPServer(("127.0.0.1", 0), H)
    s.bodies = []
    threading.Thread(target=s.serve_forever, daemon=True).start()
    yield s
    s.shutdown()


def url(s):
    return f"http://127.0.0.1:{s.server_port}/mcp"


def test_retriever_and_tools(server):
    with Client(url(server), KEY) as c:
        [n] = KnowhowRetriever(c, similarity_top_k=4, scopes=["global"]).retrieve("when do we deploy")
        assert n.node.text == "deploys run on friday" and n.node.metadata["scope_match"] == "global"
        args = [b["params"]["arguments"] for b in server.bodies if b.get("method") == "tools/call"][0]
        assert args["limit"] == 4 and args["query_context"]["scopes"] == ["global"]
        tools = KnowhowToolSpec(c).to_tool_list()
        assert all(isinstance(t, FunctionTool) for t in tools)
        assert "doc:1" in tools[0].call(query="x").content
        assert "FULL TEXT" in tools[1].call(ref="doc:1").content


async def test_async_retriever(server):
    async with AsyncClient(url(server), KEY) as c:
        [n] = await KnowhowRetriever(async_client=c).aretrieve("q")
        assert n.score == 0.7


def test_auth_error_propagates(server):
    with Client(url(server), "wrong") as c, pytest.raises(KnowhowAuthError):
        KnowhowRetriever(c).retrieve("q")

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Iterator

import pytest

HIT = {"ref": "doc:00000000-0000-0000-0000-000000000001", "content": "Retries are 3, jittered.", "score": 0.9,
       "fact_context": None, "conflict_flag": None, "content_truncated": False, "content_full_length": 24,
       "suggested_next": []}


class Fake(BaseHTTPRequestHandler):
    calls: list[dict[str, Any]] = []

    def log_message(self, *a: Any) -> None:  # silence
        pass

    def _send(self, code: int, body: Any, ctype: str = "application/json") -> None:
        raw = (body if isinstance(body, str) else json.dumps(body)).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:  # MCP
        msg = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "id" not in msg:
            return self._send(202, "")
        if msg["method"] == "initialize":
            res: Any = {"protocolVersion": "2025-03-26"}
        else:
            p = msg["params"]
            Fake.calls.append(p)
            if p["name"] == "knowhow_search":
                res = {"structuredContent": {"results": [HIT], "next_cursor": None, "has_more": False},
                       "content": [{"type": "text", "text": "{}"}]}
            else:
                err = {"error_code": "NOT_FOUND", "message": "no such ref"}
                res = {"isError": True, "content": [{"type": "text", "text": json.dumps(err)}]}
        data = json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": res})
        self._send(200, f"event: message\ndata: {data}\n\n", "text/event-stream")

    def do_PUT(self) -> None:  # notes
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        Fake.calls.append({"note": self.path, "body": body})
        self._send(202, {"status": "accepted", "key": "k", "expected_searchable_within_s": 120})


@pytest.fixture
def server() -> Iterator[str]:
    Fake.calls = []
    s = HTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{s.server_port}"
    s.shutdown()

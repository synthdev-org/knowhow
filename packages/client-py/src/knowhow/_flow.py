"""Sans-IO protocol logic shared by Client and AsyncClient."""
# A flow is a generator that yields Req and receives Resp; the sync and async drivers only
# move bytes. This keeps the two clients identical by construction.

from __future__ import annotations

import json
import re
from collections.abc import Generator
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import quote, urlencode

from .config import Config
from .errors import (
    KnowhowAuthError, KnowhowConfigError, KnowhowError, KnowhowNotesError, KnowhowRateLimitError,
    KnowhowResponseShapeError, KnowhowScopeError, KnowhowServerError, KnowhowToolError,
    KnowhowTransportError,
)
from .models import Json

PROTOCOL_VERSION = "2025-03-26"
MAX_BODY = 256 * 1024


@dataclass
class Req:
    method: str
    url: str
    headers: dict[str, str]
    body: Json | None = None


@dataclass
class Resp:
    status: int
    headers: dict[str, str]  # lower-cased names
    text: str


Flow = Generator[Req, Resp, Any]


def _json(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return None


def _retry_after(resp: Resp, body: Any) -> float | None:
    ra = cast(Json, body).get("retry_after_s") if isinstance(body, dict) else None
    if isinstance(ra, (int, float)):
        return float(ra)
    try:
        return float(resp.headers.get("retry-after", ""))
    except ValueError:
        return None


def _edge_common(resp: Resp, d: Json, notes: bool) -> tuple[str, dict[str, Any]]:
    err = d.get("error")
    code = d.get("error_code") or (err if isinstance(err, str) else None)
    msg = str(d.get("message") or code or f"HTTP {resp.status}")
    common: dict[str, Any] = dict(status=resp.status, error_code=code if isinstance(code, str) else None,
                                  field=d.get("field"), suggested_next=d.get("suggested_next") if notes else None)
    return msg, common


def _edge_error(resp: Resp, notes: bool) -> KnowhowError:
    """Map a non-2xx HTTP response (edge layer, before any JSON-RPC / tool result)."""
    body = _json(resp.text)
    d = cast(Json, body) if isinstance(body, dict) else Json()
    msg, common = _edge_common(resp, d, notes)
    s = resp.status
    if 300 <= s < 400:
        return KnowhowTransportError("blocked a redirect", status=s)
    if s in (401, 403):
        return KnowhowAuthError(str(common["error_code"] or "unauthenticated"), **common)
    if s == 429:
        return KnowhowRateLimitError(msg, retryable=True, retry_after_s=_retry_after(resp, d), **common)
    if s == 404 and not notes:
        return KnowhowConfigError("not found: check the url path (expected .../mcp)", status=s)
    return _server_error(resp, d, msg, common, notes)


def _server_error(resp: Resp, d: Json, msg: str, common: dict[str, Any], notes: bool) -> KnowhowError:
    if resp.status >= 500:
        return KnowhowServerError(msg, retryable=resp.status in (502, 503, 504) or bool(d.get("retryable")),
                                  retry_after_s=_retry_after(resp, d), **common)
    return _notes_error(msg, d, common) if notes else KnowhowServerError(msg, **common)


def _notes_error(msg: str, d: Json, common: dict[str, Any]) -> KnowhowNotesError:
    known = ("error_code", "message", "field", "retryable", "retry_after_s", "suggested_next")
    extra = {k: v for k, v in d.items() if k not in known}
    return KnowhowNotesError(msg, retryable=bool(d.get("retryable")), details=extra, **common)


def _sse_candidates(text: str) -> list[Any]:
    out: list[Any] = []
    for frame in text.replace("\r\n", "\n").split("\n\n"):
        data = "\n".join(line[5:].lstrip(" ") for line in frame.split("\n") if line.startswith("data:"))
        if data:
            out.append(_json(data))
    return out


def _rpc_message(resp: Resp, rid: int) -> Json:
    """Extract the JSON-RPC message with id `rid` from an SSE or JSON body."""
    if "text/event-stream" in resp.headers.get("content-type", ""):
        candidates = _sse_candidates(resp.text)
    else:
        candidates = [_json(resp.text)]
    for c in candidates:
        for m in cast(Any, c) if isinstance(c, list) else [c]:
            if isinstance(m, dict) and cast(Json, m).get("id") == rid:
                return cast(Json, m)
    raise KnowhowResponseShapeError("no JSON-RPC response for the request", status=resp.status)


def _check_scopes(scopes: list[str]) -> None:
    if len(scopes) > 20:
        raise KnowhowScopeError("at most 20 scopes allowed", error_code="INVALID_ARGUMENT")
    for s in scopes:
        if (not s.strip() or s != s.strip() or len(s) > 100 or any(ord(c) < 32 or ord(c) == 127 for c in s)):
            raise KnowhowScopeError("invalid scope: must be 1-100 chars, no surrounding whitespace or control characters",
                                    error_code="INVALID_ARGUMENT")


def _first_text(content: Any) -> Any:
    if isinstance(content, list) and content and isinstance(content[0], dict):
        return content[0].get("text")  # type: ignore[reportUnknownMemberType]
    return None


def _tool_error(result: Json) -> KnowhowToolError:
    text = _first_text(result.get("content"))
    d = _json(text) if isinstance(text, str) else None
    if not isinstance(d, dict) or not isinstance(d.get("error_code"), str):  # type: ignore[reportUnknownMemberType]
        raise KnowhowResponseShapeError("tool error without an error_code")
    code: str = d["error_code"]  # type: ignore[reportUnknownVariableType]
    msg = str(d.get("message", code))  # type: ignore[reportUnknownMemberType]
    details = {k: v for k, v in d.items() if k not in ("error_code", "message")}  # type: ignore[reportUnknownVariableType]
    cls = KnowhowScopeError if code == "INVALID_ARGUMENT" and "scope" in msg.lower() else KnowhowToolError
    return cls(msg, error_code=code, details=details)  # type: ignore[reportUnknownArgumentType]


class Mcp:
    """MCP-over-HTTP flow builder."""

    def __init__(self, cfg: Config, handshake: bool) -> None:
        """Require mcp_url and api_key; build the fixed request headers."""
        if not cfg.mcp_url:
            raise KnowhowConfigError("mcp_url missing: pass mcp_url or set KNOWHOW_MCP_URL")
        if not cfg.api_key:
            raise KnowhowConfigError("api_key missing: pass api_key or set KNOWHOW_API_KEY")
        self.url = cfg.mcp_url
        self.handshake = handshake
        self.headers = {"Authorization": f"Bearer {cfg.api_key}", "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream"}
        self._id = 0

    def _post(self, body: Json) -> Req:
        return Req("POST", self.url, dict(self.headers), body)

    def request(self, method: str, params: Json) -> Flow:
        """Run initialize -> notifications/initialized -> `method`, as three POSTs (the CLI's flow)."""
        if self.handshake:
            r = yield self._post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                "protocolVersion": PROTOCOL_VERSION, "capabilities": {},
                "clientInfo": {"name": "knowhow-client", "version": "0.1.0"}}})
            self._unwrap(r, 0)
            yield self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self._id += 1
        r = yield self._post({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params})
        return self._unwrap(r, self._id)

    def _unwrap(self, resp: Resp, rid: int) -> Json:
        if not 200 <= resp.status < 300:
            raise _edge_error(resp, notes=False)
        msg = _rpc_message(resp, rid)
        err = msg.get("error")
        if isinstance(err, dict):
            raise KnowhowServerError(str(err.get("message", "JSON-RPC error")),  # type: ignore[reportUnknownMemberType]
                                     retryable=True, error_code=str(err.get("code")))  # type: ignore[reportUnknownMemberType]
        res = msg.get("result")
        if not isinstance(res, dict):
            raise KnowhowResponseShapeError("JSON-RPC response without a result object")
        return cast(Json, res)

    def tool(self, name: str, args: Json) -> Flow:
        result: Json = yield from self.request("tools/call", {"name": name, "arguments": args})
        if result.get("isError"):
            raise _tool_error(result)
        sc = result.get("structuredContent")
        if isinstance(sc, dict):
            return cast(Json, sc)
        content = result.get("content")
        if isinstance(content, list) and content and isinstance(content[0], dict):
            d = _json(content[0].get("text", ""))  # type: ignore[reportUnknownMemberType]
            if isinstance(d, dict):
                return cast(Json, d)
        raise KnowhowResponseShapeError("tool result has neither structuredContent nor JSON text")

    def read_resource(self, uri: str) -> Flow:
        result: Json = yield from self.request("resources/read", {"uri": uri})
        contents = result.get("contents")
        if isinstance(contents, list) and contents and isinstance(contents[0], dict):
            d = _json(contents[0].get("text", ""))  # type: ignore[reportUnknownMemberType]
            if isinstance(d, dict):
                return cast(Json, d)
        raise KnowhowResponseShapeError("resource has no JSON text content")


def query_context(scopes: list[str] | None, strict_scopes: bool, as_of: str | None, environment: str | None,
                  region: str | None, components: list[str] | None, include_superseded: bool | None,
                  include_expired: bool | None) -> Json | None:
    qc: Json = {}
    if scopes is not None:
        _check_scopes(scopes)
        qc["scopes"] = scopes
    if strict_scopes:
        if scopes is None:
            raise KnowhowScopeError("strict_scopes requires scopes", error_code="INVALID_ARGUMENT")
        qc["scope_mode"] = "strict"
    for k, v in (("as_of", as_of), ("environment", environment), ("region", region), ("components", components),
                 ("include_superseded", include_superseded), ("include_expired", include_expired)):
        if v is not None:
            qc[k] = v
    return qc or None


def clean(d: Json) -> Json:
    return {k: v for k, v in d.items() if v is not None}


_KEY_RE = re.compile(r"[a-z0-9][a-z0-9._/-]{0,199}")


def valid_key(key: str) -> bool:
    return _KEY_RE.fullmatch(key) is not None and ".." not in key and "//" not in key and not key.endswith("/")


def req_str(d: Json, name: str, what: str) -> str:
    v = d.get(name)
    if not isinstance(v, str):
        raise KnowhowResponseShapeError(f"{what}: missing {name}")
    return v


class Notes:
    """Agent-notes REST flow builder."""

    def __init__(self, cfg: Config) -> None:
        """Require notes_url and notes_key."""
        if not cfg.notes_url:
            raise KnowhowConfigError("notes_url missing: pass notes_url or set KNOWHOW_NOTES_URL")
        if not cfg.notes_key:
            raise KnowhowConfigError("notes_key missing: pass notes_key or set KNOWHOW_NOTES_KEY")
        self.base = cfg.notes_url + "/v1/notes"
        self.headers = {"Authorization": f"Bearer {cfg.notes_key}", "Accept": "application/json"}

    def call(self, method: str, key: str | None = None, query: dict[str, str] | None = None,
             body: Json | None = None, ok: int = 200) -> Flow:
        url = self.base
        if key is not None:
            if not valid_key(key):
                raise KnowhowConfigError("invalid note key: must match ^[a-z0-9][a-z0-9._/-]{0,199}$ "
                                         "with no '..', '//' or trailing '/'")
            url += "/" + quote(key, safe="")
        if query:
            url += "?" + urlencode(query)
        headers = dict(self.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        resp: Resp = yield Req(method, url, headers, body)
        if len(resp.text) > MAX_BODY:
            raise KnowhowResponseShapeError("response too large")
        if resp.status != ok:
            if 200 <= resp.status < 300:
                raise KnowhowResponseShapeError(f"unexpected status {resp.status}")
            raise _edge_error(resp, notes=True)
        d = _json(resp.text)
        if not isinstance(d, dict):
            raise KnowhowResponseShapeError("notes response is not a JSON object")
        return cast(Json, d)

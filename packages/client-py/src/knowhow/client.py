from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from types import TracebackType
from typing import Any

import httpx

from . import _flow
from ._flow import Flow, Req, Resp, clean
from .config import Config
from .errors import KnowhowResponseShapeError, KnowhowTransportError
from .models import (
    FetchResponse, ForgetAllAccepted, Json, NoteAccepted, NoteState, NotesPage, ProjectsResource, RelatedResponse, SearchResponse,
    SourcesResponse,
)


def _map_transport(e: httpx.HTTPError, timeout_s: float) -> KnowhowTransportError:
    if isinstance(e, httpx.TimeoutException):
        return KnowhowTransportError(f"timed out after {int(timeout_s * 1000)}ms", retryable=True)
    if isinstance(e, httpx.ConnectError):
        return KnowhowTransportError("connection failed", retryable=True)
    return KnowhowTransportError(f"transport failure: {type(e).__name__}", retryable=True)


def _resp(r: httpx.Response) -> Resp:
    return Resp(r.status_code, {k.lower(): v for k, v in r.headers.items()}, r.text)


class _Base:
    """Shared config and I/O-free flow builders."""

    def __init__(  # lizard forgives: mirrors the public Client constructor
            self, mcp_url: str | None, api_key: str | None, notes_url: str | None, notes_key: str | None,
            timeout_s: float | None, handshake: bool, config: Config | None) -> None:
        if config is None:
            env = Config.from_env()
            config = Config(mcp_url or env.mcp_url, api_key or env.api_key, notes_url or env.notes_url,
                            notes_key or env.notes_key, timeout_s or env.timeout_s)
        self.config = config
        self._handshake = handshake

    def _mcp(self) -> _flow.Mcp:
        return _flow.Mcp(self.config, self._handshake)

    # Flow builders: shared, I/O-free; the subclasses only run them.
    def _f_search(  # lizard forgives: mirrors the public search() keywords
            self, query: str, *, scopes: list[str] | None, strict_scopes: bool, limit: int | None,
            cursor: str | None, include_related: bool | None, full_context: bool | None,
            as_of: str | None, environment: str | None, region: str | None, components: list[str] | None,
            include_superseded: bool | None, include_expired: bool | None) -> Flow:
        qc = _flow.query_context(scopes, strict_scopes, as_of, environment, region, components,
                                 include_superseded, include_expired)
        args = clean({"query": query, "query_context": qc, "include_related": include_related, "limit": limit,
                      "cursor": cursor, "full_context": full_context})
        d = yield from self._mcp().tool("knowhow_search", args)
        return SearchResponse.from_wire(d)

    def _f_fetch(self, ref: str, as_of: str | None, scopes: list[str] | None) -> Flow:
        qc = _flow.query_context(scopes, False, as_of, None, None, None, None, None)
        d = yield from self._mcp().tool("knowhow_fetch", clean({"ref": ref, "query_context": qc}))
        return FetchResponse.from_wire(d)

    def _f_related(self, entity_ref: str, entity_type: str | None, depth: int | None,
            rel_filter: list[str] | None, full_context: bool | None) -> Flow:
        d = yield from self._mcp().tool("knowhow_related", clean({
            "entity_ref": entity_ref, "entity_type": entity_type, "depth": depth, "rel_filter": rel_filter,
            "full_context": full_context}))
        return RelatedResponse.from_wire(d)

    def _f_sources(self) -> Flow:
        d = yield from self._mcp().tool("knowhow_sources", {})
        return SourcesResponse.from_wire(d)

    def _f_projects(self) -> Flow:
        d = yield from self._mcp().read_resource("knowhow://projects")
        st = d.get("status")
        if not isinstance(st, str):
            raise KnowhowResponseShapeError("projects resource without status")
        return ProjectsResource(st, d.get("projects", []), bool(d.get("truncated", False)), d.get("reason"))

    def _notes(self) -> _flow.Notes:
        return _flow.Notes(self.config)

    def _f_remember(  # lizard forgives: mirrors the public remember() keywords
            self, key: str, title: str, body: str, repo: str | None, tags: list[str] | None,
            paths: list[str] | None, commit: str | None, disputes: list[str] | None) -> Flow:
        payload = clean({"title": title, "body": body, "repo": repo, "tags": tags, "paths": paths,
                         "commit": commit, "disputes": disputes})
        d = yield from self._notes().call("PUT", key, body=payload, ok=202)
        return NoteAccepted(_flow.req_str(d, "status", "note"), str(d.get("key", key)), d.get("expected_searchable_within_s"),
                            d.get("visibility_floor"), d.get("next", []), d.get("visibility"))

    def _f_forget(self, key: str) -> Flow:
        d = yield from self._notes().call("DELETE", key, ok=202)
        return NoteAccepted(_flow.req_str(d, "status", "note"), str(d.get("key", key)))

    def _f_forget_all(self) -> Flow:
        d = yield from self._notes().call("DELETE", query={"confirm": "true"}, ok=202)
        requested, dropped = d.get("requested"), d.get("pending_dropped")
        if not isinstance(requested, int) or not isinstance(dropped, int):
            raise KnowhowResponseShapeError("forget-all: missing requested/pending_dropped")
        return ForgetAllAccepted(_flow.req_str(d, "status", "forget-all"), requested, dropped,
                                 d.get("remaining") is True, d.get("retry_after_s"))

    def _f_note(self, key: str) -> Flow:
        d = yield from self._notes().call("GET", key)
        return NoteState(str(d.get("key", key)), _flow.req_str(d, "state", "note"), d.get("title"), d.get("updated_at"),
                         d.get("reason"), d.get("visibility"), d.get("group_id"))

    def _f_list(self, scope: str, limit: int | None, cursor: str | None) -> Flow:
        q = {k: str(v) for k, v in (("scope", scope), ("limit", limit), ("cursor", cursor)) if v is not None}
        d = yield from self._notes().call("GET", query=q)
        try:
            return NotesPage(d["count_total"], d["count_mine"], d["cap_tenant"], d["cap_author"], d["items"],
                             d["has_more"], d.get("cursor"), d.get("visibility_floor"), d.get("suggested_next"))
        except KeyError as e:
            raise KnowhowResponseShapeError(f"notes list: missing {e.args[0]}") from None


_SEARCH_KW = ("scopes", "strict_scopes", "limit", "cursor", "include_related", "full_context", "as_of",
              "environment", "region", "components", "include_superseded", "include_expired")


class Client(_Base):
    """Synchronous client. Use as a context manager or call close()."""

    def __init__(  # lizard forgives: public constructor, keyword-only options
            self, mcp_url: str | None = None, api_key: str | None = None, *, notes_url: str | None = None,
            notes_key: str | None = None, timeout_s: float | None = None, handshake: bool = True,
            config: Config | None = None, http: httpx.Client | None = None) -> None:
        """Build the config (explicit args override env) and the HTTP client."""
        super().__init__(mcp_url, api_key, notes_url, notes_key, timeout_s, handshake, config)
        self._owns = http is None
        # follow_redirects=False: a 3xx must surface as an error, never be followed with the bearer attached.
        self._http = http or httpx.Client(timeout=self.config.timeout_s, follow_redirects=False)

    @classmethod
    def from_env(cls, **kw: Any) -> "Client":
        return cls(config=Config.from_env(), **kw)

    def __enter__(self) -> "Client":
        """Return self for use as a context manager."""
        return self

    def __exit__(self, *a: type[BaseException] | BaseException | TracebackType | None) -> None:
        """Close the client on leaving the context."""
        self.close()

    def close(self) -> None:
        if self._owns:
            self._http.close()

    def _run(self, flow: Flow) -> Any:
        try:
            req = next(flow)
            while True:
                req = flow.send(self._send(req))
        except StopIteration as stop:
            return stop.value

    def _send(self, req: Req) -> Resp:
        try:
            return _resp(self._http.request(req.method, req.url, headers=req.headers, json=req.body,
                                            timeout=self.config.timeout_s))
        except httpx.HTTPError as e:
            raise _map_transport(e, self.config.timeout_s) from None

    def search(  # lizard forgives: public keyword-only query options
            self, query: str, *, scopes: list[str] | None = None, strict_scopes: bool = False,
            limit: int | None = None, cursor: str | None = None, include_related: bool | None = None,
            full_context: bool | None = None, as_of: str | None = None, environment: str | None = None,
            region: str | None = None, components: list[str] | None = None,
            include_superseded: bool | None = None, include_expired: bool | None = None) -> SearchResponse:
        return self._run(self._f_search(query, **{k: v for k, v in locals().items() if k in _SEARCH_KW}))  # type: ignore[no-any-return]

    def search_all(self, query: str, *, max_pages: int = 10, **kw: Any) -> Iterator[Any]:
        """Yield results across pages by following next_cursor."""
        cursor: str | None = None
        for _ in range(max_pages):
            page = self.search(query, cursor=cursor, **kw)
            yield from page.results
            if not page.next_cursor:
                return
            cursor = page.next_cursor

    def fetch(self, ref: str, *, scopes: list[str] | None = None, as_of: str | None = None) -> FetchResponse:
        return self._run(self._f_fetch(ref, as_of, scopes))  # type: ignore[no-any-return]

    def related(self, entity_ref: str, *, entity_type: str | None = None, depth: int | None = None,
            rel_filter: list[str] | None = None, full_context: bool | None = None) -> RelatedResponse:
        return self._run(self._f_related(entity_ref, entity_type, depth, rel_filter, full_context))  # type: ignore[no-any-return]

    def projects(self) -> ProjectsResource:
        return self._run(self._f_projects())  # type: ignore[no-any-return]

    def sources(self) -> SourcesResponse:
        return self._run(self._f_sources())  # type: ignore[no-any-return]

    def remember(  # lizard forgives: public keyword-only note fields
            self, key: str, *, title: str, body: str, repo: str | None = None, tags: list[str] | None = None,
            paths: list[str] | None = None, commit: str | None = None,
            disputes: list[str] | None = None) -> NoteAccepted:
        return self._run(self._f_remember(key, title, body, repo, tags, paths, commit, disputes))  # type: ignore[no-any-return]

    def forget(self, key: str) -> NoteAccepted:
        return self._run(self._f_forget(key))  # type: ignore[no-any-return]

    def forget_all(self) -> ForgetAllAccepted:
        """Forget every note you own (never anyone else's). Accepted, not yet gone; repeat while `remaining`."""
        return self._run(self._f_forget_all())  # type: ignore[no-any-return]

    def get_note(self, key: str) -> NoteState:
        return self._run(self._f_note(key))  # type: ignore[no-any-return]

    def list_notes(self, *, scope: str = "mine", limit: int | None = None, cursor: str | None = None) -> NotesPage:
        return self._run(self._f_list(scope, limit, cursor))  # type: ignore[no-any-return]


class AsyncClient(_Base):
    """Asyncio client; same surface as Client with awaitable methods."""

    def __init__(  # lizard forgives: public constructor, keyword-only options
            self, mcp_url: str | None = None, api_key: str | None = None, *, notes_url: str | None = None,
            notes_key: str | None = None, timeout_s: float | None = None, handshake: bool = True,
            config: Config | None = None, http: httpx.AsyncClient | None = None) -> None:
        """Build the config (explicit args override env) and the HTTP client."""
        super().__init__(mcp_url, api_key, notes_url, notes_key, timeout_s, handshake, config)
        self._owns = http is None
        self._http = http or httpx.AsyncClient(timeout=self.config.timeout_s, follow_redirects=False)

    @classmethod
    def from_env(cls, **kw: Any) -> "AsyncClient":
        return cls(config=Config.from_env(), **kw)

    async def __aenter__(self) -> "AsyncClient":
        """Return self for use as an async context manager."""
        return self

    async def __aexit__(self, *a: type[BaseException] | BaseException | TracebackType | None) -> None:
        """Close the client on leaving the async context."""
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns:
            await self._http.aclose()

    async def _run(self, flow: Flow) -> Any:
        try:
            req = next(flow)
            while True:
                req = flow.send(await self._send(req))
        except StopIteration as stop:
            return stop.value

    async def _send(self, req: Req) -> Resp:
        try:
            return _resp(await self._http.request(req.method, req.url, headers=req.headers, json=req.body,
                                                  timeout=self.config.timeout_s))
        except httpx.HTTPError as e:
            raise _map_transport(e, self.config.timeout_s) from None

    async def search(  # lizard forgives: public keyword-only query options
            self, query: str, *, scopes: list[str] | None = None, strict_scopes: bool = False,
            limit: int | None = None, cursor: str | None = None, include_related: bool | None = None,
            full_context: bool | None = None, as_of: str | None = None, environment: str | None = None,
            region: str | None = None, components: list[str] | None = None,
            include_superseded: bool | None = None,
            include_expired: bool | None = None) -> SearchResponse:
        return await self._run(self._f_search(query, **{k: v for k, v in locals().items() if k in _SEARCH_KW}))  # type: ignore[no-any-return]

    async def search_all(self, query: str, *, max_pages: int = 10, **kw: Any) -> AsyncIterator[Any]:
        cursor: str | None = None
        for _ in range(max_pages):
            page = await self.search(query, cursor=cursor, **kw)
            for r in page.results:
                yield r
            if not page.next_cursor:
                return
            cursor = page.next_cursor

    async def fetch(self, ref: str, *, scopes: list[str] | None = None, as_of: str | None = None) -> FetchResponse:
        return await self._run(self._f_fetch(ref, as_of, scopes))  # type: ignore[no-any-return]

    async def related(self, entity_ref: str, *, entity_type: str | None = None, depth: int | None = None,
            rel_filter: list[str] | None = None, full_context: bool | None = None) -> RelatedResponse:
        return await self._run(self._f_related(entity_ref, entity_type, depth, rel_filter, full_context))  # type: ignore[no-any-return]

    async def projects(self) -> ProjectsResource:
        return await self._run(self._f_projects())  # type: ignore[no-any-return]

    async def sources(self) -> SourcesResponse:
        return await self._run(self._f_sources())  # type: ignore[no-any-return]

    async def remember(  # lizard forgives: public keyword-only note fields
            self, key: str, *, title: str, body: str, repo: str | None = None,
            tags: list[str] | None = None, paths: list[str] | None = None, commit: str | None = None,
            disputes: list[str] | None = None) -> NoteAccepted:
        return await self._run(self._f_remember(key, title, body, repo, tags, paths, commit, disputes))  # type: ignore[no-any-return]

    async def forget(self, key: str) -> NoteAccepted:
        return await self._run(self._f_forget(key))  # type: ignore[no-any-return]

    async def forget_all(self) -> ForgetAllAccepted:
        return await self._run(self._f_forget_all())  # type: ignore[no-any-return]

    async def get_note(self, key: str) -> NoteState:
        return await self._run(self._f_note(key))  # type: ignore[no-any-return]

    async def list_notes(self, *, scope: str = "mine", limit: int | None = None,
            cursor: str | None = None) -> NotesPage:
        return await self._run(self._f_list(scope, limit, cursor))  # type: ignore[no-any-return]


__all__ = ["Client", "AsyncClient", "Json"]

"""Typed results mirroring the wire contract. Optional wire fields are None when absent."""
# fact_context is passed through as a plain dict: its enum values live in the server's
# search domain and are deliberately not duplicated here.

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, cast

from .errors import KnowhowResponseShapeError

Json = dict[str, Any]


def _obj(v: Any, what: str) -> Json:
    if not isinstance(v, dict):
        raise KnowhowResponseShapeError(f"{what}: expected an object")
    return cast(Json, v)


def _list(v: Any, what: str) -> list[Any]:
    if not isinstance(v, list):
        raise KnowhowResponseShapeError(f"{what}: expected an array")
    return cast(list[Any], v)  # type: ignore[redundant-cast]


@dataclass(frozen=True)
class SuggestedNext:
    action: str
    ref: str
    reason: str


@dataclass(frozen=True)
class SearchResult:
    ref: str
    content: str
    score: float
    fact_context: Json | None
    conflict_flag: Json | None
    content_truncated: bool
    content_full_length: int
    suggested_next: list[SuggestedNext]
    related_entities: list[Json] | None = None
    unverified: bool | None = None
    origin: str | None = None
    scope_match: str | None = None
    injection_suspected: bool | None = None

    @classmethod
    def from_wire(cls, w: Any) -> SearchResult:
        d = _obj(w, "search result")
        try:
            return cls(
                ref=d["ref"], content=d["content"], score=d["score"],
                fact_context=d.get("fact_context"), conflict_flag=d.get("conflict_flag"),
                content_truncated=d.get("content_truncated", False),
                content_full_length=d.get("content_full_length", len(d["content"])),
                suggested_next=[SuggestedNext(s["action"], s["ref"], s.get("reason", ""))
                                for s in _list(d.get("suggested_next", []), "suggested_next")],
                related_entities=d.get("related_entities"), unverified=d.get("unverified"),
                origin=d.get("origin"), scope_match=d.get("scope_match"),
                injection_suspected=d.get("injection_suspected"),
            )
        except KeyError as e:
            raise KnowhowResponseShapeError(f"search result: missing {e.args[0]}") from None


@dataclass(frozen=True)
class SearchResponse:
    results: list[SearchResult]
    next_cursor: str | None
    has_more: bool
    in_scope_count: int | None = None
    evidence: Json | None = None

    @classmethod
    def from_wire(cls, w: Any) -> SearchResponse:
        d = _obj(w, "search response")
        cur = d.get("next_cursor")
        return cls(
            results=[SearchResult.from_wire(r) for r in _list(d.get("results"), "results")],
            next_cursor=cur, has_more=d.get("has_more", cur is not None),
            in_scope_count=d.get("in_scope_count"), evidence=d.get("evidence"),
        )


@dataclass(frozen=True)
class FetchResponse:
    """Discriminated by `kind` (the ref prefix: doc, chunk, prop, summary); all wire fields in `data`."""

    kind: str
    ref: str
    content: str
    data: Json

    @classmethod
    def from_wire(cls, w: Any) -> FetchResponse:
        d = _obj(w, "fetch response")
        ref, content = d.get("ref"), d.get("content")
        if not isinstance(ref, str) or ":" not in ref or not isinstance(content, str):
            raise KnowhowResponseShapeError("fetch response: missing ref/content")
        return cls(ref.split(":", 1)[0], ref, content, d)


@dataclass(frozen=True)
class RelatedEdge:
    entity: Json
    rel: str
    weight: float
    path_depth: int
    fact_context: Json | None


@dataclass(frozen=True)
class RelatedResponse:
    entity: Json
    related: list[RelatedEdge]

    @classmethod
    def from_wire(cls, w: Any) -> RelatedResponse:
        d = _obj(w, "related response")
        try:
            edges = [RelatedEdge(e["entity"], e["rel"], e["weight"], e["path_depth"], e.get("fact_context"))
                     for e in _list(d.get("related"), "related")]
            return cls(d["entity"], edges)
        except KeyError as e:
            raise KnowhowResponseShapeError(f"related response: missing {e.args[0]}") from None


@dataclass(frozen=True)
class ProjectsResource:
    """status 'ok' | 'unavailable' | 'denied'. unavailable/denied is NOT 'no projects'."""

    status: str
    projects: list[Json] = field(default_factory=lambda: [])
    truncated: bool = False
    reason: str | None = None
    visibility: str | None = None


@dataclass(frozen=True)
class SourcesResponse:
    """What is indexed for the caller (knowhow_sources). A project of None groups sources no project owns."""

    projects_enabled: bool
    projects: list[Json]
    totals: Json
    truncated: bool

    @classmethod
    def from_wire(cls, w: Any) -> SourcesResponse:
        d = _obj(w, "sources response")
        totals = d.get("totals")
        enabled = d.get("projects_enabled")
        if not isinstance(totals, dict) or not isinstance(d.get("truncated"), bool) or not isinstance(enabled, bool):
            raise KnowhowResponseShapeError("sources response: missing projects_enabled/totals/truncated")
        projects = _list(d.get("projects"), "projects")
        for p in projects:
            _obj(p, "sources response project")
        return cls(enabled, projects, totals, d["truncated"])


@dataclass(frozen=True)
class NoteAccepted:
    status: str
    key: str
    expected_searchable_within_s: int | None = None
    visibility_floor: str | None = None
    next: list[str] = field(default_factory=lambda: [])
    visibility: str | None = None


@dataclass(frozen=True)
class ForgetAllAccepted:
    """Accepted, not yet gone: `remaining` means call forget_all again to finish."""

    status: str
    requested: int
    pending_dropped: int
    remaining: bool = False
    retry_after_s: int | None = None


@dataclass(frozen=True)
class NoteState:
    key: str
    state: str  # indexed | pending | parked | absent
    title: str | None = None
    updated_at: str | None = None
    reason: str | None = None
    visibility: str | None = None
    group_id: str | None = None  # set iff visibility == "group"


@dataclass(frozen=True)
class NotesPage:
    count_total: int
    count_mine: int
    cap_tenant: int
    cap_author: int
    items: list[Json]
    has_more: bool
    cursor: str | None = None
    visibility_floor: str | None = None
    suggested_next: list[str] | None = None

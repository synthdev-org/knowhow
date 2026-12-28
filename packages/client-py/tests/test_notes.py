from __future__ import annotations

import json

import httpx
import pytest

from conftest import NKEY, mock
from knowhow import (
    AsyncClient, Client, KnowhowAuthError, KnowhowConfigError, KnowhowNotesError, KnowhowRateLimitError,
    KnowhowResponseShapeError, KnowhowServerError,
)

BASE = "https://kh.example.com/agent-notes"


def notes(handler: object) -> Client:
    return Client(notes_url=BASE, notes_key=NKEY, http=mock(handler))  # type: ignore[arg-type]


def test_remember_puts_encoded_key_and_drops_none_fields() -> None:
    seen: list[httpx.Request] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return httpx.Response(202, json={"status": "accepted", "key": "payments/retry-policy",
                                         "expected_searchable_within_s": 120, "visibility_floor": "internal", "next": ["x"]})
    a = notes(h).remember("payments/retry-policy", title="T", body="B", repo="acme/payments", tags=["a"])
    r = seen[0]
    assert (r.method, str(r.url)) == ("PUT", f"{BASE}/v1/notes/payments%2Fretry-policy")
    assert json.loads(r.content) == {"title": "T", "body": "B", "repo": "acme/payments", "tags": ["a"]}
    assert r.headers["authorization"] == f"Bearer {NKEY}" and r.headers["content-type"] == "application/json"
    assert (a.status, a.expected_searchable_within_s, a.next) == ("accepted", 120, ["x"])


def test_forget_all_deletes_collection_with_confirm_and_parses_ack() -> None:
    seen: list[httpx.Request] = []

    def h(r: httpx.Request) -> httpx.Response:
        seen.append(r)
        return httpx.Response(202, json={"status": "accepted", "requested": 2, "pending_dropped": 1, "remaining": True, "retry_after_s": 5})
    a = notes(h).forget_all()
    assert (seen[0].method, str(seen[0].url)) == ("DELETE", f"{BASE}/v1/notes?confirm=true")
    assert (a.status, a.requested, a.pending_dropped, a.remaining, a.retry_after_s) == ("accepted", 2, 1, True, 5)


def test_forget_all_rejects_a_malformed_ack_and_maps_400() -> None:
    with pytest.raises(KnowhowResponseShapeError):
        notes(lambda r: httpx.Response(202, json={"status": "accepted"})).forget_all()
    with pytest.raises(KnowhowNotesError) as e:
        notes(lambda r: httpx.Response(400, json={"error_code": "confirm_required", "message": "m", "field": "confirm"})).forget_all()
    assert e.value.error_code == "confirm_required"


def test_list_and_get() -> None:
    def h(r: httpx.Request) -> httpx.Response:
        if r.url.path.endswith("/v1/notes"):
            assert dict(r.url.params) == {"scope": "team", "limit": "5", "cursor": "abc"}
            return httpx.Response(200, json={"count_total": 1, "count_mine": 1, "cap_tenant": 9, "cap_author": 3, "items": [
                {"id": "i", "key": "k", "title": "t", "author": "a", "updated_at": "u"}], "has_more": False,
                "visibility_floor": "internal"})
        return httpx.Response(200, json={"key": "k", "state": "parked", "reason": "why"})
    c = notes(h)
    p = c.list_notes(scope="team", limit=5, cursor="abc")
    assert (p.count_total, p.items[0]["key"], p.cursor) == (1, "k", None)
    assert c.get_note("k").state == "parked"


@pytest.mark.parametrize("status,body,exc", [
    (401, {"error_code": "unauthenticated", "message": "m", "retryable": False}, KnowhowAuthError),
    (429, {"error_code": "rate_limited", "message": "m", "retryable": True, "retry_after_s": 3}, KnowhowRateLimitError),
    (503, {"error_code": "unavailable", "message": "m", "retryable": True}, KnowhowServerError),
    (422, {"error_code": "possible_secret", "message": "looks like a secret", "field": "body", "retryable": False,
           "pattern": "aws"}, KnowhowNotesError),
])
def test_notes_error_mapping(status: int, body: dict[str, object], exc: type[Exception]) -> None:
    with pytest.raises(exc) as e:
        notes(lambda r: httpx.Response(status, json=body)).remember("k", title="t", body="b")
    err: KnowhowNotesError = e.value  # type: ignore[assignment]
    assert err.status == status and NKEY not in str(err)
    if status == 422:
        assert (err.error_code, err.field, err.details) == ("possible_secret", "body", {"pattern": "aws"})
    if status == 429:
        assert err.retry_after_s == 3


def test_notes_404_is_notes_error_not_config_error_and_disabled_connect_is_transport() -> None:
    with pytest.raises(KnowhowNotesError):
        notes(lambda r: httpx.Response(404, json={"error_code": "not_found", "message": "m"})).forget("k")

    def refuse(r: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")
    from knowhow import KnowhowTransportError
    with pytest.raises(KnowhowTransportError):
        notes(refuse).forget("k")


def test_notes_requires_own_url_and_key(monkeypatch: pytest.MonkeyPatch) -> None:
    for v in ("KNOWHOW_NOTES_URL", "KNOWHOW_NOTES_KEY"):
        monkeypatch.delenv(v, raising=False)
    http = mock(lambda r: httpx.Response(200))
    with pytest.raises(KnowhowConfigError, match="KNOWHOW_NOTES_URL"):
        Client("https://h/mcp", "k", http=http).forget("k")
    with pytest.raises(KnowhowConfigError, match="KNOWHOW_NOTES_KEY"):
        Client(notes_url=BASE, http=http).forget("k")


async def test_async_remember_and_list() -> None:
    def h(r: httpx.Request) -> httpx.Response:
        if r.method == "PUT":
            return httpx.Response(202, json={"status": "accepted", "key": "k"})
        return httpx.Response(200, json={"count_total": 0, "count_mine": 0, "cap_tenant": 1, "cap_author": 1, "items": [],
                                         "has_more": False, "suggested_next": ["remember"]})
    async with AsyncClient(notes_url=BASE, notes_key=NKEY, http=httpx.AsyncClient(transport=httpx.MockTransport(h))) as c:
        assert (await c.remember("k", title="t", body="b")).key == "k"
        assert (await c.list_notes()).suggested_next == ["remember"]


def test_invalid_key_rejected_before_any_request() -> None:
    def boom(_: httpx.Request) -> httpx.Response:
        raise AssertionError("no request expected")

    c = Client(notes_url="https://n.example", notes_key="K", http=httpx.Client(transport=httpx.MockTransport(boom)))
    for k in ("", "A", "a//b", "a/../b", "a/", "-a"):
        with pytest.raises(KnowhowConfigError):
            c.get_note(k)


def test_missing_state_is_shape_error() -> None:
    h = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"key": "a"})))
    with pytest.raises(KnowhowResponseShapeError):
        Client(notes_url="https://n.example", notes_key="K", http=h).get_note("a")

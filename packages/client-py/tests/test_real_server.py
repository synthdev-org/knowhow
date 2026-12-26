"""Runs the REAL mcp-server HTTP adapter (fake ports, no credentials) and drives it with the client."""
from __future__ import annotations

import shutil
import subprocess  # nosec B404 - test launches a fixed local dev server
from collections.abc import Iterator
from pathlib import Path

import pytest

from knowhow import AsyncClient, Client, KnowhowAuthError, KnowhowToolError

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).with_name("real_server.mts")


@pytest.fixture(scope="module")
def url() -> Iterator[str]:
    if not shutil.which("pnpm") or not (ROOT / "node_modules" / ".bin" / "tsx").exists():
        pytest.skip("pnpm/tsx not installed in the repo")
    pnpm = shutil.which("pnpm")  # absolute path; args are constants
    p = subprocess.Popen([pnpm, "exec", "tsx", str(SCRIPT)], cwd=ROOT, stdout=subprocess.PIPE, text=True)  # nosec B603
    try:
        assert p.stdout is not None
        port = int(p.stdout.readline())
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        p.terminate()
        p.wait(timeout=10)


def test_search_and_errors_against_real_server(url: str) -> None:
    with Client(url, "good-key", timeout_s=20) as c:
        r = c.search("hello", limit=3)
        assert r.results[0].content == "hello world" and r.results[0].ref.startswith("chunk:")
        assert r.has_more is False
        with pytest.raises(KnowhowToolError) as e:
            c.fetch("doc:11111111-1111-4111-8111-111111111111")
        assert e.value.error_code == "NOT_FOUND"
        with pytest.raises(KnowhowToolError) as e2:
            c.search("x" * 501)
        assert e2.value.error_code == "INVALID_ARGUMENT"
    with pytest.raises(KnowhowAuthError, match="unauthenticated"):
        Client(url, "bad-key").search("hello")


def test_related_and_projects_against_real_server(url: str) -> None:
    with Client(url, "good-key", timeout_s=20) as c:
        r = c.related("entity:e1")
        assert r.entity["name"] == "Billing" and r.related[0].rel == "DEPENDS_ON" and r.related[0].path_depth == 1
        with pytest.raises(KnowhowToolError) as e:
            c.related("entity:missing")
        assert e.value.error_code == "NOT_FOUND"
        p = c.projects()
        assert p.status == "ok" and p.projects[0]["name"] == "billing" and p.projects[0]["scopes"] == ["project:billing"]


def test_stateless_server_accepts_call_without_handshake(url: str) -> None:
    assert Client(url, "good-key", handshake=False, timeout_s=20).search("hello").results


async def test_async_against_real_server(url: str) -> None:
    async with AsyncClient(url, "good-key", timeout_s=20) as c:
        assert (await c.search("hello")).results[0].score == 0.75

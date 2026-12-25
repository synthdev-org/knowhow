"""Real framework objects against the REAL mcp-server HTTP adapter (fake ports, no credentials, no model)."""
from __future__ import annotations

import json
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
from agents.mcp import MCPServerStreamableHttp
from knowhow import AsyncClient

from knowhow_openai_agents import knowhow_tools
from test_tools import by_name, call

ROOT = Path(__file__).resolve().parents[4]
TSX = ROOT / "node_modules" / ".bin" / "tsx"
SCRIPT = ROOT / "packages" / "client-py" / "tests" / "real_server.mts"


@pytest.fixture(scope="module")
def url() -> Iterator[str]:
    if not (ROOT / "node_modules" / ".bin" / "tsx").exists():
        pytest.skip("tsx not installed (pnpm install) in the repo")
    p = subprocess.Popen([str(TSX), str(SCRIPT)], cwd=ROOT, stdout=subprocess.PIPE, text=True)
    try:
        assert p.stdout is not None
        yield f"http://127.0.0.1:{int(p.stdout.readline())}/mcp"
    finally:
        p.terminate()
        p.wait(timeout=10)


async def test_function_tools_hit_real_server(url: str) -> None:
    async with AsyncClient(url, "good-key", timeout_s=20) as c:
        t = by_name(knowhow_tools(c))
        hit = json.loads(await call(t["knowhow_search"], {"query": "hello"}))
        assert hit["results"][0]["content"] == "hello world"
        assert (await call(t["knowhow_fetch"], {"ref": "doc:11111111-1111-4111-8111-111111111111"})).startswith("error: ")
    async with AsyncClient(url, "bad-key", timeout_s=20) as bad:
        assert (await call(by_name(knowhow_tools(bad))["knowhow_search"], {"query": "x"})).startswith("error: ")


async def test_native_mcp_server_path_documented_in_readme(url: str) -> None:
    params = {"url": url, "headers": {"Authorization": "Bearer good-key"}}
    async with MCPServerStreamableHttp(params=params) as server:  # type: ignore[arg-type]
        assert {t.name for t in await server.list_tools()} >= {"knowhow_search", "knowhow_fetch", "knowhow_related"}
        res = await server.call_tool("knowhow_search", {"query": "hello"})
        assert "hello world" in json.dumps(res.model_dump())

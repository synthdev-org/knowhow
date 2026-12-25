from __future__ import annotations

import pytest

from knowhow import Client, Config, KnowhowConfigError


def test_from_env_reads_cli_variable_names() -> None:
    c = Config.from_env({"KNOWHOW_MCP_URL": "https://h/mcp/", "KNOWHOW_API_KEY": "k", "KNOWHOW_NOTES_URL": "https://h/agent-notes/",
                         "KNOWHOW_NOTES_KEY": "n", "KNOWHOW_AXI_TIMEOUT_MS": "2500"})
    assert (c.mcp_url, c.notes_url, c.timeout_s) == ("https://h/mcp", "https://h/agent-notes", 2.5)
    assert "k" not in repr(c) and "'n'" not in repr(c)


@pytest.mark.parametrize("raw", ["", "abc", "0", "-5"])
def test_bad_timeout_falls_back(raw: str) -> None:
    assert Config.from_env({"KNOWHOW_AXI_TIMEOUT_MS": raw}).timeout_s == 15.0


@pytest.mark.parametrize("url", ["http://example.com/mcp", "ftp://x/mcp", "not a url", "http://[::1"])
def test_insecure_or_invalid_urls_refused(url: str) -> None:
    with pytest.raises(KnowhowConfigError):
        Config(mcp_url=url)


@pytest.mark.parametrize("url", ["http://localhost:3600/mcp", "http://127.0.0.1/mcp", "http://[::1]:3600/mcp", "http://LOCALHOST./mcp"])
def test_loopback_http_allowed(url: str) -> None:
    assert Config(mcp_url=url).mcp_url == url


def test_explicit_args_win_over_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KNOWHOW_MCP_URL", "https://env/mcp")
    monkeypatch.setenv("KNOWHOW_API_KEY", "envkey")
    c = Client("https://arg/mcp")
    assert c.config.mcp_url == "https://arg/mcp" and c.config.api_key == "envkey"
    c.close()


def test_urls_not_in_repr() -> None:
    from knowhow.config import Config
    r = repr(Config("https://x/mcp?token=abc", "K", "https://y", "K2"))
    assert "abc" not in r


@pytest.mark.parametrize("url", ["https://u:pw@x/mcp", "https://u@x/mcp", "https://:pw@x/mcp"])
def test_url_with_embedded_credentials_refused(url: str) -> None:
    with pytest.raises(KnowhowConfigError):
        Config(mcp_url=url)
    with pytest.raises(KnowhowConfigError):
        Config(notes_url=url)

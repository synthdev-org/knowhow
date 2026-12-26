from __future__ import annotations

import os
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from .errors import KnowhowConfigError

DEFAULT_TIMEOUT_S = 15.0
_LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def check_url(url: str, what: str) -> str:
    """Parse, require http(s), refuse plaintext http to non-loopback hosts; strip trailing slashes."""
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        raise KnowhowConfigError(f"{what} is not a valid URL") from None
    if parts.scheme not in ("http", "https") or not host:
        raise KnowhowConfigError(f"{what} must be an http(s) URL")
    if parts.username is not None or parts.password is not None:
        raise KnowhowConfigError(f"{what} must not embed credentials; use the api key setting")
    if parts.scheme == "http" and host not in _LOOPBACK:
        raise KnowhowConfigError(f"{what}: plain http is only allowed for localhost; use https")
    return url.rstrip("/")


@dataclass(frozen=True)
class Config:
    mcp_url: str | None = field(default=None, repr=False)  # may carry a ?token
    api_key: str | None = field(default=None, repr=False)
    notes_url: str | None = field(default=None, repr=False)
    notes_key: str | None = field(default=None, repr=False)
    timeout_s: float = DEFAULT_TIMEOUT_S

    def __post_init__(self) -> None:
        """Validate and normalise the urls and timeout."""
        if self.mcp_url is not None:
            object.__setattr__(self, "mcp_url", check_url(self.mcp_url, "mcp_url"))
        if self.notes_url is not None:
            object.__setattr__(self, "notes_url", check_url(self.notes_url, "notes_url"))
        if not self.timeout_s > 0:
            raise KnowhowConfigError("timeout_s must be positive")

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Config:
        e = os.environ if env is None else env
        t = DEFAULT_TIMEOUT_S
        try:
            ms = float(e.get("KNOWHOW_AXI_TIMEOUT_MS", ""))
            if ms > 0 and ms != float("inf"):
                t = ms / 1000
        except ValueError:
            pass
        return cls(e.get("KNOWHOW_MCP_URL") or None, e.get("KNOWHOW_API_KEY") or None,
                   e.get("KNOWHOW_NOTES_URL") or None, e.get("KNOWHOW_NOTES_KEY") or None, t)

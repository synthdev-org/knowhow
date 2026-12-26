"""Typed exceptions. No exception message or repr ever contains a credential."""
from __future__ import annotations

from typing import Any


class KnowhowError(Exception):
    """Base class; carries status, retryability and the server's error_code."""

    def __init__(  # lizard forgives: keyword-only error fields are the public contract
        self,
        message: str,
        *,
        status: int | None = None,
        retryable: bool = False,
        error_code: str | None = None,
        retry_after_s: float | None = None,
        field: str | None = None,
        suggested_next: list[str] | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        """Store the message and keyword-only error fields."""
        super().__init__(message)
        self.message = message
        self.status = status
        self.retryable = retryable
        self.error_code = error_code
        self.retry_after_s = retry_after_s
        self.field = field
        self.suggested_next = suggested_next or []
        self.details = details or {}


class KnowhowConfigError(KnowhowError):
    """Missing/invalid url or key, plaintext http to a non-loopback host, wrong path (404)."""


class KnowhowAuthError(KnowhowError):
    """401 / 403 (unauthenticated, tenant_unusable). `message` is the server's reason."""


class KnowhowRateLimitError(KnowhowError):
    """429. `retry_after_s` honours Retry-After when present."""


class KnowhowServerError(KnowhowError):
    """5xx, JSON-RPC error objects, or other unexpected refusals."""


class KnowhowToolError(KnowhowError):
    """Tool result with isError: error_code NOT_FOUND | AMBIGUOUS_REFERENCE | INVALID_ARGUMENT."""


class KnowhowScopeError(KnowhowToolError):
    """Invalid scopes, caught client-side or reported by the server as INVALID_ARGUMENT about scopes."""


class KnowhowTransportError(KnowhowError):
    """Timeout, refused/DNS/TLS failure, blocked redirect."""


class KnowhowResponseShapeError(KnowhowError):
    """The response was not the documented shape."""


class KnowhowNotesError(KnowhowError):
    """Other agent-notes REST failure (validation, possible_secret, limit_reached, ...)."""

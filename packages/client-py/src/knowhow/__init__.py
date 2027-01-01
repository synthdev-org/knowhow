"""knowhow: Python client for a knowhow MCP endpoint and its agent-notes API."""
from .client import AsyncClient, Client
from .config import Config
from .errors import (
    KnowhowAuthError, KnowhowConfigError, KnowhowError, KnowhowNotesError, KnowhowRateLimitError,
    KnowhowResponseShapeError, KnowhowScopeError, KnowhowServerError, KnowhowToolError, KnowhowTransportError,
)
from .models import (
    FetchResponse, ForgetAllAccepted, NoteAccepted, NoteState, NotesPage, ProjectsResource, RelatedEdge, RelatedResponse,
    SearchResponse, SearchResult, SourcesResponse, SuggestedNext,
)

__all__ = [
    "AsyncClient", "Client", "Config", "FetchResponse", "ForgetAllAccepted", "KnowhowAuthError", "KnowhowConfigError", "KnowhowError",
    "KnowhowNotesError", "KnowhowRateLimitError", "KnowhowResponseShapeError", "KnowhowScopeError",
    "KnowhowServerError", "KnowhowToolError", "KnowhowTransportError", "NoteAccepted", "NoteState", "NotesPage",
    "ProjectsResource", "RelatedEdge", "RelatedResponse", "SearchResponse", "SearchResult", "SourcesResponse", "SuggestedNext",
]

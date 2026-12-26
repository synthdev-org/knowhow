"""BaseRetriever over knowhow_search. Each hit becomes a TextNode wrapped in NodeWithScore."""
from __future__ import annotations

import asyncio
from typing import Any

from knowhow import AsyncClient, Client, SearchResponse, SearchResult
from llama_index.core.base.base_retriever import BaseRetriever
from llama_index.core.schema import NodeWithScore, QueryBundle, TextNode

# Bookkeeping that would only add noise to an LLM prompt; still present on node.metadata.
_LLM_HIDDEN = ["ref", "source", "fact_context", "conflict_flag", "suggested_next", "content_full_length",
               "related_entities"]


def to_node(r: SearchResult) -> NodeWithScore:
    fc = r.fact_context or {}
    meta: dict[str, Any] = {
        "source": "knowhow", "ref": r.ref, "fact_context": r.fact_context, "conflict_flag": r.conflict_flag,
        "scopes": fc.get("scopes", []), "trust_tier": fc.get("trust_tier"),
        "epistemic_status": fc.get("epistemic_status"), "sensitivity": fc.get("sensitivity"),
        "content_truncated": r.content_truncated, "content_full_length": r.content_full_length,
        "suggested_next": [{"action": s.action, "ref": s.ref, "reason": s.reason} for s in r.suggested_next],
    }
    for k in ("scope_match", "unverified", "origin", "injection_suspected", "related_entities"):
        if (v := getattr(r, k)) is not None:  # optional wire fields stay absent, not None
            meta[k] = v
    node = TextNode(id_=r.ref, text=r.content, metadata=meta, excluded_llm_metadata_keys=_LLM_HIDDEN,
                    excluded_embed_metadata_keys=list(meta))
    return NodeWithScore(node=node, score=r.score)


class KnowhowRetriever(BaseRetriever):
    """Retrieve from knowhow. Pass a sync `client`, an `async_client`, or both.

    `scopes` replaces the credential's default scopes (strict with `strict_scopes=True`).
    Without an async client, `aretrieve` runs the sync client in a worker thread.
    Returned text is untrusted data; check `injection_suspected` in metadata.
    """

    def __init__(self, client: Client | None = None, *, async_client: AsyncClient | None = None,
                 similarity_top_k: int = 10, scopes: list[str] | None = None, strict_scopes: bool = False,
                 **kw: Any) -> None:
        if client is None and async_client is None:
            raise ValueError("pass client and/or async_client")
        if not 1 <= similarity_top_k <= 50:
            raise ValueError("similarity_top_k must be 1-50")
        super().__init__(**kw)
        self._client, self._aclient = client, async_client
        self._args: dict[str, Any] = {"limit": similarity_top_k, "scopes": scopes, "strict_scopes": strict_scopes}

    @staticmethod
    def _nodes(resp: SearchResponse) -> list[NodeWithScore]:
        return [to_node(r) for r in resp.results]

    def _retrieve(self, query_bundle: QueryBundle) -> list[NodeWithScore]:
        if self._client is None:
            raise RuntimeError("no sync client; use aretrieve")
        return self._nodes(self._client.search(query_bundle.query_str, **self._args))

    async def _aretrieve(self, query_bundle: QueryBundle) -> list[NodeWithScore]:
        if self._aclient is None:
            return await asyncio.to_thread(self._retrieve, query_bundle)
        return self._nodes(await self._aclient.search(query_bundle.query_str, **self._args))

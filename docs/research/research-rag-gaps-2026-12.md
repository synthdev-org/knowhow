# RAG gap check, December 2026

**Reference note (not normative), researched 2026-12-25.** A short follow-up to
`research-rag-2026.md`: what has appeared in about the last month, and which of it knowhow lacks.
It is not a plan. Any of it becoming work needs a spec change.

**Evidence quality is low.** The sources are search results, arXiv digest listings and vendor
posts. No paper was read in full, no benchmark claim was checked, and the arXiv IDs came from a
search index. Verify before citing.

## Gap table

| Gap | Recent signal | knowhow today | Worth it? |
|---|---|---|---|
| Native multimodal embeddings (text, image, audio, PDF in one space) | [Gemini Embedding 2](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-embedding-2/) (preview March 2026, GA April); Mixedbread Wholembed v3 (about Dec 2026) | Text-only `Embedder` port; no image or PDF-page indexing | Maybe. Only if connectors ingest diagrams, slides or scans. The port makes the embedder an adapter swap; the connectors are the larger cost. |
| Late interaction (ColBERT, ColPali style) | [Wholembed v3](https://trilogyai.substack.com/p/late-interaction-colbert-to-wholembed); 2026 papers report rerank plus late interaction beats plain dense | Explicit NO-GO in `spec-indexing.md` (needs a second token-level index) | Revisit only if the golden set shows a ceiling. |
| Retrieval-poisoning and injection defense | [RAGShield](https://arxiv.org/html/2604.00387v1) (provenance), [BiRD](https://arxiv.org/html/2605.20123) (cross-document consistency), [TRIS](https://aclanthology.org/2026.findings-emnlp.2122.pdf) (integrity filter), RAGuard, "Divide and Poison" (dispersed attacks evade similarity defenses) | Trust tiers and hybrid BM25 plus dense (itself a cited mitigation). No consistency check or injection filter on returned results. | **Yes.** Webhook and agent-notes are untrusted write paths. |
| Server-side agentic or multi-hop loop | Agentic RAG and corpus-interaction papers | Planned single-shot search with query routing; the calling agent loops over MCP | Probably no. |
| Cheap graph indexing (zero or low LLM) | Ontology-RAG (Dec 14), PocketGraph (Dec 19), LightRAG incremental updates | GraphRAG by LLM extraction at ingest | **Worth a look** to cut enrichment cost. |
| Embedding quantization, Matryoshka | Gemini Embedding 2 ships Matryoshka dimensions | Decided NO-GO (`spec-indexing.md`) | Not yet. Storage is not the bottleneck. |
| Abstention, calibrated evidence selection | SieveVL (Dec 15) | `fact_context` epistemic status; no "insufficient evidence" signal on search | **Yes.** Cheap: expose a low-confidence flag. |

## Already built or decided against

Hybrid BM25 plus dense with RRF is built (`INDEXING_HYBRID_RETRIEVAL`). ColBERT/PLAID,
quantization and Matryoshka storage are documented no-gos. Late chunking and ColPali are listed
as "farther out".

## Chosen for follow-up

Poisoning and injection defense, an insufficient-evidence signal, and cheaper graph indexing.
Branch: `feat/rag-gaps-2026-12`.

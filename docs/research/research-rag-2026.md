# Research: What Today's RAG Systems Support (2026)

**Status: reference note (not normative).** Point-in-time web research, 2026-10-11.
Nothing here is a decision or a spec; it records the state of the external RAG
landscape so future design work (`spec-search.md`, `spec-indexing.md` amendments,
new specs) can cite it instead of re-running the survey. Sources are listed at the
bottom; claims are the sources', not independently benchmarked by us.

## TL;DR

The field has converged on a fairly standard production pattern — **hybrid
retrieval (BM25 + dense vectors) → rank fusion → cross-encoder reranking** —
layered with increasingly standard "advanced" capabilities: contextual chunk
enrichment, GraphRAG, agentic/adaptive retrieval, multimodal page-image
retrieval, and aggressive embedding compression. Long-context LLMs did not kill
RAG; the consensus is hybrid architectures where retrieval does the filtering
and the big context window does the reasoning.

## The dominant pipeline pattern

Almost every production guide now describes a three-stage retrieve: keyword
(BM25/sparse) + semantic (dense vectors) retrieved in parallel, fused with
Reciprocal Rank Fusion (RRF), then the top-k reranked by a cross-encoder.
Benchmarks repeatedly show this beating pure-vector retrieval — in some
scenarios BM25 alone outperforms dense by ~20 points, which is why hybrid is
the default rather than an optimization.

Vector DBs have absorbed this into the product:

| Database | Hybrid search | BM25/sparse | Built-in reranking |
|---|---|---|---|
| Qdrant | ✅ | ✅ (BM25 + BM42, per-tenant IDF) | via Query API fusion (RRF) |
| Weaviate | ✅ | ✅ BM25F | ✅ native rerankers (cross-encoders) |
| Elasticsearch/OpenSearch | ✅ | ✅ mature BM25 | ✅ (native rescore) |
| Pinecone | ✅ sparse-dense | ✅ sparse vectors | ✅ integrated rerankers |
| Milvus | ✅ | ✅ sparse (BM25) | via pipeline/fusion |
| pgvector | via Postgres FTS combo | ✅ tsvector | external reranker needed |

pgvector remains the exception — you compose Postgres FTS + vectors yourself
and bring an external reranker (knowhow's shape today).

## What "advanced" RAG systems support in 2026

### Context-aware chunking

Three complementary techniques have become mainstream:

- **Contextual retrieval** (Anthropic-style) — an LLM prepends document-level
  context to each chunk before embedding. Preserves semantic coherence best;
  costs the most compute.
- **Late chunking** — embed the whole long document with a long-context
  embedder, then pool token embeddings into chunks afterward, so every chunk is
  context-aware. The cheap middle ground between naive chunking and full
  multi-vector retrieval.
- **Proposition-style decomposition** — chunks as atomic, self-contained facts.

Hierarchical summarization (RAPTOR-style trees) is also common for questions
needing document- or corpus-level answers.

### Multi-vector late interaction

ColBERT-style token-level retrieval (MaxSim) is no longer exotic — RAGatouille,
Weaviate's native support, and MUVERA for scaling it. The multimodal extension
**ColPali/ColQwen** (retrieving document *page images* directly, bypassing OCR
pipelines) is the big 2026 story in document RAG; newer work (Visual RAG
Toolkit, Feb 2026) focuses on scaling multi-vector visual retrieval via
training-free, model-aware pooling.

### GraphRAG and agentic retrieval

Knowledge-graph retrieval (entity/relationship extraction, community detection)
is a standard tier. The 2026 shift is **agentic GraphRAG** — the agent
traverses the graph hop-by-hop rather than receiving one static graph context
dump. Broader **Agentic RAG** — the agent decides whether/what/when to
retrieve, iterates, and synthesizes across sources — is described as the most
important production shift of the past year, backed by multiple academic
surveys. Related: **Adaptive RAG**, where a query classifier routes simple
lookups to cheap single-shot retrieval and complex questions to multi-step
pipelines.

### Query transformation

HyDE (hypothetical document embeddings), multi-query expansion, and query
rewriting are standard stages — largely table stakes in frameworks like
LlamaIndex.

### Efficiency features

Embedding-side compression is a default concern, often stacked
multiplicatively:

- **Matryoshka representation learning (MRL)** — truncate embedding prefixes at
  query time for coarse-to-fine search.
- **Binary/int8 quantization** — up to 32× memory reduction with minimal
  accuracy loss (binary) / 4× (int8).
- **DB-side tricks** — e.g. Qdrant 1.19's TurboQuant 4-bit compression and
  per-tenant IDF for BM25.

### Platform features

- **Multi-tenancy** — per-tenant namespaces/isolation. Notably absent from
  framework-level comparisons; it is a vector-DB-level feature, which matches
  knowhow's bet that tenancy belongs below the module layer.
- **Permission-aware filtering** at query time.
- **Connector ecosystems** — LlamaHub remains the reference for ingestion
  breadth.
- **MCP as a retrieval delivery surface** for agent clients, plus token-efficient
  response encodings for agent ergonomics.
- **Evaluation** — RAGAS (faithfulness/groundedness, reference-free) and
  DeepEval are the standard harnesses; production practice emphasizes
  golden-set regression, citation checks, and abstention ("I don't know" when
  evidence is insufficient) rather than just retrieval recall.

### Long context didn't replace it

Testing (e.g. Elasticsearch Labs) shows dumping an unfiltered corpus into a
huge context window is inferior to retrieval-augmented approaches. RAG
persists on cost (token spend), freshness, scale (corpora far larger than any
window), and precision (curated retrieval beats dumping everything in). The
2026 architecture is hybrid: retrieve a small, precise set; reason over it in
the long context. Long context beats RAG on *average quality* when resources
are unconstrained, but RAG is far cheaper in tokens.

## How this maps to knowhow

Observational (a gap list, not a plan — any of these becoming work requires a
spec change per `docs/rules/architecture.md`):

**Already implemented:** hybrid retrieval with a cross-encoder reranker
(`reranking/`, stage 4.5 of search's pipeline), HyDE query rewriting,
proposition decomposition, RAPTOR summaries, GraphRAG entities/communities over
Apache AGE, fact-context ranking (trust tier, epistemic status, temporal decay
— rarer than anything in the external catalog), conflict reconciliation
(`reconciliation/`), TOON token-efficient MCP responses, multi-tenancy
(`tenancy/`).

**Notable gaps vs. the 2026 mainstream:**

- **No BM25/sparse leg** — search is dense-only with reranking; the dominant
  production pattern adds a keyword/sparse leg fused via RRF. Postgres FTS
  (`tsvector`) is already available in the same database.
- **No adaptive query routing** — every query takes the same pipeline; the
  mainstream adds a complexity classifier routing simple lookups to a cheap path.
- **No embedding compression** — float32 local embeddings; no Matryoshka
  truncation or binary/int8 quantization.
- **Further out:** multimodal/ColPali-style retrieval and late chunking.

## Sources

- [RAG Explained: How Does It Work in 2026 — Atlan](https://atlan.com)
- [20 Advanced RAG Types to Know in 2026 — Turing Post](https://www.turingpost.com)
- [What is Agentic RAG — Lyzr](https://www.lyzr.ai)
- [Agentic RAG: what it is, how it works, and when to use it — Neo4j](https://neo4j.com)
- [RAG Architecture in 2026: Patterns + Eval — FutureAGI](https://futureagi.com)
- [Vector Search & Embeddings: The Ultimate Guide (2026) — prompt20](https://blog.prompt20.com/posts)
- [Hybrid Search RAG That Actually Works: BM25 + Vectors — Towards AI](https://towardsai.com/Publication/Latest)
- [Qdrant BM42 / hybrid retrieval patterns — heise](https://www.heise.de/news)
- [Hybrid Retrieval Production Patterns — nbot.ai](https://nbot.ai/curator/highlights/HL-hybrid-002)
- [ColBERT: Efficient and Effective Passage Search — arXiv](https://arxiv.org/abs/2004.12832)
- [ColBERT & Late Interaction Explained — DataAspirant](https://dataaspirant.com/blog/colbert-explained/)
- [Late Chunking — Weaviate](https://weaviate.io/blog/late-chunking)
- [Late Interaction Overview — Weaviate](https://weaviate.io/blog/late-interaction-overview)
- [Contextual Retrieval vs. Late Chunking — Particula Tech](https://particula.tech/blog/contextual-retrieval-vs-late-chunking)
- [10 Types of RAG Architectures in 2026 — Rakesh Gohel newsletter](https://newsletter.rakeshgohel.com)
- [LangChain vs LlamaIndex (2026) — Locionic](https://www.locionic.com/Blog)
- [Leveraging ColPali and Vespa to Optimize Multimodal Retrieval — Quantiphi](https://quantiphi.com)
- [Visual RAG Toolkit — arXiv](https://arxiv.org)
- [Comparing Quantization and Matryoshka Embeddings — n1n.ai](https://explore.n1n.ai)
- [Shrinking Embeddings for Speed and Accuracy — Vespa](https://blog.vespa.ai)
- [Embedding Quantization — Sentence Transformers](https://sbert.net)
- [Ragas — docs.ragas.io](https://docs.ragas.io)
- [RAG Hallucination Reduction — redducklabs](https://redducklabs.com)
- [RAG vs. long-context LLMs — Meilisearch](https://www.meilisearch.com/Blog)

# 0001. Implementation language: TypeScript over Go

## Status

Accepted

## Context

knowhow is in the design phase, and every accepted spec (`spec-modules.md`,
`spec-indexing.md`, `spec-connectors.md`, `spec-search.md`, `spec-mcp-server.md`)
assumes a single implementation stack: TypeScript, one pnpm-workspace monorepo
(one package per module), local embeddings via `@xenova/transformers`.

Go was raised as an alternative worth considering before more of the system is
built out. Two properties of the system are relevant to that choice:

- **Local embeddings.** `spec-indexing.md` specifies `@xenova/transformers`
  (transformers.js, backed by ONNX Runtime) as the local embedding pathway.
  This is a JS-only library; there is no equivalent-maturity ONNX runtime
  binding in Go. Using Go would mean either a materially worse local-embedding
  story or shelling out to a separate Node/Python process to get the same
  capability — which reintroduces the cross-process complexity a single
  runtime is meant to avoid.
- **Workload shape.** The system's core work — the MCP server, the
  LLM-orchestrated enrichment pipeline (prefix-fusion, HyDE, propositions,
  RAPTOR, GraphRAG), and connector SDKs for Confluence/Slack/GitHub — is
  I/O-bound glue and prompt/schema plumbing, not CPU-bound computation. This is
  the workload profile where Go's main advantages (goroutines, static
  binaries, compile-time rigor) pay off least, while the MCP TypeScript SDK is
  the reference implementation (Go's is comparatively immature) and the
  connector source SDKs have stronger TypeScript coverage.

Architectural boundary enforcement (module isolation, ports owned by domain,
no framework types crossing a port) is not a language-choice concern — it is
already covered by `docs/rules/architecture.md` and applies regardless of
implementation language.

## Decision

Use TypeScript, in a single pnpm-workspace monorepo with one package per
module, as the implementation language for knowhow. Go is rejected as the
primary implementation language for this system.

## Consequences

- Local embeddings can use `@xenova/transformers` directly, in-process, with
  no sidecar runtime.
- The system can use the reference MCP TypeScript SDK and mature TypeScript
  SDKs for the v1 connector sources (Confluence, Slack, GitHub).
- The team standardizes on one runtime/toolchain across all modules, which
  simplifies the composition root, CI, and local dev setup mandated by
  `docs/rules/architecture.md`.
- If a future module turns out to be genuinely CPU-bound at a scale where this
  matters (e.g. a specific enrichment stage under heavy load), that module
  remains extractable into its own service per the "Designing for extraction"
  rules in `docs/rules/architecture.md` — this decision does not preclude a
  future service being implemented in a different language, only rules Go out
  as the language for the modular monolith itself.

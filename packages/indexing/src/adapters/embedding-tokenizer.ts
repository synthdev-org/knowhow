// `Tokenizer` adapter (architecture rule 3 — `domain` defines `Tokenizer`,
// this adapter package provides `EmbeddingTokenizer`). Wraps `embedding/`'s
// additive `XenovaTokenCounter` export via `@knowhow/embedding`'s public
// barrel — never a deep import into `embedding/adapters/xenova-embedder.ts`
// itself (architecture rule 14: "a module's importable surface is exactly
// its declared exports — no deep imports").
//
// JUDGMENT CALL (superseding this file's own port doc-comment note in
// `domain/ports.ts`, written by an earlier stage before this one resolved the
// question — see this stage's final report): `domain/ports.ts`'s Tokenizer
// doc comment speculated the implementing adapter would "load the tokenizer
// for the pinned embedding model id directly, without routing through
// embedding/". This stage's brief fixes a stronger, already-established
// invariant instead: `embedding/adapters/xenova-embedder.ts`'s own doc
// comment states it is the ONLY place IN THE `embedding/` MODULE allowed to
// import `@xenova/transformers` — per-module, not repo-wide (code-review
// finding, fixed 2026-08-13: this comment previously repeated the stale
// repo-wide phrasing, though `packages/reranking/src/adapters/xenova-
// reranker.ts` already has its own, separate import site for its own
// module). Loading the tokenizer directly here would violate that
// per-module invariant (a second import site within `embedding/`'s own
// boundary). Routing through `embedding/`'s barrel does NOT add a new
// cross-module edge — `indexing -> embedding` already exists in
// `tools/module-graph.json` for `Embedder` — this is a second import from
// the same already-legal edge, not a new one. `domain/ports.ts`'s comment is
// stale and should be read as superseded by this file.
//
// This adapter is deliberately a thin, indexing-owned wrapper (rather than
// handing `XenovaTokenCounter` to `Chunker` directly) so `Chunker`'s
// constructor stays typed against indexing/domain's own `Tokenizer` port,
// never against an embedding/-owned concrete class — the same
// port-not-adapter discipline every other injected dependency in this module
// follows (architecture rules 2/3).

import type { XenovaTokenCounter } from "@knowhow/embedding";

import type { Tokenizer } from "../domain/ports.js";

export class EmbeddingTokenizer implements Tokenizer {
  constructor(private readonly tokenCounter: Pick<XenovaTokenCounter, "countTokens">) {}

  countTokens(text: string): number {
    return this.tokenCounter.countTokens(text);
  }
}

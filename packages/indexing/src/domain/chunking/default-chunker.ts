// The real Chunker implementation (plan-phase-2.md "Chunker — per-format
// strategy"). Pure and deterministic - no LLM, no embedding, no network/DB
// I/O; its only dependency is the injected Tokenizer port (itself pure).
// Dispatches to a per-DocumentFormat unit-splitting strategy
// (domain/chunking/units.ts), then packs those units into token-budgeted
// chunks with modest overlap (domain/chunking/packing.ts).

import type { Chunk, Document, DocumentFormat } from "../dtos.js";
import type { Chunker, Tokenizer } from "../ports.js";
import { packUnits } from "./packing.js";
import { splitIntoUnits } from "./units.js";

export interface ChunkerFormatConfig {
  /** Target chunk size once the prefix reserve headroom is already
   * subtracted (spec-indexing.md "Chunking": "~512 tokens with modest
   * overlap"). */
  targetTokens: number;
  /** Headroom reserved for the Layer 1 prefix (`Summary:`/`Intent:`/
   * `Questions:` lines), subtracted from `targetTokens` before packing so a
   * chunk that later gets prefix-fused still fits under the embedding
   * model's context window (spec-indexing.md "Prefix reserve (normative)").
   *
   * JUDGMENT CALL: the spec's exact phrasing ("the usable window subtracts
   * a ... prefix reserve ... from the model context window before the
   * ~512-token chunk target") leaves open whether 512 is the pre- or
   * post-reserve number. This implementation treats `targetTokens` (default
   * 512) as the number *before* the reserve is subtracted, i.e. the actual
   * per-chunk budget enforced is `targetTokens - prefixReserveTokens`
   * (default 512 - 96 = 416) - so a 512-token target chunk plus a ~96-token
   * prefix still comes in under the real embedding model's window, which is
   * what the composition root's real model-window config (a later stage)
   * ultimately has to satisfy. */
  prefixReserveTokens: number;
  /** Approximate token overlap carried from the tail of one chunk into the
   * start of the next, for continuity across a chunk boundary. */
  overlapTokens: number;
}

export const DEFAULT_CHUNKER_FORMAT_CONFIG: ChunkerFormatConfig = {
  targetTokens: 512,
  prefixReserveTokens: 96,
  overlapTokens: 64,
};

export type ChunkerConfigOverrides = Partial<Record<DocumentFormat, Partial<ChunkerFormatConfig>>>;

/** Real per-format Chunker (plan-phase-2.md deliverable 2). `overrides` lets
 * the composition root tune token targets/overlap/prefix-reserve per format
 * under indexing/'s own config namespace (architecture rule 13) without this
 * class knowing about env vars or config loading. */
export class DefaultChunker implements Chunker {
  constructor(
    private readonly tokenizer: Tokenizer,
    private readonly overrides: ChunkerConfigOverrides = {},
  ) {}

  chunk(doc: Document): Chunk[] {
    const config: ChunkerFormatConfig = {
      ...DEFAULT_CHUNKER_FORMAT_CONFIG,
      ...this.overrides[doc.format],
    };
    const maxTokens = config.targetTokens - config.prefixReserveTokens;

    const units = splitIntoUnits(doc.format, doc.content);
    const packed = packUnits(units, this.tokenizer, maxTokens, config.overlapTokens);

    return packed.map((p, index) => ({
      content: p.content,
      chunkIndex: index,
      tokenCount: p.tokenCount,
    }));
  }
}

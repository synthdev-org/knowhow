// Conservative token estimate for a WordPiece-style tokenizer, so the single-chunk invariant (R20a) holds
// structurally instead of only for typical prose. Each run of letters/digits costs ceil(len/4) tokens (at
// worst the real tokenizer splits into short pieces), every other non-space character costs 1. Whitespace costs
// 0, so the estimate of a document equals the sum over the chunker's blank-line-separated units.
// Not verified against the real MiniLM tokenizer (it needs a model download); it is deliberately pessimistic.

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const m of text.matchAll(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu)) {
    const run = m[0];
    tokens += /^[\p{L}\p{N}]/u.test(run) ? Math.ceil([...run].length / 4) : 1;
  }
  return tokens;
}

/** `chunk target 512 - prefix reserve 96` (indexing's DEFAULT_CHUNKER_FORMAT_CONFIG). */
export const NOTE_CHUNK_TOKEN_BUDGET = 416;

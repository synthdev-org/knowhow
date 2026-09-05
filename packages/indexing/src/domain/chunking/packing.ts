// Shared token-budgeted packing/windowing logic used by every per-format
// chunking strategy (domain/chunking/units.ts). Pure, deterministic, no I/O -
// depends only on the injected Tokenizer (domain/ports.ts). Enforces
// plan-phase-2.md's normative invariant: "every chunk must fit comfortably
// under the embedding model's context window with room left for the Layer 1
// prefix", with modest overlap between consecutive chunks of the same
// document.

import type { Tokenizer } from "../ports.js";

export interface PackedChunk {
  content: string;
  tokenCount: number;
}

/**
 * Packs an ordered list of text units (paragraphs, functions, turns - already
 * split by a per-format strategy) into token-budgeted chunks, each at most
 * `maxTokens`, with up to `overlapTokens` of trailing context carried into the
 * next chunk for continuity.
 *
 * A single unit larger than `maxTokens` on its own (the "oversized input"
 * edge case) is hard-split by whitespace so no chunk exceeds the budget,
 * except a single token-atomic word longer than the budget by itself, which
 * cannot be split further and is kept whole (a documented, acceptable
 * exception to the invariant - see hardSplitOversizedUnit).
 */
export function packUnits(units: string[], tokenizer: Tokenizer, maxTokens: number, overlapTokens: number): PackedChunk[] {
  const nonEmptyUnits = units.map((u) => u.trim()).filter((u) => u !== "");
  if (nonEmptyUnits.length === 0) {
    return [];
  }
  if (maxTokens <= 0) {
    throw new Error(`packUnits: maxTokens must be positive after subtracting the prefix reserve, got ${maxTokens}`);
  }

  const chunks: PackedChunk[] = [];
  let currentUnits: string[] = [];
  let currentTokens = 0;

  const flush = (): void => {
    if (currentUnits.length === 0) return;
    const content = currentUnits.join("\n\n");
    chunks.push({ content, tokenCount: tokenizer.countTokens(content) });
  };

  for (const unit of nonEmptyUnits) {
    const unitTokens = tokenizer.countTokens(unit);

    if (unitTokens > maxTokens) {
      flush();
      currentUnits = [];
      currentTokens = 0;
      for (const piece of hardSplitOversizedUnit(unit, tokenizer, maxTokens)) {
        chunks.push({ content: piece, tokenCount: tokenizer.countTokens(piece) });
      }
      continue;
    }

    if (currentUnits.length > 0 && currentTokens + unitTokens > maxTokens) {
      flush();
      const { overlapUnits, overlapTokenCount } = carryOverlap(currentUnits, tokenizer, overlapTokens);
      currentUnits = overlapUnits;
      currentTokens = overlapTokenCount;

      // The carried overlap was sized against overlapTokens, not against this
      // specific next unit - it can still combine with unitTokens to exceed
      // maxTokens (unitTokens is only guaranteed <= maxTokens on its own, per
      // the oversized-unit branch above). Trim the oldest overlap units until
      // the new unit fits, so the invariant this function documents actually
      // holds instead of only holding when overlap + next unit happens to fit.
      while (currentUnits.length > 0 && currentTokens + unitTokens > maxTokens) {
        const dropped = currentUnits.shift()!;
        currentTokens -= tokenizer.countTokens(dropped);
      }
    }

    currentUnits.push(unit);
    currentTokens += unitTokens;
  }
  flush();

  return chunks;
}

function carryOverlap(
  previousUnits: string[],
  tokenizer: Tokenizer,
  overlapTokens: number,
): { overlapUnits: string[]; overlapTokenCount: number } {
  if (overlapTokens <= 0) {
    return { overlapUnits: [], overlapTokenCount: 0 };
  }
  const overlapUnits: string[] = [];
  let overlapTokenCount = 0;
  for (let i = previousUnits.length - 1; i >= 0; i--) {
    const unit = previousUnits[i]!;
    const unitTokens = tokenizer.countTokens(unit);
    if (overlapTokenCount + unitTokens > overlapTokens) break;
    overlapUnits.unshift(unit);
    overlapTokenCount += unitTokens;
  }
  return { overlapUnits, overlapTokenCount };
}

/** Splits one over-budget unit on whitespace, packing words back up to
 * `maxTokens` per piece. A single word whose own token count exceeds
 * `maxTokens` cannot be split further and is emitted as its own
 * (over-budget) piece - the one documented exception to the fits-under-window
 * invariant. */
function hardSplitOversizedUnit(unit: string, tokenizer: Tokenizer, maxTokens: number): string[] {
  const words = unit.split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return [];

  const pieces: string[] = [];
  let current: string[] = [];

  for (const word of words) {
    const candidate = [...current, word].join(" ");
    if (current.length > 0 && tokenizer.countTokens(candidate) > maxTokens) {
      pieces.push(current.join(" "));
      current = [word];
    } else {
      current.push(word);
    }
  }
  if (current.length > 0) {
    pieces.push(current.join(" "));
  }
  return pieces;
}

// Layer 1 — prefix-fusion metadata generation (spec-indexing.md "Layer 1 —
// Prefix-fusion metadata embedding"). Prompt construction + response parsing
// only, provider-independent (spec-indexing.md "LLM provider abstraction" —
// no provider-specific prompt tuning lives here). Retry-on-malformed-JSON
// already happened at the ChatModel boundary (llm-provider/'s
// InstrumentedChatModel) before this file ever sees a value — this file's
// job is validating that the already-JSON-parsed response actually has the
// three requested fields in the right shape, since `generateJSON<T>`'s `T`
// is a compile-time-only assertion, not a runtime guarantee.
//
// Note: the block shown in spec-indexing.md's Layer 1 section
// ("Summary: ...\nIntent: ...\nQuestions: ...\n\n<content>") is the *final
// embedded prefix string indexing/ assembles from this module's
// ChunkEnrichment output* — assembling and embedding that string is
// indexing/'s job (Phase 2), not enrichment/'s. This module only produces the
// three raw fields.

import type { ChunkEnrichment } from "../../domain/dtos.js";

export function buildLayer1Prompt(content: string): string {
  return `You are analyzing one chunk of text from a knowledge base document.

Generate exactly three fields describing this chunk:
1. "summary" — a single sentence summarizing what this chunk is about.
2. "intent" — what a person trying to find this chunk would be searching for.
3. "questions" — an array of 2 to 3 questions this chunk answers. Some chunks
   are structured/config/data content (key-value pairs, translation strings,
   raw code) with no natural question a person would be searching for. For
   those, it is fine to return fewer questions than usual, down to an empty
   array, rather than inventing one — only fall back to a loose,
   paraphrase-of-the-topic-style question if something plausible truly fits.

Respond with JSON only, no prose before or after, in exactly this shape:
{"summary": "...", "intent": "...", "questions": ["...", "..."]}

Chunk content:
"""
${content}
"""`;
}

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry
 * the three fields Layer 1 requires, in the right shape — a distinct failure
 * mode from "not JSON at all" (which `MalformedJsonError` /
 * `InstrumentedChatModel`'s retry loop already handles upstream). */
export class Layer1ResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 1 (enrichChunk): model response did not match the expected shape — ${reason}`);
    this.name = "Layer1ResponseShapeError";
  }
}

export function parseLayer1Response(raw: unknown): ChunkEnrichment {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer1ResponseShapeError("expected a JSON object");
  }
  const { summary, intent, questions } = raw as Record<string, unknown>;

  if (typeof summary !== "string" || summary.trim() === "") {
    throw new Layer1ResponseShapeError('"summary" must be a non-empty string');
  }
  if (typeof intent !== "string" || intent.trim() === "") {
    throw new Layer1ResponseShapeError('"intent" must be a non-empty string');
  }
  // Empty is valid (not just non-empty): structured/config/data/translation
  // content genuinely has no natural question it answers — a plausible,
  // content-driven degenerate response from the model, not a shape
  // violation. Non-array / non-string-element responses remain real shape
  // violations and still throw.
  if (!Array.isArray(questions) || !questions.every((q) => typeof q === "string")) {
    throw new Layer1ResponseShapeError('"questions" must be an array of strings');
  }

  return { summary, intent, questions: questions as string[] };
}

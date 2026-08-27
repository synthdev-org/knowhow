// Defensive JSON parsing for LLM text output (spec-indexing.md "Portability
// constraints this places on the Enricher implementation": "JSON output must
// be requested in the prompt text itself and parsed defensively, not via a
// provider-specific structured-output/function-calling feature"). This file
// owns the single-shot parse attempt only; retry-on-malformed-output is
// orchestrated by `instrumented.ts` (spec-llm-observability.md: "on success:
// parse `.text` as JSON with retry-on-malformed output" — that responsibility
// lives at the `ChatModel` boundary, not in `enrichment/`).

/** Thrown when a model's text output cannot be parsed as JSON, even after
 * stripping a markdown code fence. `instrumented.ts` catches this to decide
 * whether to retry and to set `errorType: 'malformed_json'`. */
export class MalformedJsonError extends Error {
  constructor(
    message: string,
    readonly rawText: string,
  ) {
    super(message);
    this.name = "MalformedJsonError";
  }
}

// Models frequently wrap JSON in a ```json ... ``` (or bare ``` ... ```)
// fence even when the prompt asks for raw JSON — stripping it here keeps
// that provider-agnostic accommodation in one place rather than duplicated
// per adapter or leaking into enrichment/'s prompts.
// A single greedy capture between the fence markers (rather than adjacent
// `\s*`/lazy-body/`\s*` quantifiers that all overlap on whitespace) avoids
// super-linear backtracking: with only one unbounded quantifier flanked by
// literal anchors, a failed match backtracks at most once per character
// instead of re-partitioning the same whitespace run multiple ways. The
// surrounding whitespace this used to trim via regex is trimmed in code
// below instead.
const FENCE_PATTERN = /^```(?:json)?([\s\S]*)```$/i;

/** Parse a model's raw text output as JSON. Throws {@link MalformedJsonError}
 * (never a bare `SyntaxError`) on failure, so callers can pattern-match on
 * one error type regardless of what stage failed. */
export function parseJsonDefensively<T>(text: string): T {
  const trimmed = text.trim();
  const fenceMatch = FENCE_PATTERN.exec(trimmed);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch (error) {
    throw new MalformedJsonError(
      `failed to parse model output as JSON: ${error instanceof Error ? error.message : String(error)}`,
      text,
    );
  }
}

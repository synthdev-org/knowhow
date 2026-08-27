// Prefix assembly (Layer 1) - pure domain logic (plan-phase-2.md "Prefix-fusion
// at embed time"). Given a ChunkEnrichment (owned by enrichment/, imported -
// never redeclared, plan-seams.md seam B) and the original chunk content,
// produces the exact prefixed embedding-input string:
//
//   Summary: <summary>
//   Intent: <intent>
//   Questions: <questions>
//
//   <original chunk content>
//
// The embedder embeds this string (or, on enrichChunk failure, raw content -
// the degrade path lives in the future IndexDocument use case, not here: this
// module only assembles the string, it never calls Enricher/Embedder itself).

import type { ChunkEnrichment } from "@knowhow/enrichment";

// JUDGMENT CALL: ChunkEnrichment.questions is a `string[]` (2-3 questions),
// but the prefix template (spec-indexing.md "Layer 1"; plan-phase-2.md
// "Prefix-fusion at embed time") shows a single "Questions: <questions>"
// line, same shape as the single-line Summary/Intent fields. Rendered here as
// a single "; "-joined line so the prefix stays exactly the documented
// four-line-plus-blank-line shape rather than one line per question.
function renderQuestions(questions: string[]): string {
  return questions.join("; ");
}

export function assembleEmbeddingPrefix(enrichment: ChunkEnrichment, content: string): string {
  return `Summary: ${enrichment.summary}\nIntent: ${enrichment.intent}\nQuestions: ${renderQuestions(enrichment.questions)}\n\n${content}`;
}

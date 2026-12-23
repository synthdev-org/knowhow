// Answer — WikiContent's answer use case (docs/plans/plan-complete-wiki.md
// Phase 3; the wiki's opt-in "Ask" experience). Same thin-delegation shape
// as Search (search.ts:17-24) — calls `deps.answer.execute(...)` (the
// injected `search/app.SynthesizeAnswer`), and maps its resolved
// `AnswerCitation[]` (`{citationKey, ref, title, quote, trustTier,
// epistemicStatus}`, dtos.ts) down to this module's own `Citation[]` shape,
// field-by-field.
//
// `search/app`'s `AnswerCitation` carries everything this mapping needs
// directly — `SynthesizeAnswer` resolves it from the SAME `ScoredResult` set
// it already retrieved for the model call (synthesize-answer.ts's own
// `sourceIndex`), so this use case never re-runs `Search` a second time to
// backfill fact_context: doing so would double the retrieval cost of every
// Ask request, and could silently drop a citation if the corpus changed (or
// ranking wasn't perfectly repeatable) between two independent calls.
import type { AnswerResult, Citation } from "../domain/dtos.js";
import type { AnswerQueryPort, QueryContext, SearchOpts } from "./ports.js";

export interface AnswerDeps {
  /** search/app's `SynthesizeAnswer`, injected structurally (Phase 2). */
  answer: AnswerQueryPort;
}

export class Answer {
  constructor(private readonly deps: AnswerDeps) {}

  async execute(query: string, queryContext: QueryContext, opts: SearchOpts = {}): Promise<AnswerResult> {
    const outcome = await this.deps.answer.execute(query, queryContext, opts);

    if (outcome.status === "no_results") {
      return { status: "no_results" };
    }
    if (outcome.status === "abstained") {
      return { status: "abstained", reason: outcome.reason };
    }

    // "answered" — map each already-resolved AnswerCitation straight to
    // this module's own Citation shape (see this file's header comment).
    const citations: Citation[] = outcome.citations.map((citation) => ({
      ref: citation.ref,
      title: citation.title,
      url: null,
      quote: citation.quote,
      sourceType: null,
      trustTier: citation.trustTier,
      epistemicStatus: citation.epistemicStatus,
      ...(citation.unverified === true ? { unverified: true as const, ...(citation.origin !== undefined ? { origin: citation.origin } : {}) } : {}),
    }));

    return { status: "answered", answer: outcome.answer, citations };
  }
}

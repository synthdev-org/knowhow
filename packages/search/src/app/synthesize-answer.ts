/* eslint-disable @typescript-eslint/no-redundant-type-constituents -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// SynthesizeAnswer use case (docs/plans/plan-complete-wiki.md "Phase 2 —
// SynthesizeAnswer search/app use case + composition-root wiring"): backs
// the wiki's opt-in "Ask" experience. Same `class X { constructor(private
// readonly deps: XDeps) {} async execute(...) {...} }` shape every other
// search/app use case uses (search.ts:83-84, get-ref.ts:19-20).
//
// Reuses the module's own `Search` use case in-process (`search/app` calling
// its sibling use case, never reimplementing retrieval) and calls out to
// enrichment/'s new `AnswerSynthesizer` port (Phase 1) for the LLM half.
// `Search` is a type THIS SAME MODULE owns outright — rule-testing rule 4
// forbids mocking it directly in this file's own tests; see
// synthesize-answer.test.ts's header comment for the real-Search-over-
// faked-IndexQuery boundary this drives tests through instead.
import type { AnswerSynthesizer, AnswerSynthesisSource } from "@knowhow/enrichment";
import type { EpistemicStatus } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import type { QueryContext } from "../domain/query-context.js";
import { compareScoredResults, type Ref, type ScoredResult } from "../domain/ranking-policy.js";
import type { AnswerCitation, AnswerOutcome, AnswerSynthesisOutcome, SearchOpts, SynthesizeAnswerOptions } from "./dtos.js";
import { DEFAULT_SEARCH_LIMIT, type Search } from "./search.js";
import { MEMORY_ORIGINS, type HitSourceLookupPort, type MarkableRef } from "./source-marking.js";

/** More generous than HyDE's 2000ms budget (hyde-timeout.ts's `HYDE_TIMEOUT_MS`)
 * since this call produces a full answer, not a hypothetical — but still
 * bounded so a reader-facing "Ask" request can never hang indefinitely on a
 * slow/down LLM provider. Overridable via `SynthesizeAnswerDeps.timeoutMs`,
 * same "exported tunable constant" convention as `DEFAULT_SEARCH_LIMIT`
 * (search.ts) / `DEFAULT_RECONCILE_WINDOW` (wiki/'s reconcile-structure.ts).
 *
 * Disclosed limitation, inherited from `withTimeout` itself (it races the
 * call against a timer via `Promise.race`; it does not cancel/abort the
 * underlying call — the same limitation HyDE's own existing use of it
 * already accepts, silently, today): a timed-out `synthesizeAnswer` call
 * keeps running server-side after the caller has already moved on, still
 * consumes an LLM-provider connection, and its usage still gets recorded to
 * `llm_usage_log` after the fact. Bounded, not unbounded — the request-side
 * hang this budget exists to prevent is genuinely fixed — but a real
 * resource/cost footprint under sustained LLM slowness, not a fully-closed
 * gap. */
export const ANSWER_SYNTHESIS_TIMEOUT_MS = 8000;

/** Below this many `Search` results, `SynthesizeAnswer` abstains WITHOUT
 * calling the model at all — a second, cheaper abstain path than the
 * model's own editorial one (Phase 1's abstain instruction). Draft v1
 * default, overridable via `SynthesizeAnswerDeps.minSources`. */
export const DEFAULT_MIN_ANSWER_SOURCES = 2;

/** Below this top-result `ScoredResult.score`, `SynthesizeAnswer` abstains
 * WITHOUT calling the model at all — same rationale as
 * `DEFAULT_MIN_ANSWER_SOURCES`. Draft v1 default, overridable via
 * `SynthesizeAnswerDeps.minScore`. */
export const DEFAULT_MIN_ANSWER_SCORE = 0.3;

export { MEMORY_ORIGINS };

const isMemoryResult = (result: ScoredResult): boolean => result.origin !== undefined && MEMORY_ORIGINS.has(result.origin);

function toCitationKey(ref: Ref): string {
  return `${ref.type}:${ref.id}`;
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

/** Field-by-field the same precedence `GetPage`'s own source assembly
 * already establishes for picking the best available text (get-page.ts's
 * `sources` mapping) — `title` falls back from `summary` to a truncated
 * `content`, `content` is threaded through as-is, `epistemicStatus` comes
 * straight from `factContext`. `theme` is never set: search results have no
 * theme grouping, so Phase 1's grouping degrades gracefully to one
 * `"General"` bucket (`answer-synthesis.ts`'s `UNTHEMED_GROUP` fallback). */
function toAnswerSynthesisSource(result: ScoredResult): AnswerSynthesisSource {
  return {
    citationKey: toCitationKey(result.ref),
    title: result.summary ?? truncate(result.content, 80),
    content: result.content,
    epistemicStatus: result.factContext?.epistemicStatus,
    // R20d: set by trusted code from the result's own marking, never parsed from title/content.
    ...(result.unverified === true ? { unverified: true } : {}),
  };
}

export interface SynthesizeAnswerDeps {
  /** search/app's own `Search` use case (reused, not reimplemented) — the
   * SAME instance every other search/app consumer is wired to at the
   * composition root (architecture rule 5). `Pick`ed to the one method this
   * use case actually calls (architecture rule 14 in spirit — depend on
   * exactly what's needed). */
  search: Pick<Search, "execute">;
  /** enrichment/'s `AnswerSynthesizer` port (Phase 1) — the only door this
   * use case has to an LLM; never calls `llm-provider/`'s `ChatModel`
   * directly. */
  answerSynthesizer: Pick<AnswerSynthesizer, "synthesizeAnswer">;
  /** Reflect only: resolves each shown source's document visibility for `containsRestricted`. Absent or failing = fail closed (true) when a memory source was shown. */
  visibilityLookup?: HitSourceLookupPort;
  /** `DEFAULT_MIN_ANSWER_SOURCES` override. */
  minSources?: number;
  /** `DEFAULT_MIN_ANSWER_SCORE` override. */
  minScore?: number;
  /** `ANSWER_SYNTHESIS_TIMEOUT_MS` override. */
  timeoutMs?: number;
  /** Counter callback for `search_answer_synthesis_total{outcome}` — optional
   * so unit tests that don't care about metrics can omit it, same convention
   * `connectors/webhook`'s `receive-webhook.ts` already established for
   * `onBatchRejected`/`onSignatureFailure`/`onManifestRejected` (this module
   * never imports `@opentelemetry/api` itself; the composition root creates
   * the real counter and passes this callback in). */
  onOutcome?(outcome: AnswerSynthesisOutcome): void;
}

export class SynthesizeAnswer {
  constructor(private readonly deps: SynthesizeAnswerDeps) {}

  /**
   * Never throws for anything short of the underlying `Search` call itself
   * failing (a hard failure, propagated unchanged — `Search.execute`'s own
   * documented degradation/error contract). Every `AnswerSynthesizer`
   * failure (timeout, thrown error, `AnswerSynthesisResponseShapeError`) is
   * caught here and degraded to a typed `"abstained"` outcome instead of a
   * raw 500 — the same degrade-not-propagate convention `GetPage` already
   * uses for its own synthesis call (get-page.ts:132-136), and the same
   * overall shape `search.ts`'s own soft related-entities degrade already
   * uses (search.ts:219-226).
   */
  async execute(query: string, queryContext: QueryContext, opts: SearchOpts = {}, options: SynthesizeAnswerOptions = {}): Promise<AnswerOutcome> {
    // Memory eligibility and scope exist only for reflect: the wiki's Ask can never reach a note, whatever it passes.
    const reflect = options.purpose === "reflect";
    const memoryEligible = reflect && options.memoryEligible === true;
    const candidates = reflect ? await this.retrieveForReflect(query, queryContext, opts, options.scope) : (await this.deps.search.execute(query, queryContext, opts)).results;

    if (candidates.length === 0) {
      this.deps.onOutcome?.("no_results");
      return { status: "no_results" };
    }

    // Container indexing policy (docs/plans/plan-container-indexing-policy.md
    // Phase 5): only sources whose document stamp is EXACTLY `true` may reach
    // the model. `false` (flagged) and absent/unknown both fail CLOSED.
    // Excluded results stay ordinary search results; they just never enter
    // the prompt, the floors below, or the citations.
    // Reflect adds one clause (plan-memory-reflect.md D3): a memory-origin source the viewer could already read is
    // eligible under the tenant's per-call consent. The `llm_enrichment` stamp itself is never read differently or written.
    const allowed = candidates.filter((result) => result.llmEnrichment === true || (memoryEligible && isMemoryResult(result)));
    if (allowed.length === 0) {
      if (reflect && !memoryEligible && candidates.some(isMemoryResult)) {
        this.deps.onOutcome?.("reflect_disabled");
        return { status: "abstained", reason: "reflect_disabled" };
      }
      this.deps.onOutcome?.("excluded_by_policy");
      return { status: "abstained", reason: "restricted_sources" };
    }

    // Cheaper-than-the-model abstain path (Assumptions: "a second, cheaper
    // abstain path than the model's own"). `<` (not `<=`) on both checks —
    // a result set exactly AT either floor still proceeds to the model.
    const minSources = this.deps.minSources ?? DEFAULT_MIN_ANSWER_SOURCES;
    const minScore = this.deps.minScore ?? DEFAULT_MIN_ANSWER_SCORE;
    const topScore = allowed[0]?.score ?? 0;
    if (allowed.length < minSources || topScore < minScore) {
      this.deps.onOutcome?.("abstained");
      return { status: "abstained", reason: "insufficient_sources" };
    }

    // Built once, reused both for the model call and for resolving
    // `citedKeys` back to a full `AnswerCitation` below — never re-derived,
    // and never refetched via a second `Search` call (this IS the same
    // `ScoredResult` set the model was shown, so a citation can never drift
    // from what the model actually cited).
    const sourceIndex = new Map<string, { ref: Ref; title: string; quote: string; trustTier: 1 | 2 | 3 | null; epistemicStatus: EpistemicStatus | null; mark?: { unverified: true; origin: string }; injectionSuspected?: true }>();
    const sources: AnswerSynthesisSource[] = allowed.map((result) => {
      const source = toAnswerSynthesisSource(result);
      sourceIndex.set(source.citationKey, {
        ref: result.ref,
        title: source.title,
        quote: result.matchedExcerpt ?? truncate(result.content, 240),
        trustTier: result.factContext?.trustTier ?? null,
        epistemicStatus: result.factContext?.epistemicStatus ?? null,
        ...(result.unverified === true && result.origin !== undefined ? { mark: { unverified: true as const, origin: result.origin } } : {}),
        // Annotation only: the prompt and its fencing are exactly as for an unflagged hit (INV-I4).
        ...(result.injectionSuspected === true ? { injectionSuspected: true as const } : {}),
      });
      return source;
    });

    let synthesisResult;
    try {
      synthesisResult = await withTimeout(
        this.deps.answerSynthesizer.synthesizeAnswer({ query, sources, ...(reflect ? { purpose: "reflect" as const } : {}) }, queryContext.tenantId),
        this.deps.timeoutMs ?? ANSWER_SYNTHESIS_TIMEOUT_MS,
        "AnswerSynthesizer.synthesizeAnswer",
      );
    } catch {
      // Timeout, transport error, or AnswerSynthesisResponseShapeError — all
      // three degrade identically, and all three count as `synthesis_failed`
      // (distinct from the model's own editorial abstain below), since this
      // branch is an LLM-provider health/availability signal, not an
      // editorial judgment.
      this.deps.onOutcome?.("synthesis_failed");
      return { status: "abstained", reason: "synthesis_unavailable" };
    }

    if (synthesisResult.status === "abstained") {
      this.deps.onOutcome?.("abstained");
      return { status: "abstained", reason: synthesisResult.reason };
    }

    // Resolves every `citedKeys` entry back to its full `AnswerCitation` —
    // `parseAnswerSynthesisResponse` already validated every key against
    // `sources`' own citation keys, but this still degrades (drops, never
    // throws) a key that somehow doesn't resolve rather than trusting that
    // upstream validation can never change out from under this call.
    const citations: AnswerCitation[] = synthesisResult.citedKeys.flatMap((citationKey) => {
      const resolved = sourceIndex.get(citationKey);
      return resolved === undefined
        ? []
        : [
            {
              citationKey,
              ref: resolved.ref,
              title: resolved.title,
              quote: resolved.quote,
              trustTier: resolved.trustTier,
              epistemicStatus: resolved.epistemicStatus,
              ...resolved.mark,
              ...(resolved.injectionSuspected === true ? { injectionSuspected: true as const } : {}),
            },
          ];
    });

    this.deps.onOutcome?.("answered");
    if (!reflect) return { status: "answered", answer: synthesisResult.answer, citations };
    return { status: "answered", answer: synthesisResult.answer, citations, containsRestricted: await this.containsRestricted(allowed, queryContext) };
  }

  /**
   * Reflect retrieval (review 2026-12-29). Memory sources are selected IN the retrieval SQL (`memorySourcesOnly`), at a level of at
   * least `internal` because notes carry `internal` while a member key is `public`; the viewer predicate (viewer, groups) is unchanged,
   * and the memory-origin filter below stays as defence in depth. The knowledge base is only ever read for scope `all`, in a SEPARATE
   * retrieval at the caller's own level, so widening the memory leg can never expose an internal KB row to a public key.
   */
  private async retrieveForReflect(query: string, queryContext: QueryContext, opts: SearchOpts, scope: "memory" | "all" | undefined): Promise<ScoredResult[]> {
    const memoryContext = { ...queryContext, accessLevel: queryContext.accessLevel === "public" ? ("internal" as const) : queryContext.accessLevel };
    const memory = (await this.deps.search.execute(query, memoryContext, { ...opts, memorySourcesOnly: true })).results.filter(isMemoryResult);
    if (scope === "memory") return memory;
    const kb = (await this.deps.search.execute(query, queryContext, { ...opts, memorySourcesOnly: false })).results;
    const seen = new Set<string>();
    const merged = [...kb, ...memory].filter((r) => !seen.has(toCitationKey(r.ref)) && seen.add(toCitationKey(r.ref)));
    // Capped at the requested limit, not at the larger leg's size: with one KB hit and one note the old cap kept only one and a note was crowded out on a tie.
    return merged.sort(compareScoredResults).slice(0, opts.limit ?? DEFAULT_SEARCH_LIMIT);
  }

  /**
   * True when any source shown to the model is a private note. Fails closed: a failing or absent lookup answers true when a
   * memory source was shown (a wrongly cautious flag costs a warning; a missing one could leak into a shared channel).
   */
  private async containsRestricted(shown: readonly ScoredResult[], queryContext: QueryContext): Promise<boolean> {
    const refs = shown.map((result) => result.ref).filter((ref): ref is MarkableRef => ref.type === "chunk" || ref.type === "proposition");
    if (refs.length === 0) return false;
    const memoryShown = shown.some(isMemoryResult);
    if (this.deps.visibilityLookup === undefined) return memoryShown;
    try {
      const found = await this.deps.visibilityLookup.lookup({ tenantId: queryContext.tenantId, viewer: queryContext.viewer ?? null, viewerGroups: queryContext.viewerGroups ?? [], refs });
      const byRef = new Map(found.map((row) => [toCitationKey(row.ref), row.visibility]));
      // A ref the lookup did not resolve is unknown, not org: treat it as private.
      return refs.some((ref) => byRef.get(toCitationKey(ref)) !== "org");
    } catch {
      return memoryShown;
    }
  }
}

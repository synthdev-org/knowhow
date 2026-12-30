// The single implementation class backing ALL FIVE of enrichment/'s
// per-consumer ports — the two freeze-#1 arms (Enricher, QueryRewriter), the
// freeze-#6 synthesis arm (PageSynthesizer), the judgment arm
// (ConflictJudge, spec-reconciliation.md decision 3), and the answer-
// synthesis arm (AnswerSynthesizer, docs/plans/plan-complete-wiki.md Phase 1/
// 2) (spec-modules.md "one implementation class" / architecture rule 14;
// plan-seams.md seam N, RESOLVED). Built only in terms of llm-provider/'s public ChatModel port —
// never an AWS/GCP/LM-Studio SDK — so provider differences never leak into
// business logic (spec-indexing.md "Why a two-port split, not one Enricher
// per provider"). This is enrichment/'s only outward edge
// (tools/module-graph.json: "enrichment": ["llm-provider"]).
//
// Method <-> CallSite map is FIXED (plan-phase-1.md "5. enrichment/";
// plan-seams.md seam C) so Phase 5/6 only ever fill prompt bodies, never
// touch this map:
//   enrichChunk         -> layer1_prefix_fusion
//   extractPropositions -> layer2_propositions
//   summarizeCluster    -> layer3_raptor_summary
//   extractEntities     -> layer4_entity_extraction
//   summarizeCommunity  -> layer4_community_summary
//   hypotheticalAnswer  -> layer5_hyde
//   synthesizePage       -> wiki_page_synthesis
//   judgeConflict        -> reconciliation_conflict_judgment
//   synthesizeAnswer     -> search_answer_synthesis
//
// JUDGMENT CALL on Layer 1 failure handling (see report): spec-indexing.md's
// "Failure handling" section says "`Enricher` catches at each call site and
// degrades per layer... a chunk with a failed Layer 1 enrichment still gets
// indexed on its raw content, just without the prefix." This implementation
// does NOT swallow a ChatModel failure inside `enrichChunk` — it lets it
// propagate, uniformly with every other method here (including
// `hypotheticalAnswer`, which architecture.md rule 12 and this phase's own
// instructions require to throw, never degrade silently). Read literally,
// "Enricher catches ... and degrades per layer" is equally satisfied by
// indexing/app (Phase 2, not built yet) catching the propagated throw at its
// own Layer-1 call site and choosing to index the chunk without a prefix —
// which is exactly what architecture rule 12 asks of every cross-module port
// caller ("callers handle errors/timeouts from a cross-module port call
// explicitly"). Keeping this class's failure behavior uniform (always
// propagate) avoids a special-cased internal catch that would only be
// guessing at indexing/'s Phase 2 degrade policy today. If Phase 2 finds this
// reading wrong, it is a caller-side change, not a freeze-#1 signature change.

import type { CallSite, ChatModel, LlmCallContext } from "@knowhow/llm-provider";

import type {
  AnswerSynthesisInput,
  AnswerSynthesisResult,
  ChunkEnrichment,
  EntityExtraction,
  ExtractedProposition,
  HypotheticalAnswerResult,
  PageSynthesisInput,
} from "../../domain/dtos.js";
import type { AnswerSynthesizer, ConflictJudge, ConflictJudgeFact, ConflictJudgment, Enricher, PageSynthesizer, QueryRewriter } from "../../domain/ports.js";
import { buildAnswerSynthesisPrompt, parseAnswerSynthesisResponse } from "./answer-synthesis.js";
import { buildConflictJudgePrompt, parseConflictJudgeResponse } from "./conflict-judge.js";
import { buildLayer1Prompt, parseLayer1Response } from "./layer1-prefix-fusion.js";
import { buildLayer2Prompt, parseLayer2Response } from "./layer2-propositions.js";
import { buildLayer3Prompt, parseLayer3Response } from "./layer3-raptor-summary.js";
import { buildLayer4CommunitySummaryPrompt, parseLayer4CommunitySummaryResponse } from "./layer4-community-summary.js";
import { buildLayer4EntityExtractionPrompt, parseLayer4EntityExtractionResponse } from "./layer4-entity-extraction.js";
import { buildLayer5Prompt, parseLayer5Response } from "./layer5-hyde.js";
import { buildPageSynthesisPrompt, parsePageSynthesisResponse } from "./page-synthesis.js";

export class LlmEnricher implements Enricher, QueryRewriter, PageSynthesizer, ConflictJudge, AnswerSynthesizer {
  constructor(private readonly chatModel: ChatModel) {}

  private callContext(callSite: CallSite, tenantId: string): LlmCallContext {
    return { tenantId, callSite };
  }

  async enrichChunk(content: string, tenantID: string): Promise<ChunkEnrichment> {
    const prompt = buildLayer1Prompt(content);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer1_prefix_fusion", tenantID));
    return parseLayer1Response(raw);
  }

  async extractPropositions(content: string, tenantID: string): Promise<ExtractedProposition[]> {
    const prompt = buildLayer2Prompt(content);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer2_propositions", tenantID));
    return parseLayer2Response(raw);
  }

  async summarizeCluster(chunks: string[], tenantID: string): Promise<string> {
    const prompt = buildLayer3Prompt(chunks);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer3_raptor_summary", tenantID));
    // parseLayer3Response throws (never returns a sentinel/empty string) on a
    // malformed or empty summary — same convention as Layer 5's
    // hypotheticalAnswer, so indexing/'s BuildRaptorTree gets an unambiguous
    // signal to act on (its own per-cluster degrade decision — see that
    // file's doc comment).
    return parseLayer3Response(raw);
  }

  async extractEntities(content: string, tenantID: string): Promise<EntityExtraction> {
    const prompt = buildLayer4EntityExtractionPrompt(content);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer4_entity_extraction", tenantID));
    return parseLayer4EntityExtractionResponse(raw);
  }

  async summarizeCommunity(memberSummaries: string[], tenantID: string): Promise<string> {
    const prompt = buildLayer4CommunitySummaryPrompt(memberSummaries);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer4_community_summary", tenantID));
    // parseLayer4CommunitySummaryResponse throws (never returns a
    // sentinel/empty string) on a malformed or empty summary — same
    // convention as Layer 3's summarizeCluster, so indexing/'s
    // DetectCommunities gets an unambiguous signal to act on (its own
    // per-community degrade decision).
    return parseLayer4CommunitySummaryResponse(raw);
  }

  async hypotheticalAnswer(
    question: string,
    tenantID: string,
    opts?: { infer?: boolean; expand?: number },
  ): Promise<HypotheticalAnswerResult> {
    const prompt = buildLayer5Prompt(question, opts);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("layer5_hyde", tenantID));
    // parseLayer5Response throws (never returns a sentinel/empty string) on
    // a malformed or empty answer — required so search/'s future raw-embed
    // fallback has an unambiguous signal to act on. `inferredContext`
    // parsing (Decision D3) never throws on its own — a malformed inference
    // signal is silently dropped, the answer itself still resolves.
    return parseLayer5Response(raw, { ...opts, question });
  }

  async synthesizePage(input: PageSynthesisInput, tenantID: string): Promise<string> {
    const prompt = buildPageSynthesisPrompt(input);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("wiki_page_synthesis", tenantID));
    // parsePageSynthesisResponse throws (never returns a sentinel/empty
    // string, and rejects raw HTML) on a malformed response — wiki/'s
    // GetPage is the caller that decides what "degrade" means for a failed
    // render (architecture rule 12), e.g. showing a retrieval-degraded
    // notice rather than crashing the request.
    return parsePageSynthesisResponse(raw);
  }

  async judgeConflict(req: { tenantId: string; factA: ConflictJudgeFact; factB: ConflictJudgeFact }): Promise<ConflictJudgment> {
    // Unlike every other arm above, this request shape carries tenantId as
    // part of the request object rather than a separate function parameter
    // (spec-reconciliation.md's ConflictJudge port signature) — extracted
    // here so callContext still gets the same plain tenant id every other
    // arm threads.
    const { tenantId, factA, factB } = req;
    const prompt = buildConflictJudgePrompt(factA, factB);
    const raw = await this.chatModel.generateJSON<unknown>(prompt, this.callContext("reconciliation_conflict_judgment", tenantId));
    // parseConflictJudgeResponse throws (never returns a sentinel/partial
    // judgment) on a malformed shape — reconciliation/app's disposition
    // handling depends on an unambiguous throw/valid-shape signal, per
    // spec-reconciliation.md decision 3 ("never trusts the LLM output as
    // already-safe to write").
    return parseConflictJudgeResponse(raw);
  }

  async synthesizeAnswer(input: AnswerSynthesisInput, tenantID: string): Promise<AnswerSynthesisResult> {
    const prompt = buildAnswerSynthesisPrompt(input);
    // Two literal call sites (not a ternary inside callContext): the policy-guard source scan reads them.
    const raw = await this.chatModel.generateJSON<unknown>(
      prompt,
      input.purpose === "reflect" ? this.callContext("memory_reflect", tenantID) : this.callContext("search_answer_synthesis", tenantID),
    );
    // parseAnswerSynthesisResponse throws (never returns a sentinel) on a
    // malformed response, OR an "answered" response whose citedKeys
    // references a key that isn't among input.sources' own citation keys —
    // search/app's SynthesizeAnswer use case is the caller that decides what
    // "degrade" means for a failed/timed-out synthesis call (architecture
    // rule 12), same convention as synthesizePage above. A well-formed
    // `{status: "abstained", ...}` response is NOT an error and is returned
    // here verbatim, same as `{status: "answered", ...}`.
    return parseAnswerSynthesisResponse(raw, input.sources.map((source) => source.citationKey));
  }
}

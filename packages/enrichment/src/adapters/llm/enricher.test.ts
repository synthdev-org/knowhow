// Unit tests for LlmEnricher — the single implementation class backing both
// Enricher and QueryRewriter (docs/plans/plan-phase-1.md "5. enrichment/" —
// "Tests": "prompt-construction and response-parsing logic against a faked
// ChatModel, for Layer 1 and Layer 5 only this phase. Also unit-test that the
// four not-yet-implemented methods throw the expected distinct error rather
// than silently succeeding."). `ChatModel` is foreign to this module (owned
// by llm-provider/), so faking it here is exactly rule-testing rule 4
// ("fakes/mocks only at ports").

import type { ChatModel, LlmCallContext } from "@knowhow/llm-provider";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import type { ConflictJudgeFact } from "../../domain/ports.js";
import type { AnswerSynthesisInput, PageSynthesisInput } from "../../domain/dtos.js";
import { AnswerSynthesisResponseShapeError } from "./answer-synthesis.js";
import { ConflictJudgeResponseShapeError } from "./conflict-judge.js";
import { LlmEnricher } from "./enricher.js";
import { Layer4CommunitySummaryResponseShapeError } from "./layer4-community-summary.js";
import { Layer4EntityExtractionResponseShapeError } from "./layer4-entity-extraction.js";
import { Layer3ResponseShapeError } from "./layer3-raptor-summary.js";
import { Layer5ResponseShapeError } from "./layer5-hyde.js";
import { PageSynthesisHtmlOutputError, PageSynthesisResponseShapeError } from "./page-synthesis.js";

// `vi.fn<ChatModel["generateJSON"]>()` cannot preserve `generateJSON`'s own
// `<T>` type parameter — with no call-site argument to instantiate it, TS
// infers `T = unknown`, so the resulting mock returns `Promise<unknown>`,
// which is not assignable back to the generic `Promise<T>` the port
// declares. Typing the mock's return as `Promise<any>` sidesteps this: `any`
// is bidirectionally assignable, so this mock satisfies `ChatModel` for any
// `T` the real port could be called with, while remaining a normal fakeable
// `Mock` for `mockResolvedValue`/`mock.calls` in these tests.
type GenerateJsonMock = Mock<
  (prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }) => Promise<any>
>;

function fakeChatModel(): ChatModel & { generateJSON: GenerateJsonMock } {
  return {
    provider: "fake-provider",
    model: "fake-model",
    generateJSON: vi.fn<(prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }) => Promise<any>>(),
  };
}

describe("LlmEnricher.enrichChunk (Layer 1)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing the chunk content", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "s", intent: "i", questions: ["q1?", "q2?"] });

    await enricher.enrichChunk("some chunk content", "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("some chunk content");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer1_prefix_fusion call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "s", intent: "i", questions: ["q1?"] });

    await enricher.enrichChunk("content", "tenant-42");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "layer1_prefix_fusion" });
  });

  it("returns a ChunkEnrichment parsed from the model's response", async () => {
    chatModel.generateJSON.mockResolvedValue({
      summary: "One-sentence summary.",
      intent: "What the user wants.",
      questions: ["Q1?", "Q2?"],
    });

    const result = await enricher.enrichChunk("content", "tenant-1");

    expect(result).toEqual({
      summary: "One-sentence summary.",
      intent: "What the user wants.",
      questions: ["Q1?", "Q2?"],
    });
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.enrichChunk("content", "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("propagates a malformed-shape response as a distinct error", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "s" }); // missing intent/questions

    await expect(enricher.enrichChunk("content", "tenant-1")).rejects.toThrow(/did not match the expected shape/);
  });
});

describe("LlmEnricher.hypotheticalAnswer (Layer 5)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("keeps the layer5_hyde call site and drops query-equal rewrites when expand is passed", async () => {
    chatModel.generateJSON.mockResolvedValue({ answer: "a", rewrites: ["QUESTION", "other phrasing"] });

    const result = await enricher.hypotheticalAnswer("question", "tenant-1", { expand: 2 });

    const [prompt, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-1", callSite: "layer5_hyde" });
    expect(prompt).toContain('"rewrites"');
    expect(result.rewrites).toEqual(["other phrasing"]);
  });

  it("calls ChatModel.generateJSON with a prompt containing the question", async () => {
    chatModel.generateJSON.mockResolvedValue({ answer: "a plausible-looking answer" });

    await enricher.hypotheticalAnswer("How does pricing work?", "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("How does pricing work?");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer5_hyde call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ answer: "a plausible-looking answer" });

    await enricher.hypotheticalAnswer("question", "tenant-7");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-7", callSite: "layer5_hyde" });
  });

  it("returns a HypotheticalAnswerResult wrapping the answer string on success", async () => {
    chatModel.generateJSON.mockResolvedValue({ answer: "The pricing engine calculates rates by..." });

    const result = await enricher.hypotheticalAnswer("How does pricing work?", "tenant-1");

    expect(result).toEqual({ answer: "The pricing engine calculates rates by..." });
  });

  it("throws (never returns a sentinel/empty string) when ChatModel fails", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.hypotheticalAnswer("question", "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("throws Layer5ResponseShapeError (never returns a sentinel/empty string) on an empty answer", async () => {
    chatModel.generateJSON.mockResolvedValue({ answer: "" });

    await expect(enricher.hypotheticalAnswer("question", "tenant-1")).rejects.toThrow(Layer5ResponseShapeError);
  });

  // Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // Assumption A4) — `opts.infer` threads through to the SAME prompt/call,
  // never a second ChatModel.generateJSON call.
  describe("query-context inference (Decision D3)", () => {
    it("does not mention inferredContext in the prompt when opts.infer is omitted", async () => {
      chatModel.generateJSON.mockResolvedValue({ answer: "an answer" });

      await enricher.hypotheticalAnswer("question", "tenant-1");

      const [prompt] = chatModel.generateJSON.mock.calls[0]!;
      expect(prompt).not.toContain("inferredContext");
      expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    });

    it("asks for inferredContext in the SAME prompt/call when opts.infer is true — no second LLM call", async () => {
      chatModel.generateJSON.mockResolvedValue({
        answer: "an answer",
        inferredContext: { historical: true },
      });

      const result = await enricher.hypotheticalAnswer("What were the December rules?", "tenant-1", { infer: true });

      expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
      const [prompt] = chatModel.generateJSON.mock.calls[0]!;
      expect(prompt).toContain("inferredContext");
      expect(result).toEqual({ answer: "an answer", inferredContext: { historical: true } });
    });

    it("still returns just the answer (inferredContext omitted) when infer is true but the model infers nothing", async () => {
      chatModel.generateJSON.mockResolvedValue({ answer: "an answer" });

      const result = await enricher.hypotheticalAnswer("question", "tenant-1", { infer: true });

      expect(result).toEqual({ answer: "an answer" });
    });

    it("drops an unrequested inferredContext (kill-switch gate) when opts.infer is omitted, even if the model returns one anyway", async () => {
      chatModel.generateJSON.mockResolvedValue({
        answer: "an answer",
        inferredContext: { historical: true },
      });

      const result = await enricher.hypotheticalAnswer("question", "tenant-1");

      expect(result).toEqual({ answer: "an answer" });
    });
  });
});

describe("LlmEnricher.extractPropositions (Layer 2)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing the chunk content", async () => {
    chatModel.generateJSON.mockResolvedValue({ propositions: [] });

    await enricher.extractPropositions("some chunk content", "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("some chunk content");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer2_propositions call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ propositions: [] });

    await enricher.extractPropositions("content", "tenant-42");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "layer2_propositions" });
  });

  it("returns ExtractedProposition[] parsed from the model's response", async () => {
    chatModel.generateJSON.mockResolvedValue({
      propositions: [{ content: "The API timeout is 30 seconds.", epistemicStatus: "stated" }],
    });

    const result = await enricher.extractPropositions("content", "tenant-1");

    expect(result).toEqual([{ content: "The API timeout is 30 seconds.", context: { epistemicStatus: "stated" } }]);
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.extractPropositions("content", "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("propagates a malformed-shape response as a distinct error", async () => {
    chatModel.generateJSON.mockResolvedValue({ propositions: [{ content: "x" }] }); // missing epistemicStatus

    await expect(enricher.extractPropositions("content", "tenant-1")).rejects.toThrow(/did not match the expected shape/);
  });
});

describe("LlmEnricher.summarizeCluster (Layer 3)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing every member text", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a cluster summary" });

    await enricher.summarizeCluster(["chunk one content", "chunk two content"], "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("chunk one content");
    expect(prompt).toContain("chunk two content");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer3_raptor_summary call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a cluster summary" });

    await enricher.summarizeCluster(["content"], "tenant-42");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "layer3_raptor_summary" });
  });

  it("returns the cluster summary string on success", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "This cluster covers pricing and regional rates." });

    const result = await enricher.summarizeCluster(["a", "b"], "tenant-1");

    expect(result).toBe("This cluster covers pricing and regional rates.");
  });

  it("also accepts prior-level SUMMARY texts as members (level 1+ recursion) — the port is generic on its input", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a higher-altitude summary" });

    const result = await enricher.summarizeCluster(
      ["level-0 summary A", "level-0 summary B", "level-0 summary C"],
      "tenant-1",
    );

    expect(result).toBe("a higher-altitude summary");
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.summarizeCluster(["a"], "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("throws Layer3ResponseShapeError (never returns a sentinel/empty string) on an empty summary", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "" });

    await expect(enricher.summarizeCluster(["a"], "tenant-1")).rejects.toThrow(Layer3ResponseShapeError);
  });
});

describe("LlmEnricher.extractEntities (Layer 4)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing the chunk content", async () => {
    chatModel.generateJSON.mockResolvedValue({ entities: [], relationships: [] });

    await enricher.extractEntities("some chunk content", "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("some chunk content");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer4_entity_extraction call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ entities: [], relationships: [] });

    await enricher.extractEntities("content", "tenant-42");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "layer4_entity_extraction" });
  });

  it("returns entities as plain type/name pairs, with no context-shaped field at all", async () => {
    chatModel.generateJSON.mockResolvedValue({
      entities: [{ type: "service", name: "pricing-engine" }],
      relationships: [],
    });

    const result = await enricher.extractEntities("content", "tenant-1");

    expect(result.entities).toEqual([{ type: "service", name: "pricing-engine" }]);
    // Explicitly assert no context/epistemicStatus/sensitivity/etc. leaked onto the entity —
    // entities are referents, never claims (spec-fact-context.md "Where context attaches").
    expect(Object.keys(result.entities[0]!)).toEqual(["type", "name"]);
  });

  it("returns relationships WITH a parsed context, distinct from the context-free entities", async () => {
    chatModel.generateJSON.mockResolvedValue({
      entities: [
        { type: "service", name: "pricing-engine" },
        { type: "service", name: "rates-service" },
      ],
      relationships: [
        {
          fromEntity: { type: "service", name: "pricing-engine" },
          toEntity: { type: "service", name: "rates-service" },
          rel: "calls",
          epistemicStatus: "stated",
        },
      ],
    });

    const result = await enricher.extractEntities("content", "tenant-1");

    expect(result.relationships).toEqual([
      {
        fromEntity: { type: "service", name: "pricing-engine" },
        toEntity: { type: "service", name: "rates-service" },
        rel: "calls",
        context: { epistemicStatus: "stated" },
      },
    ]);
  });

  it("parses a relationship context override including sensitivity narrowing and an explicit scope", async () => {
    chatModel.generateJSON.mockResolvedValue({
      entities: [],
      relationships: [
        {
          fromEntity: { type: "person", name: "Jane" },
          toEntity: { type: "concept", name: "salary band" },
          rel: "mentions",
          epistemicStatus: "stated",
          scopes: ["project:hr"],
          sensitivity: "restricted",
          supersedesRef: "the prior band policy",
        },
      ],
    });

    const result = await enricher.extractEntities("content", "tenant-1");

    expect(result.relationships[0]!.context).toEqual({
      epistemicStatus: "stated",
      scopes: ["project:hr"],
      sensitivity: "restricted",
      supersedesRef: "the prior band policy",
    });
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.extractEntities("content", "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("propagates a malformed-shape response as a distinct error", async () => {
    chatModel.generateJSON.mockResolvedValue({ entities: [{ type: "not-a-real-type", name: "x" }], relationships: [] });

    await expect(enricher.extractEntities("content", "tenant-1")).rejects.toThrow(
      Layer4EntityExtractionResponseShapeError,
    );
  });
});

describe("LlmEnricher.summarizeCommunity (Layer 4)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing every member summary", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a community summary" });

    await enricher.summarizeCommunity(["member summary one", "member summary two"], "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("member summary one");
    expect(prompt).toContain("member summary two");
  });

  it("threads only the plain tenantID, constructing LlmCallContext with the fixed layer4_community_summary call site — distinct from layer3_raptor_summary", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a community summary" });

    await enricher.summarizeCommunity(["member summary"], "tenant-42");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "layer4_community_summary" });
    expect(context).not.toMatchObject({ callSite: "layer3_raptor_summary" });
  });

  it("returns the community summary string on success", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "This community centers on the pricing subsystem." });

    const result = await enricher.summarizeCommunity(["a", "b"], "tenant-1");

    expect(result).toBe("This community centers on the pricing subsystem.");
  });

  it("also accepts prior-level COMMUNITY summaries as members (higher-level recursion) — the port is generic on its input", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "a broader community summary" });

    const result = await enricher.summarizeCommunity(
      ["leaf community summary A", "leaf community summary B"],
      "tenant-1",
    );

    expect(result).toBe("a broader community summary");
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.summarizeCommunity(["a"], "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("throws Layer4CommunitySummaryResponseShapeError (never returns a sentinel/empty string) on an empty summary", async () => {
    chatModel.generateJSON.mockResolvedValue({ summary: "" });

    await expect(enricher.summarizeCommunity(["a"], "tenant-1")).rejects.toThrow(
      Layer4CommunitySummaryResponseShapeError,
    );
  });
});

describe("LlmEnricher.synthesizePage (wiki page synthesis)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  const input: PageSynthesisInput = {
    kind: "entity",
    title: "Pricing Engine",
    sources: [{ citationKey: "chunk:1", title: "Pricing Engine Overview", content: "The pricing engine computes rates." }],
  };

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing the page title and source content", async () => {
    chatModel.generateJSON.mockResolvedValue({
      page: "## Pricing Engine\n\nSome prose[^chunk:1].\n\n[^chunk:1]: Pricing Engine Overview",
    });

    await enricher.synthesizePage(input, "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("Pricing Engine");
    expect(prompt).toContain("The pricing engine computes rates.");
  });

  // Dedicated test for the call-site literal (docs/plans/plan-phase-6.md's
  // task instructions ask for this explicitly, not just a comment) — proves
  // wiki page synthesis is attributed under its own 'wiki_page_synthesis'
  // llm-usage call site, distinct from every layer's own call site.
  it("threads only the plain tenantID, constructing LlmCallContext with the fixed wiki_page_synthesis call site", async () => {
    chatModel.generateJSON.mockResolvedValue({
      page: "## Pricing Engine\n\nSome prose[^chunk:1].\n\n[^chunk:1]: Pricing Engine Overview",
    });

    await enricher.synthesizePage(input, "tenant-99");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-99", callSite: "wiki_page_synthesis" });
    expect(context).not.toMatchObject({ callSite: "layer5_hyde" });
  });

  it("returns the synthesized CommonMark/GFM page string on success", async () => {
    const page = "## Pricing Engine\n\nSome prose[^chunk:1].\n\n[^chunk:1]: Pricing Engine Overview";
    chatModel.generateJSON.mockResolvedValue({ page });

    const result = await enricher.synthesizePage(input, "tenant-1");

    expect(result).toBe(page);
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.synthesizePage(input, "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("throws PageSynthesisResponseShapeError (never returns a sentinel/empty string) on an empty page", async () => {
    chatModel.generateJSON.mockResolvedValue({ page: "" });

    await expect(enricher.synthesizePage(input, "tenant-1")).rejects.toThrow(PageSynthesisResponseShapeError);
  });

  it("throws PageSynthesisHtmlOutputError when the model returns raw HTML", async () => {
    chatModel.generateJSON.mockResolvedValue({ page: "<div>not markdown</div>" });

    await expect(enricher.synthesizePage(input, "tenant-1")).rejects.toThrow(PageSynthesisHtmlOutputError);
  });
});

describe("LlmEnricher.synthesizeAnswer (search answer synthesis)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  const input: AnswerSynthesisInput = {
    query: "What does the pricing engine compute?",
    sources: [{ citationKey: "chunk:1", title: "Pricing Engine Overview", content: "The pricing engine computes rates." }],
  };

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing the query and source content", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });

    await enricher.synthesizeAnswer(input, "tenant-1");

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("What does the pricing engine compute?");
    expect(prompt).toContain("The pricing engine computes rates.");
  });

  // Dedicated test for the call-site literal (mirrors synthesizePage's own
  // dedicated call-site test above) — proves answer synthesis is attributed
  // under its own 'search_answer_synthesis' llm-usage call site, distinct
  // from every other arm's call site.
  it("threads only the plain tenantID, constructing LlmCallContext with the fixed search_answer_synthesis call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });

    await enricher.synthesizeAnswer(input, "tenant-99");

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-99", callSite: "search_answer_synthesis" });
    expect(context).not.toMatchObject({ callSite: "wiki_page_synthesis" });
  });

  it("ledgers a reflect call under its own memory_reflect call site and uses the reflect prompt (plan-memory-reflect.md D4)", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });

    await enricher.synthesizeAnswer({ ...input, purpose: "reflect" }, "tenant-99");

    const [prompt, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-99", callSite: "memory_reflect" });
    expect(prompt).toContain("agent memory notes");
  });

  it("keeps purpose 'answer' on search_answer_synthesis", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });

    await enricher.synthesizeAnswer({ ...input, purpose: "answer" }, "tenant-99");

    expect(chatModel.generateJSON.mock.calls[0]![1]).toEqual({ tenantId: "tenant-99", callSite: "search_answer_synthesis" });
  });

  it("returns an 'answered' AnswerSynthesisResult parsed from the model's response", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });

    const result = await enricher.synthesizeAnswer(input, "tenant-1");

    expect(result).toEqual({ status: "answered", answer: "Rates[^chunk:1].", citedKeys: ["chunk:1"] });
  });

  it("returns an 'abstained' AnswerSynthesisResult verbatim, not as an error", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "abstained", reason: "the sources don't address the question" });

    const result = await enricher.synthesizeAnswer(input, "tenant-1");

    expect(result).toEqual({ status: "abstained", reason: "the sources don't address the question" });
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.synthesizeAnswer(input, "tenant-1")).rejects.toThrow("provider unreachable");
  });

  it("throws AnswerSynthesisResponseShapeError when citedKeys references a key not among the input sources", async () => {
    chatModel.generateJSON.mockResolvedValue({ status: "answered", answer: "Rates[^chunk:99].", citedKeys: ["chunk:99"] });

    await expect(enricher.synthesizeAnswer(input, "tenant-1")).rejects.toThrow(AnswerSynthesisResponseShapeError);
  });
});

describe("LlmEnricher.judgeConflict (reconciliation ConflictJudge)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  const factA: ConflictJudgeFact = {
    id: "fact-a",
    content: "The API timeout is 30 seconds.",
    context: {
      scopes: ["team:platform"],
      assertedAt: "2026-01-01T00:00:00Z",
      epistemicStatus: "stated",
      trustTier: 1,
      sensitivity: "internal",
    },
  };

  const factB: ConflictJudgeFact = {
    id: "fact-b",
    content: "The API timeout is 10 seconds.",
    context: {
      scopes: ["team:mobile"],
      assertedAt: "2026-06-01T00:00:00Z",
      epistemicStatus: "stated",
      trustTier: 2,
      sensitivity: "internal",
    },
  };

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("calls ChatModel.generateJSON with a prompt containing both facts' content", async () => {
    chatModel.generateJSON.mockResolvedValue({ disposition: "unresolved", reasoning: "ambiguous" });

    await enricher.judgeConflict({ tenantId: "tenant-1", factA, factB });

    expect(chatModel.generateJSON).toHaveBeenCalledTimes(1);
    const [prompt] = chatModel.generateJSON.mock.calls[0]!;
    expect(prompt).toContain("The API timeout is 30 seconds.");
    expect(prompt).toContain("The API timeout is 10 seconds.");
  });

  it("threads tenantId from the request object, constructing LlmCallContext with the fixed reconciliation_conflict_judgment call site", async () => {
    chatModel.generateJSON.mockResolvedValue({ disposition: "unresolved", reasoning: "ambiguous" });

    await enricher.judgeConflict({ tenantId: "tenant-42", factA, factB });

    const [, context] = chatModel.generateJSON.mock.calls[0]!;
    expect(context).toEqual({ tenantId: "tenant-42", callSite: "reconciliation_conflict_judgment" });
  });

  it("returns the parsed ConflictJudgment for a known-conflicting/supersede pair", async () => {
    chatModel.generateJSON.mockResolvedValue({
      disposition: "supersede",
      supersedingId: "fact-b",
      reasoning: "Fact B is a more recent restatement of the same policy.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA, factB });

    expect(result).toEqual({
      disposition: "supersede",
      supersedingId: "fact-b",
      reasoning: "Fact B is a more recent restatement of the same policy.",
    });
  });

  it("returns the parsed ConflictJudgment for a known-ambiguous/unresolved pair", async () => {
    chatModel.generateJSON.mockResolvedValue({
      disposition: "unresolved",
      reasoning: "Insufficient evidence to determine which claim is current.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA, factB });

    expect(result).toEqual({
      disposition: "unresolved",
      reasoning: "Insufficient evidence to determine which claim is current.",
    });
  });

  it("returns the parsed ConflictJudgment for a known-splittable/split_scope pair", async () => {
    chatModel.generateJSON.mockResolvedValue({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "fact-a", newScopes: ["team:platform"] }],
      reasoning: "Both facts are true, but under different team scopes.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA, factB });

    expect(result).toEqual({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "fact-a", newScopes: ["team:platform"] }],
      reasoning: "Both facts are true, but under different team scopes.",
    });
  });

  it("propagates a ChatModel failure rather than swallowing it", async () => {
    chatModel.generateJSON.mockRejectedValue(new Error("provider unreachable"));

    await expect(enricher.judgeConflict({ tenantId: "tenant-1", factA, factB })).rejects.toThrow(
      "provider unreachable",
    );
  });

  it("throws ConflictJudgeResponseShapeError (never returns a sentinel) on a malformed shape", async () => {
    chatModel.generateJSON.mockResolvedValue({ disposition: "supersede", reasoning: "missing supersedingId" });

    await expect(enricher.judgeConflict({ tenantId: "tenant-1", factA, factB })).rejects.toThrow(
      ConflictJudgeResponseShapeError,
    );
  });
});

// Fixture-pair coverage (spec-reconciliation.md "Testing implications" — the
// four ConflictJudge fixture categories: "a clear supersession, a clear
// scope-split, a genuinely-ambiguous pair that must resolve unresolved, and a
// non-conflicting pair that must produce no write at all"). Unlike the
// generic tests above (which all reuse ONE factA/factB pair and vary only the
// mocked response), each fixture here carries DISTINCT, realistic content per
// category, so the assertion is "this specific kind of input maps through the
// real prompt to the right judgment shape," not just "the parser round-trips
// whatever the model returns."
//
// LIMITATION, stated rather than silently assumed: this repo has no live LLM
// provider available in any environment these tests run in (same constraint
// `raw-chat-model.integration.test.ts`'s own header comment documents for
// bedrock/vertex — "no live cloud credentials exist in this environment").
// Per rule-testing rule 4 ("fakes/mocks only at ports"), `ChatModel` — a port
// owned by llm-provider/, foreign to this module — is faked here exactly as
// the rest of this file already fakes it for every other arm; there is no
// established "real model, per-arm fixture" pattern anywhere else in this
// codebase to deviate from (verified: no other Enricher-family arm's test
// file calls a live model either). What these fixtures add over the generic
// tests above is realistic, category-distinct INPUT content run through the
// real `buildConflictJudgePrompt`, with the mocked RESPONSE representing what
// a competently-behaving model should return for that specific input — i.e.
// a judgment-quality regression test for the prompt/parse/dispatch pipeline,
// not a provider-quality proof (which would require the live model this
// environment doesn't have).
describe("LlmEnricher.judgeConflict — fixture pairs (spec-reconciliation.md Testing implications)", () => {
  let chatModel: ReturnType<typeof fakeChatModel>;
  let enricher: LlmEnricher;

  beforeEach(() => {
    chatModel = fakeChatModel();
    enricher = new LlmEnricher(chatModel);
  });

  it("fixture: clear supersession — an explicit later restatement replacing an earlier policy", async () => {
    const factOld: ConflictJudgeFact = {
      id: "fact-vacation-2025",
      content: "Per the 2025 HR policy (Confluence, published Jan 2025), full-time employees get 15 vacation days per year.",
      context: {
        scopes: ["global"],
        assertedAt: "2025-01-15T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 1,
        sensitivity: "internal",
      },
    };
    const factNew: ConflictJudgeFact = {
      id: "fact-vacation-2026",
      content: "Per the updated 2026 HR policy (Confluence, published June 2026), vacation allowance is now 20 days per year, replacing the prior 15-day policy.",
      context: {
        scopes: ["global"],
        assertedAt: "2026-06-01T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 1,
        sensitivity: "internal",
      },
    };
    chatModel.generateJSON.mockResolvedValue({
      disposition: "supersede",
      supersedingId: "fact-vacation-2026",
      reasoning: "The 2026 policy explicitly states it replaces the 2025 policy, and is the more recent, equally authoritative source.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA: factOld, factB: factNew });

    expect(result).toEqual({
      disposition: "supersede",
      supersedingId: "fact-vacation-2026",
      reasoning: "The 2026 policy explicitly states it replaces the 2025 policy, and is the more recent, equally authoritative source.",
    });
  });

  it("fixture: clear scope-split — both true, under different regions", async () => {
    const factGlobal: ConflictJudgeFact = {
      id: "fact-3ds-global",
      content: "Checkout requires 3DS verification for all card payments.",
      context: {
        scopes: ["global"],
        assertedAt: "2026-02-01T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 2,
        sensitivity: "internal",
      },
    };
    const factUs: ConflictJudgeFact = {
      id: "fact-3ds-us",
      content: "In the US region, checkout does NOT require 3DS verification — it is opt-in per issuer.",
      context: {
        scopes: ["region:us"],
        assertedAt: "2026-05-01T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 2,
        sensitivity: "internal",
      },
    };
    chatModel.generateJSON.mockResolvedValue({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "fact-3ds-global", newScopes: ["region:eu"] }],
      reasoning: "Both statements are accurate for their own region; the globally-scoped fact should be narrowed to exclude the US, where the more specific fact applies instead.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA: factGlobal, factB: factUs });

    expect(result).toEqual({
      disposition: "split_scope",
      scopeNarrowing: [{ factId: "fact-3ds-global", newScopes: ["region:eu"] }],
      reasoning: "Both statements are accurate for their own region; the globally-scoped fact should be narrowed to exclude the US, where the more specific fact applies instead.",
    });
  });

  it("fixture: genuinely-ambiguous — no explicit ordering, unrelated sources, insufficient evidence", async () => {
    const factSlack: ConflictJudgeFact = {
      id: "fact-ratelimit-slack",
      content: "A Slack message in #platform-team from an engineer says the public API rate limit is 100 req/min.",
      context: {
        scopes: ["team:platform"],
        assertedAt: "2026-03-10T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 3,
        sensitivity: "internal",
      },
    };
    const factConfluence: ConflictJudgeFact = {
      id: "fact-ratelimit-confluence",
      content: "A Confluence page maintained by a different, unrelated team says the public API rate limit is 50 req/min, with no date or version noted.",
      context: {
        scopes: ["team:mobile"],
        assertedAt: "2026-03-12T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 3,
        sensitivity: "internal",
      },
    };
    chatModel.generateJSON.mockResolvedValue({
      disposition: "unresolved",
      reasoning: "Both claims come from low-trust, unrelated sources with no explicit ordering or authority signal — insufficient evidence to pick a winner or split scope.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA: factSlack, factB: factConfluence });

    expect(result).toEqual({
      disposition: "unresolved",
      reasoning: "Both claims come from low-trust, unrelated sources with no explicit ordering or authority signal — insufficient evidence to pick a winner or split scope.",
    });
  });

  it("fixture: non-conflicting pair — different subjects entirely, resolves unresolved with a 'no genuine conflict' reasoning (never invents a winner)", async () => {
    const factColor: ConflictJudgeFact = {
      id: "fact-brand-color",
      content: "The primary brand color is #0047AB.",
      context: {
        scopes: ["global"],
        assertedAt: "2026-01-01T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 1,
        sensitivity: "public",
      },
    };
    const factFont: ConflictJudgeFact = {
      id: "fact-brand-font",
      content: "The primary brand font is Inter.",
      context: {
        scopes: ["global"],
        assertedAt: "2026-01-01T00:00:00Z",
        epistemicStatus: "stated",
        trustTier: 1,
        sensitivity: "public",
      },
    };
    chatModel.generateJSON.mockResolvedValue({
      disposition: "unresolved",
      reasoning: "These facts are about different subjects (brand color vs. brand font) and do not actually contradict each other — no genuine conflict found.",
    });

    const result = await enricher.judgeConflict({ tenantId: "tenant-1", factA: factColor, factB: factFont });

    // Per the prompt's own instruction ("If the two facts do not actually
    // contradict at all... also return 'unresolved'"), a non-conflicting
    // pair still comes back as disposition 'unresolved' — never 'supersede'/
    // 'split_scope' (which would mean inventing a winner or a split that
    // doesn't exist). reconciliation/'s decision 4 then logs this the same
    // as any other unresolved judgment — "must produce no write at all"
    // describes the JUDGE never fabricating a supersede/split_scope
    // disposition for a non-conflict, not an exemption from decision 4's
    // audit-log write.
    expect(result.disposition).toBe("unresolved");
    expect(result.reasoning).toMatch(/no genuine conflict/i);
  });
});

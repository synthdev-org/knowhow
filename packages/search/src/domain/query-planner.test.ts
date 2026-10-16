// Unit tests for QueryPlanner + RuleBasedClassifier (spec-search.md "Query
// planning"; docs/plans/plan-phase-4.md "B. ... stage 1"). The RULE
// (symbol-like ⇒ raw) is normative; these tests pin the shipped v1
// RuleBasedClassifier's mechanism, which is swappable behind QueryClassifier.

import { describe, expect, it, vi } from "vitest";
import { MULTI_HOP_MARKERS, QueryPlanner, RuleBasedClassifier } from "./query-planner.js";

describe("QueryPlanner + RuleBasedClassifier", () => {
  const planner = new QueryPlanner(new RuleBasedClassifier());

  describe("symbol-like input ⇒ raw plan (normative rule)", () => {
    it.each([
      ["IndexQuery.searchCandidates()", "function-call + dotted access"],
      ["namespace::Resolver", "namespace/scope resolution"],
      ["src/domain/ranking-policy.ts", "path-like segments"],
      ["getUserById", "camelCase identifier"],
      ["fetch_all_documents", "snake_case identifier"],
      ["_private_field", "snake_case identifier with a leading underscore"],
      ["__init__", "snake_case identifier that is entirely underscore-delimited"],
      // Isolated single-pattern cases below: each string triggers exactly
      // one SYMBOL_LIKE_PATTERNS entry and none of the others, so each one
      // pins that specific regex rather than riding on another pattern's
      // match (the combined examples above can't distinguish a narrowed
      // regex from a correct one when a second pattern also matches).
      ["search(query)", "function-call syntax only, no dot/slash/casing"],
      ["config.yaml", "dotted access only, no parens/slash/casing"],
      ["/a/b", "minimal path with single-char segments on both sides"],
      ["/abc/d", "path with a multi-char first segment"],
      ["/a/", "path with a trailing separator and no trailing segment"],
    ])("%s ⇒ raw (%s)", (query) => {
      const plan = planner.plan(query);
      expect(plan.strategy).toBe("raw");
      expect(plan.isSymbolLike).toBe(true);
    });
  });

  describe("ordinary prose ⇒ HyDE-eligible", () => {
    it.each([
      ["How do I reset my password?"],
      ["What is the current pricing model for parking reservations"],
      ["Summarize the Q3 roadmap decisions"],
    ])("%s ⇒ hyde", (query) => {
      const plan = planner.plan(query);
      expect(plan.strategy).toBe("hyde");
      expect(plan.isSymbolLike).toBe(false);
    });
  });

  describe("question-shaped detection", () => {
    it("detects an interrogative lead word with no trailing '?'", () => {
      const plan = planner.plan("What is the timeout for the pricing engine");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });

    it("detects a trailing '?' with no interrogative lead word", () => {
      const plan = planner.plan("pricing engine timeout value?");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });

    it("does not flag a declarative statement as question-shaped", () => {
      const plan = planner.plan("The pricing engine timeout is 30 seconds");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(false);
    });

    it("a symbol-like query can also be question-shaped (independent signals)", () => {
      const plan = planner.plan("What does IndexQuery.searchCandidates() return?");
      expect(plan.strategy).toBe("raw");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });

    // Every entry in INTERROGATIVE_LEAD_WORDS pins its own literal — a
    // narrowed/emptied set entry only breaks detection for that one word,
    // so each word needs its own case rather than sharing one example.
    describe("recognizes every interrogative lead word in the set", () => {
      it.each([
        "what",
        "why",
        "how",
        "when",
        "where",
        "who",
        "whom",
        "whose",
        "which",
        "is",
        "are",
        "was",
        "were",
        "do",
        "does",
        "did",
        "can",
        "could",
        "should",
        "would",
        "will",
        "has",
        "have",
        "had",
      ])("'%s' as the first word ⇒ question-shaped", (word) => {
        const plan = planner.plan(`${word} scenario detail`);
        expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
      });
    });

    it("strips punctuation attached to the lead word before matching it", () => {
      // "What," (comma glued to the word, no space) must still normalize to
      // "what" and match the interrogative set — pins that the replace-strip
      // regex actually removes disallowed characters rather than mangling
      // the word into something that can never match.
      const plan = planner.plan("What, exactly is happening here");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });

    it("does not treat a lead word made entirely of stripped punctuation as a match", () => {
      // After stripping non a-z/' characters, "..." becomes the empty
      // string. This pins the `firstWord.length > 0` guard: an empty
      // normalized word must never satisfy Set membership by accident.
      const plan = planner.plan("... what happened");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(false);
    });

    it("trims trailing whitespace before checking for a trailing '?'", () => {
      // Trailing spaces after the '?' would make a naive (non-trimmed)
      // `endsWith("?")` check fail, and the lead word here ("pricing") is
      // not interrogative, so only correct trimming produces true.
      const plan = planner.plan("pricing engine timeout value?   ");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });

    it("trims leading whitespace before extracting the lead word", () => {
      // Without trimming, splitting on whitespace yields an empty leading
      // token instead of "what", so this only passes if the text is
      // trimmed before the lead word is extracted.
      const plan = planner.plan("   what is happening");
      expect(plan.isQuestionShapedSeekingQuestions).toBe(true);
    });
  });

  it("handles empty/blank query text without throwing", () => {
    expect(() => planner.plan("")).not.toThrow();
    expect(() => planner.plan("   ")).not.toThrow();

    const blank = planner.plan("   ");
    expect(blank.strategy).toBe("hyde");
    expect(blank.isSymbolLike).toBe(false);
    expect(blank.isQuestionShapedSeekingQuestions).toBe(false);

    const empty = planner.plan("");
    expect(empty.strategy).toBe("hyde");
    expect(empty.isSymbolLike).toBe(false);
    expect(empty.isQuestionShapedSeekingQuestions).toBe(false);
  });

  // Pre-route behavior pin: values captured by running HEAD's (pre-workstream-6)
  // planner on each input; the route work must not change these three fields.
  describe("regression: strategy/isSymbolLike/isQuestionShapedSeekingQuestions unchanged from pre-route planner", () => {
    it.each([
    ["IndexQuery.searchCandidates()", "raw", true, false],
    ["namespace::Resolver", "raw", true, false],
    ["src/domain/ranking-policy.ts", "raw", true, false],
    ["getUserById", "raw", true, false],
    ["fetch_all_documents", "raw", true, false],
    ["_private_field", "raw", true, false],
    ["__init__", "raw", true, false],
    ["search(query)", "raw", true, false],
    ["config.yaml", "raw", true, false],
    ["/a/b", "raw", true, false],
    ["/abc/d", "raw", true, false],
    ["/a/", "raw", true, false],
    ["How do I reset my password?", "hyde", false, true],
    ["What is the current pricing model for parking reservations", "hyde", false, true],
    ["Summarize the Q3 roadmap decisions", "hyde", false, false],
    ["What is the timeout for the pricing engine", "hyde", false, true],
    ["pricing engine timeout value?", "hyde", false, true],
    ["The pricing engine timeout is 30 seconds", "hyde", false, false],
    ["What does IndexQuery.searchCandidates() return?", "raw", true, true],
    ["What, exactly is happening here", "hyde", false, true],
    ["... what happened", "hyde", false, false],
    ["pricing engine timeout value?   ", "hyde", false, true],
    ["   what is happening", "hyde", false, true],
    ["", "hyde", false, false],
    ["   ", "hyde", false, false],
    ["pricing engine timeout", "hyde", false, false],
    ["what is pricing", "hyde", false, true],
    ["billing versus invoicing", "hyde", false, false],
    ["why? how?", "hyde", false, true],
    ] as const)("%j ⇒ %s, symbol=%s, question=%s", (query, strategy, isSymbolLike, isQuestion) => {
      const plan = planner.plan(query);
      expect([plan.strategy, plan.isSymbolLike, plan.isQuestionShapedSeekingQuestions]).toEqual([
        strategy,
        isSymbolLike,
        isQuestion,
      ]);
    });
  });

  describe("route classification (inert; plan-workstream-6 D2)", () => {
    const route = (q: string) => planner.plan(q).route;
    const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");

    it("routes 1-4 plain tokens to lookup and 5 to standard", () => {
      expect(route("pricing engine timeout")).toBe("lookup");
      expect(route("pricing engine timeout value")).toBe("lookup");
      expect(route("pricing engine timeout value limits")).toBe("standard");
    });

    it("routes 11 tokens to standard and 12 to complex", () => {
      expect(route(words(11))).toBe("standard");
      expect(route(words(12))).toBe("complex");
    });

    it("never routes a question-shaped query to lookup", () => {
      expect(route("what is pricing")).toBe("standard");
      expect(route("pricing timeout?")).toBe("standard");
    });

    it("never routes a symbol-like query to lookup or complex", () => {
      expect(route("getUserById")).toBe("standard");
      expect(route(`getUserById and ${words(14)}`)).toBe("standard");
    });

    it.each([
      ["billing versus invoicing"],
      ["Billing VS invoicing"],
      ["difference between plans"],
      ["the Impact of, caching"],
      ["auth, and sessions"],
    ])("treats a multi-hop marker as complex: %s", (q) => {
      expect(route(q)).toBe("complex");
    });

    it("routes more than one '?' to complex", () => {
      expect(route("why? how?")).toBe("complex");
    });

    it("routes empty and whitespace-only input to standard", () => {
      expect(route("")).toBe("standard");
      expect(route("   \t ")).toBe("standard");
    });

    it("marker scan cost is bounded by the fixed marker list, independent of input size", () => {
      // Structural, not timing: count String.prototype.includes calls during routing.
      // A quadratic/per-token-rescan implementation would scale this with input size.
      const count = (n: number) => {
        const input = "a ".repeat(n);
        const spy = vi.spyOn(String.prototype, "includes");
        let routed: string;
        try {
          routed = route(input);
        } finally {
          spy.mockRestore();
        }
        expect(routed).toBe("complex");
        return spy.mock.calls.length;
      };
      const small = count(1_000);
      const large = count(200_000);
      expect(large).toBe(small);
      expect(large).toBeLessThanOrEqual(MULTI_HOP_MARKERS.length + 5);
    });

    it("defaults an absent classifier route to standard and leaves other fields alone", () => {
      const p = new QueryPlanner({ classify: () => ({ isSymbolLike: false, isQuestionShaped: false }) }).plan("x");
      expect(p).toEqual({ strategy: "hyde", isSymbolLike: false, isQuestionShapedSeekingQuestions: false, route: "standard" });
    });
  });
});

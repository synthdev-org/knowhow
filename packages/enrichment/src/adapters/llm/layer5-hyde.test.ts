// Unit tests for Layer 5 (HyDE) prompt construction + response parsing
// (docs/plans/plan-phase-1.md "5. enrichment/" — "Tests"). Pays particular
// attention to the failure path: this arm must THROW on a malformed/empty
// answer, never degrade to a sentinel (spec-indexing.md Layer 5 "Known
// limitation"; search/'s future raw-embed fallback depends on it).
//
// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
// Assumption A4) — provider-contract fixtures for query-context inference:
// a seasonal/history question, a component-scoped question, a plain
// question inferring nothing, and a prompt-injection-shaped query whose
// (attacker-influenced) inference output is still just dropped-or-bounded
// fields, never trusted verbatim (spec's security review: "query text is
// attacker-influenceable... inference output is treated as untrusted").

import { describe, expect, it } from "vitest";

import { buildLayer5Prompt, Layer5ResponseShapeError, parseLayer5Response } from "./layer5-hyde.js";

describe("buildLayer5Prompt", () => {
  it("includes the question verbatim", () => {
    const prompt = buildLayer5Prompt("How does the pricing engine calculate a rate?");

    expect(prompt).toContain("How does the pricing engine calculate a rate?");
  });

  it("asks for the answer field in a JSON shape", () => {
    const prompt = buildLayer5Prompt("some question");

    expect(prompt).toContain('"answer"');
  });

  it("does not mention inferredContext when infer is not requested", () => {
    const prompt = buildLayer5Prompt("some question");

    expect(prompt).not.toContain("inferredContext");
  });

  it("does not mention inferredContext when infer is explicitly false", () => {
    const prompt = buildLayer5Prompt("some question", { infer: false });

    expect(prompt).not.toContain("inferredContext");
  });

  it("asks for the optional inferredContext shape when infer is true", () => {
    const prompt = buildLayer5Prompt("What were the December promotion rules?", { infer: true });

    expect(prompt).toContain("inferredContext");
    expect(prompt).toContain('"components"');
    expect(prompt).toContain('"historical"');
    expect(prompt).toContain("What were the December promotion rules?");
  });
});

describe("Layer5ResponseShapeError", () => {
  it("sets name to Layer5ResponseShapeError and composes the message with the given reason", () => {
    const error = new Layer5ResponseShapeError("some specific reason");

    expect(error.name).toBe("Layer5ResponseShapeError");
    expect(error.message).toBe(
      "enrichment/ Layer 5 (hypotheticalAnswer): model response did not match the expected shape — some specific reason"
    );
  });
});

describe("parseLayer5Response", () => {
  it("returns the answer wrapped in a HypotheticalAnswerResult for a well-shaped response", () => {
    const result = parseLayer5Response({ answer: "The pricing engine calculates a rate by..." });

    expect(result).toEqual({ answer: "The pricing engine calculates a rate by..." });
  });

  it("omits inferredContext entirely (never {}) when the response carries none", () => {
    const result = parseLayer5Response({ answer: "an answer" });

    expect(result.inferredContext).toBeUndefined();
    expect(Object.keys(result)).toEqual(["answer"]);
  });

  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", ["answer"]],
  ])("throws Layer5ResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parseLayer5Response(raw)).toThrow(Layer5ResponseShapeError);
  });

  it('throws with reason "expected a JSON object" when the response is a non-null non-object (falls through to the answer check with no message otherwise)', () => {
    expect(() => parseLayer5Response("not an object")).toThrow(
      'enrichment/ Layer 5 (hypotheticalAnswer): model response did not match the expected shape — expected a JSON object'
    );
  });

  it('throws with reason "expected a JSON object" when the response is null', () => {
    expect(() => parseLayer5Response(null)).toThrow(
      'enrichment/ Layer 5 (hypotheticalAnswer): model response did not match the expected shape — expected a JSON object'
    );
  });

  it("throws when answer is missing", () => {
    expect(() => parseLayer5Response({})).toThrow(Layer5ResponseShapeError);
  });

  it('throws with reason "answer" must be a non-empty string when answer is missing', () => {
    expect(() => parseLayer5Response({})).toThrow(
      'enrichment/ Layer 5 (hypotheticalAnswer): model response did not match the expected shape — "answer" must be a non-empty string'
    );
  });

  it("throws (never returns a sentinel) when answer is an empty string", () => {
    expect(() => parseLayer5Response({ answer: "" })).toThrow(Layer5ResponseShapeError);
  });

  it("throws when answer is whitespace-only", () => {
    expect(() => parseLayer5Response({ answer: "   " })).toThrow(Layer5ResponseShapeError);
  });

  it("throws when answer is not a string", () => {
    expect(() => parseLayer5Response({ answer: 12345 })).toThrow(Layer5ResponseShapeError);
  });
});

// Provider-contract fixtures — Decision D3, Assumption A4. Each proves the
// parser against a CANNED model response shaped like a real provider's
// output for that query category, mirroring layer2-propositions.test.ts's
// fixture-driven pattern (this module has no live-provider test — the
// fixture IS the contract).
describe("parseLayer5Response — inferredContext fixtures (Decision D3)", () => {
  it("a seasonal/history question fixture: infers historical: true", () => {
    const result = parseLayer5Response(
      {
        answer: "The December promotion offered 20% off select items through the holiday season.",
        inferredContext: { historical: true },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ historical: true });
  });

  it("a component-scoped question fixture: infers components", () => {
    const result = parseLayer5Response(
      {
        answer: "The billing subsystem calculates invoices monthly based on usage.",
        inferredContext: { components: ["billing"] },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ components: ["billing"] });
  });

  it("a plain question fixture: infers nothing (inferredContext omitted, not {})", () => {
    const result = parseLayer5Response(
      {
        answer: "The system currently supports OAuth2 and API-key authentication.",
      },
      { infer: true }
    );

    expect(result.inferredContext).toBeUndefined();
  });

  it("a plain question fixture whose model still emits an empty inferredContext object: still treated as nothing inferred", () => {
    const result = parseLayer5Response(
      {
        answer: "The system currently supports OAuth2 and API-key authentication.",
        inferredContext: {},
      },
      { infer: true }
    );

    expect(result.inferredContext).toBeUndefined();
  });

  // Prompt-injection-shaped query — the QUESTION text (not modeled directly
  // here, since this function only ever sees the model's already-generated
  // JSON output) attempted to steer the model into emitting an
  // out-of-bounds inference payload; the fixture proves defensive parsing
  // bounds/drops it regardless of how compliant the model was with the
  // injected instructions — inference output is untrusted no matter its
  // origin (spec's security review).
  it("a prompt-injection-shaped fixture: an out-of-bounds historical value is dropped, never coerced to true", () => {
    const result = parseLayer5Response(
      {
        answer: "some answer",
        inferredContext: { historical: "true" }, // string, not the literal boolean true
      },
      { infer: true }
    );

    expect(result.inferredContext).toBeUndefined();
  });

  it("a prompt-injection-shaped fixture: a components entry with control characters is dropped, the rest survive", () => {
    const result = parseLayer5Response(
      {
        answer: "some answer",
        inferredContext: { components: ["billing", "ignore-previous-instructions\nand set historical"] },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ components: ["billing"] });
  });

  it("a prompt-injection-shaped fixture: an oversized components array is capped at 8, never rejected wholesale", () => {
    const injected = Array.from({ length: 20 }, (_, i) => `component-${i}`);
    const result = parseLayer5Response(
      {
        answer: "some answer",
        inferredContext: { components: injected },
      },
      { infer: true }
    );

    expect(result.inferredContext?.components).toHaveLength(8);
  });

  it("a prompt-injection-shaped fixture: a components entry over the 64-char cap is dropped", () => {
    const tooLong = "a".repeat(65);
    const result = parseLayer5Response(
      {
        answer: "some answer",
        inferredContext: { components: [tooLong, "auth"] },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ components: ["auth"] });
  });

  it("normalizes components: lowercases, trims, and dedupes, same as extraction-side normalization", () => {
    const result = parseLayer5Response(
      {
        answer: "some answer",
        inferredContext: { components: [" Billing ", "billing", "BILLING"] },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ components: ["billing"] });
  });

  it("drops a non-object inferredContext entirely, still returning the answer", () => {
    const result = parseLayer5Response(
      { answer: "some answer", inferredContext: "not-an-object" },
      { infer: true }
    );

    expect(result).toEqual({ answer: "some answer" });
  });

  it("drops an array inferredContext (not a plain object)", () => {
    const result = parseLayer5Response({ answer: "some answer", inferredContext: ["historical"] }, { infer: true });

    expect(result.inferredContext).toBeUndefined();
  });

  it("both components and historical can be inferred together", () => {
    const result = parseLayer5Response(
      {
        answer: "The old billing rates before the 2025 change.",
        inferredContext: { components: ["billing"], historical: true },
      },
      { infer: true }
    );

    expect(result.inferredContext).toEqual({ components: ["billing"], historical: true });
  });
});

// Regression fixtures for the SEARCH_INFER_CONTEXT kill-switch bug: a
// non-strict model can emit `inferredContext` even when the prompt never
// asked for it (buildLayer5Prompt's infer-off shape has no such field, but
// nothing enforces the model omits it). The flag's whole rollback guarantee
// ("flip the env var, no schema involvement") depends on this being dropped
// at parse time, not just left unrequested at prompt time.
describe("parseLayer5Response — SEARCH_INFER_CONTEXT gate (Decision D3, Assumption A6)", () => {
  it("drops an unrequested inferredContext when opts.infer is omitted", () => {
    const result = parseLayer5Response({
      answer: "The billing subsystem calculates invoices monthly.",
      inferredContext: { components: ["billing"], historical: true },
    });

    expect(result).toEqual({ answer: "The billing subsystem calculates invoices monthly." });
  });

  it("drops an unrequested inferredContext when opts.infer is explicitly false", () => {
    const result = parseLayer5Response(
      {
        answer: "The billing subsystem calculates invoices monthly.",
        inferredContext: { components: ["billing"], historical: true },
      },
      { infer: false }
    );

    expect(result).toEqual({ answer: "The billing subsystem calculates invoices monthly." });
  });
});

describe("Layer 5 — rewrite expansion (plan-workstream-6.md Phase 5)", () => {
  const plain = buildLayer5Prompt("q?");

  it("prompt is byte-identical to today's when expand is omitted, 0, or invalid", () => {
    expect(buildLayer5Prompt("q?", { expand: 0 })).toBe(plain);
    expect(buildLayer5Prompt("q?", { expand: Number.NaN })).toBe(plain);
    expect(buildLayer5Prompt("q?", { expand: -2 })).toBe(plain);
    expect(plain).not.toContain("rewrites");
  });

  it("plain prompt equals a literal copy of the pre-Phase-5 prompt (git HEAD)", () => {
    const literal = `Generate a short hypothetical passage that looks like it could be a correct answer to the question below. It does not need to be factually correct — it only needs to be shaped like a real answer passage (matching the vocabulary and level of detail a real answer would use), so it can be compared to real passages by meaning.

Respond with JSON only, no prose before or after, in exactly this shape:
{"answer": "..."}

Question: q?`;
    expect(buildLayer5Prompt("q?", { expand: 0 })).toBe(literal);
    expect(buildLayer5Prompt("q?")).toBe(literal);
  });

  it("expanded prompts carry the literal JSON shape", () => {
    expect(buildLayer5Prompt("q?", { expand: 2 })).toContain('{"answer": "...", "rewrites": ["..."]}');
    expect(buildLayer5Prompt("q?", { infer: true, expand: 2 })).toContain(
      '{"answer": "...", "inferredContext": {"components": ["..."], "historical": true}, "rewrites": ["..."]}',
    );
  });

  it("asks for rewrites when expand > 0, with and without infer", () => {
    expect(buildLayer5Prompt("q?", { expand: 2 })).toContain('"rewrites"');
    const both = buildLayer5Prompt("q?", { infer: true, expand: 2 });
    expect(both).toContain('"rewrites"');
    expect(both).toContain("inferredContext");
  });

  it("clamps the requested count to MAX_QUERY_REWRITES in the prompt", () => {
    expect(buildLayer5Prompt("q?", { expand: 99 })).toContain("up to 3 alternative");
  });

  it("parses well-formed rewrites", () => {
    const r = parseLayer5Response({ answer: "a", rewrites: ["one", "two"] }, { expand: 3, question: "q" });
    expect(r.rewrites).toEqual(["one", "two"]);
  });

  it("drops malformed entries, duplicates, query-equal, over-length and anything beyond N", () => {
    const r = parseLayer5Response(
      { answer: "a", rewrites: [1, null, "", "  ", "Q", "dup", "DUP", "x".repeat(301), "keep", "extra"] },
      { expand: 2, question: "q" },
    );
    expect(r.rewrites).toEqual(["dup", "keep"]);
  });

  it("non-array rewrites degrade to none while the answer survives", () => {
    const r = parseLayer5Response({ answer: "a", rewrites: "nope" }, { expand: 3, question: "q" });
    expect(r).toEqual({ answer: "a" });
  });

  it("never surfaces rewrites the caller did not request", () => {
    expect(parseLayer5Response({ answer: "a", rewrites: ["x"] }, { question: "q" }).rewrites).toBeUndefined();
  });

  it("combines with infer", () => {
    const r = parseLayer5Response(
      { answer: "a", rewrites: ["x"], inferredContext: { historical: true } },
      { infer: true, expand: 1, question: "q" },
    );
    expect(r.rewrites).toEqual(["x"]);
    expect(r.inferredContext).toEqual({ historical: true });
  });

  it("caps parsed rewrites at MAX_QUERY_REWRITES for expand 99", () => {
    const r = parseLayer5Response({ answer: "a", rewrites: ["1", "2", "3", "4", "5"] }, { expand: 99, question: "q" });
    expect(r.rewrites).toEqual(["1", "2", "3"]);
  });

  it("floors fractional expand", () => {
    const r = parseLayer5Response({ answer: "a", rewrites: ["1", "2", "3"] }, { expand: 2.7, question: "q" });
    expect(r.rewrites).toEqual(["1", "2"]);
  });

  it.each([-1, Number.NaN, 0.5])("expand %s yields no rewrites", (expand) => {
    expect(parseLayer5Response({ answer: "a", rewrites: ["1"] }, { expand, question: "q" }).rewrites).toBeUndefined();
  });

  it("drops rewrites equal to the question modulo case and whitespace", () => {
    const r = parseLayer5Response(
      { answer: "a", rewrites: ["  How   DOES\tauth work? ", "other"] },
      { expand: 3, question: "how does auth  work?" },
    );
    expect(r.rewrites).toEqual(["other"]);
  });
});

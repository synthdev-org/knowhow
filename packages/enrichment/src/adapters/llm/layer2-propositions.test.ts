// Unit tests for Layer 2 prompt construction + response parsing (mirrors
// layer1-prefix-fusion.test.ts's structure). No ChatModel involved — these
// are the pure functions `enricher.ts` calls.

import { describe, expect, it } from "vitest";

import { buildLayer2Prompt, Layer2ResponseShapeError, parseLayer2Response } from "./layer2-propositions.js";

describe("buildLayer2Prompt", () => {
  it("includes the chunk content verbatim", () => {
    const prompt = buildLayer2Prompt("Calculate() returns the current rate.");

    expect(prompt).toContain("Calculate() returns the current rate.");
  });

  it("instructs the model to preserve conditional structure as one proposition", () => {
    const prompt = buildLayer2Prompt("some content");

    expect(prompt).toMatch(/keep the whole conditional statement as one proposition/i);
    expect(prompt).toMatch(/never split it/i);
  });

  it("asks for the propositions array and epistemicStatus in a JSON shape", () => {
    const prompt = buildLayer2Prompt("some content");

    expect(prompt).toContain('"propositions"');
    expect(prompt).toContain('"epistemicStatus"');
  });

  it("asks for recurrence and recurrenceHint (Decision D1)", () => {
    const prompt = buildLayer2Prompt("some content");

    expect(prompt).toContain('"recurrence"');
    expect(prompt).toContain('"recurrenceHint"');
    expect(prompt).toMatch(/annual/i);
  });

  it("asks for components (Decision D2)", () => {
    const prompt = buildLayer2Prompt("some content");

    expect(prompt).toContain('"components"');
    expect(prompt).toMatch(/subsystem/i);
  });
});

describe("parseLayer2Response — well-shaped responses", () => {
  it("returns an ExtractedProposition per item, with only epistemicStatus required in context", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "The API timeout is 30 seconds.", epistemicStatus: "stated" }],
    });

    expect(result).toEqual([{ content: "The API timeout is 30 seconds.", context: { epistemicStatus: "stated" } }]);
  });

  it("parses every optional ExtractedContext field when present", () => {
    const result = parseLayer2Response({
      propositions: [
        {
          content: "The mobile app uses a different rate.",
          epistemicStatus: "decided",
          scopes: ["project:mobile"],
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveUntil: "2026-12-31T23:59:59Z",
          environment: "production",
          region: "uk",
          sensitivity: "restricted",
          supersedesRef: "the December 2025 policy",
        },
      ],
    });

    expect(result).toEqual([
      {
        content: "The mobile app uses a different rate.",
        context: {
          epistemicStatus: "decided",
          scopes: ["project:mobile"],
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveUntil: "2026-12-31T23:59:59Z",
          environment: "production",
          region: "uk",
          sensitivity: "restricted",
          supersedesRef: "the December 2025 policy",
        },
      },
    ]);
  });

  it("omits an optional field from the parsed context when the response has it as null", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "A fact.", epistemicStatus: "stated", scopes: null, sensitivity: null, supersedesRef: null },
      ],
    });

    expect(result[0]).toEqual({ content: "A fact.", context: { epistemicStatus: "stated" } });
  });

  it("returns an empty array for a chunk with no factual content", () => {
    const result = parseLayer2Response({ propositions: [] });

    expect(result).toEqual([]);
  });

  it("parses multiple propositions independently", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "Fact one.", epistemicStatus: "stated" },
        { content: "Fact two.", epistemicStatus: "opinion" },
      ],
    });

    expect(result).toHaveLength(2);
    expect(result[0]!.content).toBe("Fact one.");
    expect(result[1]!.content).toBe("Fact two.");
  });
});

describe("parseLayer2Response — conditionality preservation (normative fixture)", () => {
  it("keeps a conditional statement as ONE proposition, never split into a separate unconditional consequence", () => {
    // A FIXED, well-formed LLM response — exactly what a prompt-compliant
    // model should emit for "if the reservation exceeds 24 hours, then late
    // checkout applies": ONE proposition carrying both the condition and the
    // consequence. This guards that the PARSER never fragments a single
    // compound-conditional item into two (spec-fact-context.md axis 9;
    // spec-indexing.md Layer 2's normative conditionality rule).
    const fixedLlmResponse = {
      propositions: [
        {
          content: "If a reservation exceeds 24 hours, then late checkout applies.",
          epistemicStatus: "stated",
        },
      ],
    };

    const result = parseLayer2Response(fixedLlmResponse);

    expect(result).toHaveLength(1);
    expect(result[0]!.content).toContain("If a reservation exceeds 24 hours");
    expect(result[0]!.content).toContain("late checkout applies");
  });

  it("does not fragment a conditional even when other unconditional propositions are present in the same response", () => {
    const fixedLlmResponse = {
      propositions: [
        { content: "The system supports late checkout.", epistemicStatus: "stated" },
        {
          content: "If a reservation exceeds 24 hours, then late checkout applies.",
          epistemicStatus: "stated",
        },
      ],
    };

    const result = parseLayer2Response(fixedLlmResponse);

    expect(result).toHaveLength(2);
    const conditional = result.find((p) => p.content.includes("If a reservation exceeds 24 hours"));
    expect(conditional?.content).toContain("late checkout applies");
    // The consequence never appears as ITS OWN, separate, unconditional item.
    expect(result.filter((p) => p.content === "late checkout applies.")).toHaveLength(0);
  });
});

describe("parseLayer2Response — Decision D1 (annual recurring windows)", () => {
  // Provider-contract fixture (WP1's spec amendment, spec-indexing.md
  // "Annual recurring windows and components"): a seasonal/recurring chunk
  // — a FIXED, well-formed LLM response asserting recurrence + anchor
  // extraction, same fixed-response-fixture pattern as the conditionality
  // fixture above (line 104).
  it("[provider-contract fixture: seasonal/recurring chunk] extracts recurrence + its anchor window", () => {
    const fixedLlmResponse = {
      propositions: [
        {
          content: "The winter promotion runs every December, from the 1st through the 26th.",
          epistemicStatus: "stated",
          effectiveFrom: "2026-12-01T00:00:00Z",
          effectiveUntil: "2026-12-26T00:00:00Z",
          recurrence: "annual",
        },
      ],
    };

    const result = parseLayer2Response(fixedLlmResponse);

    expect(result[0]!.context).toMatchObject({
      recurrence: "annual",
      effectiveFrom: "2026-12-01T00:00:00Z",
      effectiveUntil: "2026-12-26T00:00:00Z",
    });
  });

  // Provider-contract fixture: an invalid-recurrence-value chunk — the
  // model emits a value outside the closed enum ('annual' only, Assumption
  // A1). Asserts the closed-enum DROP behavior: never stored, never thrown
  // (silent degrade — untrusted LLM output, same posture every other
  // extraction field takes).
  it("[provider-contract fixture: invalid-recurrence-value chunk] silently drops an unrecognized recurrence enum value, never throws", () => {
    const fixedLlmResponse = {
      propositions: [
        {
          content: "The maintenance window runs monthly on the first Sunday.",
          epistemicStatus: "stated",
          effectiveFrom: "2026-01-04T00:00:00Z",
          effectiveUntil: "2026-01-05T00:00:00Z",
          recurrence: "monthly",
        },
      ],
    };

    const result = parseLayer2Response(fixedLlmResponse);

    expect(result).toHaveLength(1);
    expect(result[0]!.context.recurrence).toBeUndefined();
    // The rest of the proposition is unaffected — dropping recurrence never
    // drops the fact itself.
    expect(result[0]!.content).toBe("The maintenance window runs monthly on the first Sunday.");
    expect(result[0]!.context.effectiveFrom).toBe("2026-01-04T00:00:00Z");
  });

  it("drops recurrence (not the whole fact) when either anchor bound is missing", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "Renews every spring.", epistemicStatus: "stated", recurrence: "annual", effectiveFrom: "2026-03-01T00:00:00Z" },
      ],
    });

    expect(result[0]!.context.recurrence).toBeUndefined();
  });

  it("drops recurrence when the anchor span is >= 1 year", () => {
    const result = parseLayer2Response({
      propositions: [
        {
          content: "Always in effect.",
          epistemicStatus: "stated",
          recurrence: "annual",
          effectiveFrom: "2026-01-01T00:00:00Z",
          effectiveUntil: "2027-06-01T00:00:00Z",
        },
      ],
    });

    expect(result[0]!.context.recurrence).toBeUndefined();
  });

  it("drops recurrence when effectiveUntil is not strictly after effectiveFrom", () => {
    const result = parseLayer2Response({
      propositions: [
        {
          content: "Zero-length window.",
          epistemicStatus: "stated",
          recurrence: "annual",
          effectiveFrom: "2026-12-01T00:00:00Z",
          effectiveUntil: "2026-12-01T00:00:00Z",
        },
      ],
    });

    expect(result[0]!.context.recurrence).toBeUndefined();
  });

  it("writes recurrenceHint when recurring phrasing is detected but no usable anchor is extracted", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "The holiday policy applies every December.", epistemicStatus: "stated", recurrenceHint: "every December" },
      ],
    });

    expect(result[0]!.context.recurrence).toBeUndefined();
    expect(result[0]!.context.recurrenceHint).toBe("every December");
  });

  it("keeps recurrenceHint even when recurrence + a valid anchor were also extracted", () => {
    const result = parseLayer2Response({
      propositions: [
        {
          content: "Winter promotion.",
          epistemicStatus: "stated",
          recurrence: "annual",
          effectiveFrom: "2026-12-01T00:00:00Z",
          effectiveUntil: "2026-12-26T00:00:00Z",
          recurrenceHint: "every December",
        },
      ],
    });

    expect(result[0]!.context.recurrence).toBe("annual");
    expect(result[0]!.context.recurrenceHint).toBe("every December");
  });

  it("omits recurrence/recurrenceHint entirely when the response gives no signal for either", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "A plain fact.", epistemicStatus: "stated" }],
    });

    expect(result[0]!.context).not.toHaveProperty("recurrence");
    expect(result[0]!.context).not.toHaveProperty("recurrenceHint");
  });

  it("treats a null recurrenceHint the same as omitted (no throw, not written)", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "A plain fact.", epistemicStatus: "stated", recurrenceHint: null }],
    });

    expect(result[0]!.context).not.toHaveProperty("recurrenceHint");
  });
});

describe("parseLayer2Response — Decision D2 (components axis)", () => {
  // Provider-contract fixture (WP1's spec amendment, spec-indexing.md
  // "Annual recurring windows and components"): a component-heavy chunk —
  // a FIXED, well-formed LLM response asserting components extraction +
  // normalization, same fixed-response-fixture pattern as WP3's
  // seasonal/recurring chunk fixture above.
  it("[provider-contract fixture: component-heavy chunk] extracts and normalizes components", () => {
    const fixedLlmResponse = {
      propositions: [
        {
          content: "The billing service calls the pricing engine to compute the final invoice total.",
          epistemicStatus: "stated",
          components: ["Billing", " pricing-engine ", "billing"], // mixed case, whitespace, a duplicate
        },
      ],
    };

    const result = parseLayer2Response(fixedLlmResponse);

    expect(result[0]!.context.components).toEqual(["billing", "pricing-engine"]);
  });

  it("lowercases a mixed-case component", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: ["Billing"] }],
    });

    expect(result[0]!.context.components).toEqual(["billing"]);
  });

  it("trims leading/trailing whitespace from a component", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: [" pricing-engine "] }],
    });

    expect(result[0]!.context.components).toEqual(["pricing-engine"]);
  });

  it("deduplicates components that normalize to the same value", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: ["billing", "Billing", " billing "] }],
    });

    expect(result[0]!.context.components).toEqual(["billing"]);
  });

  it("returns an empty result unaffected in content when components is absent", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "A plain fact.", epistemicStatus: "stated" }],
    });

    expect(result[0]!.context).not.toHaveProperty("components");
  });

  it("silently drops a non-array components value (never throws)", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: "billing" }],
    });

    expect(result[0]!.context.components).toBeUndefined();
    expect(result[0]!.content).toBe("x"); // the rest of the proposition is unaffected
  });

  it("silently drops non-string entries within an otherwise-valid components array", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: ["billing", 42, null, "auth"] }],
    });

    expect(result[0]!.context.components).toEqual(["billing", "auth"]);
  });

  it("silently drops an entry that fails the printable-character allowlist", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "x", epistemicStatus: "stated", components: ["billing", "auth\nservice", "pricing;drop"] },
      ],
    });

    expect(result[0]!.context.components).toEqual(["billing"]);
  });

  it("silently drops an entry longer than 64 characters", () => {
    const tooLong = "a".repeat(65);
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: ["billing", tooLong] }],
    });

    expect(result[0]!.context.components).toEqual(["billing"]);
  });

  it("caps at 8 components per fact, dropping the rest", () => {
    const many = Array.from({ length: 10 }, (_, i) => `component-${i}`);
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: many }],
    });

    expect(result[0]!.context.components).toHaveLength(8);
    expect(result[0]!.context.components).toEqual(many.slice(0, 8));
  });

  it("omits components entirely (never []) when every entry is dropped by normalization", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", components: ["bad\nvalue", 123] }],
    });

    expect(result[0]!.context.components).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result[0]!.context, "components")).toBe(false);
  });

  it("treats a null components value the same as omitted (no throw, not written)", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "A plain fact.", epistemicStatus: "stated", components: null }],
    });

    expect(result[0]!.context).not.toHaveProperty("components");
  });
});

describe("parseLayer2Response — shape errors", () => {
  it.each([
    ["a non-object", "not an object"],
    ["null", null],
    ["an array", []],
  ])("throws Layer2ResponseShapeError when the response is %s", (_label, raw) => {
    expect(() => parseLayer2Response(raw)).toThrow(Layer2ResponseShapeError);
  });

  it('throws when "propositions" is missing', () => {
    expect(() => parseLayer2Response({})).toThrow(Layer2ResponseShapeError);
  });

  it('throws when "propositions" is not an array', () => {
    expect(() => parseLayer2Response({ propositions: "not an array" })).toThrow(Layer2ResponseShapeError);
  });

  it("throws when an item's content is missing", () => {
    expect(() => parseLayer2Response({ propositions: [{ epistemicStatus: "stated" }] })).toThrow(
      Layer2ResponseShapeError,
    );
  });

  it("throws when an item's content is an empty string", () => {
    expect(() => parseLayer2Response({ propositions: [{ content: "   ", epistemicStatus: "stated" }] })).toThrow(
      Layer2ResponseShapeError,
    );
  });

  it("throws when an item's epistemicStatus is missing", () => {
    expect(() => parseLayer2Response({ propositions: [{ content: "x" }] })).toThrow(Layer2ResponseShapeError);
  });

  it("throws when an item's epistemicStatus is not one of the five enum values", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "definitely-true" }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("throws when scopes is present but not an array of strings", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "stated", scopes: "project:foo" }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("throws when scopes is an array containing a non-string", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "stated", scopes: ["ok", 3] }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("throws when sensitivity is present but not one of the four enum values", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "stated", sensitivity: "top-secret" }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("throws when effectiveFrom is present but not a string", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: 12345 }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("silently drops a non-ISO-8601 effectiveFrom (never throws, never stores a Postgres-unsafe value)", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "12/31", effectiveUntil: "2026-12-26T00:00:00Z" }],
    });
    expect(result[0]!.context.effectiveFrom).toBeUndefined();
    expect(result[0]!.context.effectiveUntil).toBe("2026-12-26T00:00:00Z");
    expect(result[0]!.content).toBe("x"); // the rest of the proposition is unaffected
  });

  it("silently drops a non-ISO-8601 effectiveUntil, e.g. a bare month-day like \"Dec 1\"", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "2026-12-01T00:00:00Z", effectiveUntil: "Dec 1" }],
    });
    expect(result[0]!.context.effectiveFrom).toBe("2026-12-01T00:00:00Z");
    expect(result[0]!.context.effectiveUntil).toBeUndefined();
  });

  it("drops recurrence too when its anchor bound was dropped for being a non-ISO date", () => {
    const result = parseLayer2Response({
      propositions: [
        {
          content: "Every December we run a promotion.",
          epistemicStatus: "stated",
          recurrence: "annual",
          effectiveFrom: "12/1",
          effectiveUntil: "12/26",
        },
      ],
    });
    expect(result[0]!.context.recurrence).toBeUndefined();
    expect(result[0]!.context.effectiveFrom).toBeUndefined();
    expect(result[0]!.context.effectiveUntil).toBeUndefined();
  });

  it("accepts a date-only (no time component) ISO-8601 effectiveFrom/effectiveUntil", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "2026-12-01", effectiveUntil: "2026-12-26" }],
    });
    expect(result[0]!.context.effectiveFrom).toBe("2026-12-01");
    expect(result[0]!.context.effectiveUntil).toBe("2026-12-26");
  });

  it("silently drops a calendar-invalid but ISO-shaped effectiveFrom, e.g. \"2024-02-30\" (never stores a Postgres-unsafe value)", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "2024-02-30", effectiveUntil: "2026-12-26T00:00:00Z" }],
    });
    expect(result[0]!.context.effectiveFrom).toBeUndefined();
    expect(result[0]!.context.effectiveUntil).toBe("2026-12-26T00:00:00Z");
  });

  it("silently drops a calendar-invalid effectiveUntil on a non-leap year, e.g. \"2023-02-29\"", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "2026-12-01T00:00:00Z", effectiveUntil: "2023-02-29" }],
    });
    expect(result[0]!.context.effectiveFrom).toBe("2026-12-01T00:00:00Z");
    expect(result[0]!.context.effectiveUntil).toBeUndefined();
  });

  it("accepts Feb 29 on an actual leap year", () => {
    const result = parseLayer2Response({
      propositions: [{ content: "x", epistemicStatus: "stated", effectiveFrom: "2024-02-29" }],
    });
    expect(result[0]!.context.effectiveFrom).toBe("2024-02-29");
  });

  it("throws when supersedesRef is present but an empty string", () => {
    expect(() =>
      parseLayer2Response({ propositions: [{ content: "x", epistemicStatus: "stated", supersedesRef: "  " }] }),
    ).toThrow(Layer2ResponseShapeError);
  });

  it("throws when an individual proposition item is a genuinely invalid shape (e.g. a number)", () => {
    expect(() => parseLayer2Response({ propositions: [42] })).toThrow(Layer2ResponseShapeError);
  });

  it("throws when an individual proposition item is an array, and includes the offending value in the message", () => {
    expect(() => parseLayer2Response({ propositions: [["nested", "array"]] })).toThrow(/\["nested","array"\]/);
  });
});

describe("parseLayer2Response — bare-string proposition coercion", () => {
  // Confirmed root-cause: a low-frequency, stochastic model degenerate-output
  // pattern, 100% correlated with Laravel lang/*.php translation-file content
  // (flat, repetitive quoted key/value lists) — the model mirrors the input's
  // own flat-string shape instead of emitting an object per array element.
  // Defensive coercion rather than a hard throw, since this same content type
  // also produces thousands of successful propositions elsewhere (not
  // deterministic).
  it("coerces a bare non-empty string proposition to { content, epistemicStatus: 'stated' }", () => {
    const result = parseLayer2Response({
      propositions: ["'welcome' => 'Welcome to the app'"],
    });

    expect(result).toEqual([
      { content: "'welcome' => 'Welcome to the app'", context: { epistemicStatus: "stated" } },
    ]);
  });

  it("coerces a bare string alongside well-shaped object propositions in the same response", () => {
    const result = parseLayer2Response({
      propositions: [
        { content: "Fact one.", epistemicStatus: "decided" },
        "A bare string fact.",
      ],
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ content: "Fact one.", context: { epistemicStatus: "decided" } });
    expect(result[1]).toEqual({ content: "A bare string fact.", context: { epistemicStatus: "stated" } });
  });

  it("still throws for an empty/whitespace-only string proposition (not coerced)", () => {
    expect(() => parseLayer2Response({ propositions: ["   "] })).toThrow(Layer2ResponseShapeError);
  });
});
